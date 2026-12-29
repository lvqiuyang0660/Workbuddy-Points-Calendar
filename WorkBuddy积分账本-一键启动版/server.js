/**
 * server.js — 积分账本实时服务
 *
 * 提供：
 *   1) 静态页面（index.html / ledger-data.js ...）
 *   2) GET /api/live —— 实时取数，走 WorkBuddy 本地 IPC 让客户端代发，
 *      全程不接触 token。返回余额、今日到账/消耗、近3日到期、本月到期、累计过期。
 *
 * 口径：今日消耗 = 官方逐笔流水当日 credit 之和；
 *       累计过期 = 官方已过期明细与有效账户按 AccountId 去重合并（expired-core.js，明细 5 分钟缓存）；
 *       余额 = summary 接口实时值。
 *
 * 启动：node server.js   然后访问 http://127.0.0.1:8799/
 * 前提：WorkBuddy 客户端运行中且已登录（IPC 管道由客户端提供）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WbipcClient, loadEndpoint } = require('./wbipc');
const { dedupeAccounts, aggregateExpired, expiringPackages } = require('./expired-core');

const PORT = Number(process.env.LEDGER_PORT) || 8799;
const DIR = __dirname;
const LEDGER = path.join(DIR, 'ledger.json');
const SUMMARY_PATH = '/billing/meter/get-user-resource-summary';
const RESOURCE_PATH = '/v2/billing/meter/get-user-resource';
const USAGE_PATH = '/billing/meter/get-user-request-usage';
const FREE_PACKAGES_PATH = '/billing/meter/get-user-resource-free-packages';
const PAID_PACKAGES_PATH = '/billing/meter/get-user-resource-paid-packages';
const ACCOUNT_PATH = '/console/account';
const BENEFIT_CODES = [
  'TCACA_code_007_nzdH5h4Nl0', 'TCACA_code_029_6wCGEWquYy',
  'TCACA_code_030_BjSt89qTvr', 'TCACA_code_028_NtpWi0jzXs',
];
const PAID_CODES = [
  'TCACA_code_009_0XmEQc2xOf', 'TCACA_code_038_OhvqZtiPKr', 'TCACA_code_044_JRZ9sYCgua',
  'TCACA_code_045_JuyAXGlovx', 'TCACA_code_046_LfNpbzEa5X',
];
let expiredCache = { at: 0, rows: null };
let usageCache = new Map();  // date -> { at, value }，按日期缓存任意一天的消耗明细
let accountCache = { at: 0, value: null };
const PURPOSE_LABEL = {
  conversation: '普通对话',
  conversation_topic: '生成会话标题',
  automation: '自动化任务',
  'conversation:compact': '上下文压缩',
  context_summary_pre_message: '发送前整理上下文',
};

/** 从请求原文提取工作区路径：优先"工作区 <路径>"锚点，避免误抓密钥/脚本路径 */
function extractProjects(input) {
  const text = input || '';
  const out = [];
  const anchored = /工作区\s+((?:[A-Za-z]:\\|\/(?:Users|Volumes|home|private)\/)[^\s，,。;；`")]+)/g;
  let m;
  while ((m = anchored.exec(text))) out.push(m[1].replace(/[\\/]+$/, ''));
  if (out.length) return out;
  const re = /([A-Za-z]:\\(?:[^\\\n<>"']+\\)+[^\\\s，,。;；]+|\/(?:Users|Volumes|home)\/[^\s，,。;；<>"']+)/g;
  while ((m = re.exec(text))) {
    let p = m[1].replace(/[\\/]+$/, '');
    if (/\.ssh|[\\/](?:Users|home)[\\/][^\\/]+[\\/](?:\.workbuddy|AppData)|\.workbuddy|clipboard-images|\.sync-state|node_modules/i.test(p)) continue;
    if (/\.(png|jpg|mjs|js|json|log|key)$/i.test(p)) continue;
    if (!/Workbuddy|竞对|团队协作|Claw|项目|开发/i.test(p)) continue;
    out.push(p);
  }
  return out;
}
function projectName(p) {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}${path.sep}${parts[parts.length - 1]}` : (parts[0] || p);
}

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function todayStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// 官方账户 CreateTime 是毫秒时间戳；字符串日期则取前 10 位
function dayOf(t) {
  if (t == null) return null;
  if (typeof t === 'number') return todayStr(new Date(t));
  return String(t).slice(0, 10);
}
function loadLedgerSafe() {
  try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch (e) { return {}; }
}

/** 精确累计已用：优先 Precise 字段，其次 Actual，最后才退回取整字段 */
function preciseUsed(a) {
  if (a.CycleCapacityUsedPrecise != null) return num(a.CycleCapacityUsedPrecise);
  if (a.ActualCycleCapacityUsed != null) return num(a.ActualCycleCapacityUsed);
  if (a.CapacityUsedPrecise != null) return num(a.CapacityUsedPrecise);
  return num(a.CycleCapacityUsed != null ? a.CycleCapacityUsed : a.CapacityUsed);
}

/** 指定日期消耗：从官方逐笔流水取该日全量（分页），聚合成三维度明细。
 *  今日 30 秒缓存（实时增长），历史日期 10 分钟（已结算不再变）。 */
async function fetchUsageDetail(c, d) {
  const isToday = d === todayStr();
  const ttl = isToday ? 30 * 1000 : 10 * 60 * 1000;
  const hit = usageCache.get(d);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const body = {
    startTime: `${d} 00:00:00`, endTime: `${d} 23:59:59`,
    pageNum: 1, pageSize: 100, appTypes: ['codebuddy'],
  };
  let all = [], page = 1;
  while (page <= 20) {
    const r = await c.fetch(USAGE_PATH, 'POST', body);
    const b = JSON.parse(Buffer.from(r.body_b64, 'base64').toString('utf8'));
    if (b.code !== 0) throw new Error('消耗流水异常: ' + JSON.stringify(b).slice(0, 120));
    const d2 = (b.data && b.data.data) || [];
    const total = (b.data && b.data.total) || 0;
    all = all.concat(d2);
    if (d2.length < 100 || all.length >= total) break;
    body.pageNum = ++page;
  }

  let sum = 0;
  const byPurpose = {}, byProject = {}, items = [];
  for (const x of all) {
    const credit = Math.round(num(x.credit) * 100) / 100;
    sum += num(x.credit);
    const purposeRaw = x.agentPurpose || '(未知)';
    const purpose = PURPOSE_LABEL[purposeRaw] || purposeRaw;
    if (!byPurpose[purpose]) byPurpose[purpose] = { credit: 0, count: 0 };
    byPurpose[purpose].credit += num(x.credit);
    byPurpose[purpose].count++;

    const projs = extractProjects(x.input);
    const project = projs.length ? projectName(projs[0]) : '独立对话';
    if (!byProject[project]) byProject[project] = { credit: 0, count: 0 };
    byProject[project].credit += num(x.credit);
    byProject[project].count++;

    const raw = (x.input || '').split('\n')[0]
      .replace(/^(自动化任务|生成会话标题)\s*·\s*/, '')
      .replace(/^<image_local_path>[\s\S]*?<\/image_local_path>/, '[图片]');
    items.push({
      time: (x.requestTime || '').slice(11, 16),
      credit,
      purpose,
      project,
      title: raw.slice(0, 60),
      model: x.model || '',
    });
  }
  const round2 = n => Math.round(n * 100) / 100;
  for (const k of Object.keys(byPurpose)) byPurpose[k].credit = round2(byPurpose[k].credit);
  for (const k of Object.keys(byProject)) byProject[k].credit = round2(byProject[k].credit);
  items.sort((a, b) => b.time.localeCompare(a.time));

  const value = {
    spent: round2(sum), records: all.length,
    byPurpose, byProject, items,
  };
  usageCache.set(d, { at: Date.now(), value });
  // 只保留最近 90 天缓存，避免长期运行内存膨胀
  if (usageCache.size > 90) {
    const oldest = [...usageCache.keys()].sort()[0];
    if (oldest !== todayStr()) usageCache.delete(oldest);
  }
  return value;
}

/** 今日消耗：复用按日期取数（liveData 每 15 秒轮询走这里） */
function fetchTodaySpent(c) {
  return fetchUsageDetail(c, todayStr());
}

/** 官方已过期明细（Status=2），按 AccountId 去重；5 分钟缓存避免 15 秒轮询重复拉全量 */
async function fetchExpiredRows(c) {
  if (expiredCache.rows && Date.now() - expiredCache.at < 5 * 60 * 1000) return expiredCache.rows;
  const all = [];
  for (const [path, codes] of [[FREE_PACKAGES_PATH, BENEFIT_CODES], [PAID_PACKAGES_PATH, PAID_CODES]]) {
    let page = 1, got = 0;
    while (page <= 30) {
      const r = await c.fetch(path, 'POST', {
        PageNumber: page, PageSize: 200, Status: [2],
        OnlyValidPeriod: false, IsDisplayTotalInfo: true, OnlyExpiredPeriod: true,
        NeedActualCycleCapacityUsed: true, PackageCodes: codes,
      });
      const b = JSON.parse(Buffer.from(r.body_b64, 'base64').toString('utf8'));
      if (b.code !== 0) throw new Error('已过期明细异常: ' + JSON.stringify(b).slice(0, 120));
      const d = b.data || {};
      const arr = d.Accounts || [];
      all.push(...arr);
      got += arr.length;
      if (arr.length < 200 || got >= (d.TotalCount || 0)) break;
      page++;
    }
  }
  expiredCache = { at: Date.now(), rows: dedupeAccounts(all) };
  return expiredCache.rows;
}

/** 当前登录用户：官方 /console/account，10 分钟缓存 */
async function fetchAccount(c) {
  if (accountCache.value && Date.now() - accountCache.at < 10 * 60 * 1000) return accountCache.value;
  const r = await c.fetch(ACCOUNT_PATH, 'GET', null);
  const b = JSON.parse(Buffer.from(r.body_b64, 'base64').toString('utf8'));
  if (b.code !== 0 || !b.data) throw new Error('账号接口异常: ' + JSON.stringify(b).slice(0, 120));
  accountCache = {
    at: Date.now(),
    value: {
      nickname: b.data.nickname || '',
      avatarUrl: b.data.avatarUrl || '',
      enterpriseUserName: b.data.enterpriseUserName || '',
      type: b.data.type || '',
    },
  };
  return accountCache.value;
}

async function liveData() {
  const ledger = loadLedgerSafe();
  const { endpoint, ticket } = loadEndpoint();
  const c = new WbipcClient(endpoint, ticket);
  await c.connect();
  try {
    const [sr, ar, ur, exrRows, acc] = await Promise.all([
      c.fetch(SUMMARY_PATH, 'POST', {}),
      c.fetch(RESOURCE_PATH, 'POST', {}),
      fetchTodaySpent(c),
      fetchExpiredRows(c).catch(() => null),
      fetchAccount(c).catch(() => null),
    ]);
    const sb = JSON.parse(Buffer.from(sr.body_b64, 'base64').toString('utf8'));
    const ab = JSON.parse(Buffer.from(ar.body_b64, 'base64').toString('utf8'));
    if (sb.code !== 0 || !sb.data) throw new Error('余额接口异常: ' + JSON.stringify(sb).slice(0, 120));
    const accounts = (ab.data && ab.data.Response && ab.data.Response.Data && ab.data.Response.Data.Accounts) || [];
    // 与 collect.js 共用 expired-core：按 AccountId 去重，日历与累计口径恒等
    const exr = exrRows ? aggregateExpired(exrRows, accounts) : null;

    const usedNow = accounts.reduce((s, a) => s + preciseUsed(a), 0);
    const date = todayStr();
    // 今日到账：从实时逐笔账户按 CreateTime(本地日) 聚合，口径与 collect.js 回填一致。
    // 不用账本快照——今早签到这类当天到账不会被昨晚的账本覆盖。
    let todayEarnedReal = 0, hasTodayEarned = false;
    for (const a of accounts) {
      if (dayOf(a.CreateTime) !== date) continue;
      hasTodayEarned = true;
      const size = num(a.CycleCapacitySize != null ? a.CycleCapacitySize : a.CapacitySize);
      todayEarnedReal += size;
    }
    const todayEarned = hasTodayEarned ? Math.round(todayEarnedReal * 100) / 100 :
      ((ledger.gains || {})[date] != null ? num(ledger.gains[date]) : null);
    // 今日消耗：优先用实时逐笔流水；失败则回退账本快照
    const todaySpent = ur.spent != null ? ur.spent :
      (ledger.spends && ledger.spends[date] != null ? num(ledger.spends[date]) : null);

    // 逐笔即将过期明细：未到期且仍有剩余的有效账户
    const activePackages = expiringPackages(accounts, date);
    const limit3 = new Date(date + 'T00:00:00');
    limit3.setDate(limit3.getDate() + 3);
    const limit3Str = todayStr(limit3);
    // 近 3 日到期优先取实时明细，保证与抽屉口径一致；实时账户不可用时回退账本
    let due3 = 0;
    if (accounts.length) {
      due3 = activePackages.filter(p => p.end < limit3Str).reduce((s, p) => s + p.remain, 0);
    } else {
      const now = new Date();
      for (let i = 0; i < 3; i++) {
        const k = todayStr(new Date(now.getFullYear(), now.getMonth(), now.getDate() + i));
        const active = num((ledger.expireSchedule || {})[k]);
        const manual = num((ledger.expirations || {})[k]);
        if (active > 0) due3 += active;
        else if (manual > 0) due3 += manual;
      }
    }
    due3 = Math.round(due3 * 100) / 100;

    // 本月到期：今天至本月末（含），与 due3 共用同一批实时账户/账本口径
    const dateObj = new Date(date + 'T00:00:00');
    const monthEnd = new Date(dateObj.getFullYear(), dateObj.getMonth() + 1, 0);
    const monthEndStr = todayStr(monthEnd);
    let dueMonth = 0;
    if (accounts.length) {
      dueMonth = activePackages.filter(p => p.end >= date && p.end <= monthEndStr)
        .reduce((s, p) => s + p.remain, 0);
    } else {
      for (let d = new Date(date + 'T00:00:00'); d <= monthEnd; d.setDate(d.getDate() + 1)) {
        const k = todayStr(d);
        const active = num((ledger.expireSchedule || {})[k]);
        const manual = num((ledger.expirations || {})[k]);
        if (active > 0) dueMonth += active;
        else if (manual > 0) dueMonth += manual;
      }
    }
    dueMonth = Math.round(dueMonth * 100) / 100;

    const groups = {};
    for (const g of (sb.data.CreditGroups || [])) {
      groups[g.Kind] = { name: g.Name, remain: num(g.CycleRemainCapacity), total: num(g.CycleTotalCapacity), used: num(g.CycleUsedCapacity) };
    }

    return {
      ok: true,
      serverTime: new Date().toISOString(),
      account: acc,
      date,
      total: Math.round(num(sb.data.TotalCredits) * 100) / 100,
      usedNow: Math.round(usedNow * 100) / 100,
      todaySpent,
      usageRecords: ur.records,
      usageDetail: {
        byPurpose: ur.byPurpose || {},
        byProject: ur.byProject || {},
        items: ur.items || [],
      },
      todayEarned,
      due3,
      dueMonth,
      activePackages,
      totalExpired: exr ? exr.total : num(ledger.totalExpiredBase),
      expiredRecords: exr ? exr.records : null,
      accounts: accounts.length,
      groups,
    };
  } finally {
    c.close();
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  let pathname;
  try { pathname = new URL(req.url, 'http://127.0.0.1:' + PORT).pathname; }
  catch (e) { res.writeHead(400); return res.end('bad request'); }

  if (pathname === '/api/live') {
    try {
      const data = await liveData();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  if (pathname === '/api/expiring') {
    try {
      const { endpoint, ticket } = loadEndpoint();
      const c = new WbipcClient(endpoint, ticket);
      await c.connect();
      try {
        const r = await c.fetch(RESOURCE_PATH, 'POST', {});
        const b = JSON.parse(Buffer.from(r.body_b64, 'base64').toString('utf8'));
        if (b.code !== 0 || !b.data) throw new Error('账户接口异常');
        const accounts = (b.data.Response && b.data.Response.Data && b.data.Response.Data.Accounts) || [];
        const date = todayStr();
        const packages = expiringPackages(accounts, date);
        const total = Math.round(packages.reduce((s, p) => s + p.remain, 0) * 100) / 100;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, date, packages, total }));
      } finally { c.close(); }
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  if (pathname === '/api/usage') {
    try {
      const url = new URL(req.url, 'http://127.0.0.1:' + PORT);
      const d = url.searchParams.get('date') || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('date 需为 YYYY-MM-DD');
      const { endpoint, ticket } = loadEndpoint();
      const c = new WbipcClient(endpoint, ticket);
      await c.connect();
      try {
        const detail = await fetchUsageDetail(c, d);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, date: d, detail }));
      } finally { c.close(); }
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  let file = pathname === '/' ? '/index.html' : pathname;
  file = path.join(DIR, path.normalize(file).replace(/^([/\\])+/, ''));
  if (!file.startsWith(DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`积分账本实时服务已启动: http://127.0.0.1:${PORT}/`);
  console.log(`实时接口: http://127.0.0.1:${PORT}/api/live`);
});
