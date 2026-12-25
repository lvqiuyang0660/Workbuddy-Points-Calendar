/**
 * collect.js — WorkBuddy 积分账本采集器 v4
 *
 * 四路真实数据源（均通过 WorkBuddy 本地 IPC 让客户端代发，全程不接触 token）：
 *   1) 余额快照 /billing/meter/get-user-resource-summary → 当前真实余额
 *   2) 逐笔账户 /v2/billing/meter/get-user-resource
 *      → CreateTime/CycleEndTime 回填有效期内账户的到账与未来到期
 *   3) 逐笔消耗 /billing/meter/get-user-request-usage
 *      → requestTime + credit，按日聚合真实消耗（近 30 天）
 *   4) 已过期明细 /billing/meter/get-user-resource-free-packages（+paid）
 *      → 与有效账户按 AccountId 去重合并（expired-core.js），
 *        产出的历史作废量与累计过期积分恒等
 *
 * 用法：
 *   node collect.js                       采集今日快照 + 刷新逐笔回填
 *   node collect.js --seed                首日基准（收支记 0）
 *   node collect.js --backfill            只刷新逐笔回填（不动快照）
 *   node collect.js --expire 2026-12-15 40  手工登记某日到期
 *   node collect.js --expire clear 2026-12-15
 *   node collect.js --expired-base 0       手工覆盖累计过期（通常由已过期明细自动写入）
 *   node collect.js --status              查看账本概况
 *
 * 前提：WorkBuddy 客户端运行中且已登录（IPC 管道由客户端提供）。
 */
const fs = require('fs');
const path = require('path');
const { WbipcClient, loadEndpoint } = require('./wbipc');
const { num, dayOf, accountKey, dedupeAccounts, aggregateExpired, expiringPackages } = require('./expired-core');

const DIR = __dirname;
const LEDGER = path.join(DIR, 'ledger.json');
const DATAJS = path.join(DIR, 'ledger-data.js');
const SUMMARY_PATH = '/billing/meter/get-user-resource-summary';
const RESOURCE_PATH = '/v2/billing/meter/get-user-resource';
const USAGE_PATH = '/billing/meter/get-user-request-usage';   // 逐笔消耗流水（带 requestTime + credit）
const USAGE_APP_TYPES = ['codebuddy'];
const USAGE_LOOKBACK_DAYS = 60;   // 回填最近 60 天的消耗流水
// 已过期积分明细：个人中心「平台奖励积分 → 已过期」tab 的官方接口（实测 247 条）
const FREE_PACKAGES_PATH = '/billing/meter/get-user-resource-free-packages';
const PAID_PACKAGES_PATH = '/billing/meter/get-user-resource-paid-packages';
const BENEFIT_CODES = [
  'TCACA_code_007_nzdH5h4Nl0', // 官方活动发放
  'TCACA_code_029_6wCGEWquYy', // 补偿发放
  'TCACA_code_030_BjSt89qTvr', // 新人奖励
  'TCACA_code_028_NtpWi0jzXs', // 版本奖励
];
const PAID_CODES = [
  'TCACA_code_009_0XmEQc2xOf', 'TCACA_code_038_OhvqZtiPKr', 'TCACA_code_044_JRZ9sYCgua',
  'TCACA_code_045_JuyAXGlovx', 'TCACA_code_046_LfNpbzEa5X',
];

function todayStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function nowISO() { return new Date().toISOString(); }

function emptyLedger() {
  return {
    version: 2,
    currency: 'credits',
    createdAt: nowISO(),
    updatedAt: nowISO(),
    snapshots: [],      // [{date, capturedAt, total, groups, earned, spent, net, source}]
    gains: {},           // 逐笔回填：{ 'YYYY-MM-DD': 当日到账积分 }
    expireSchedule: {},  // 逐笔回填：{ 'YYYY-MM-DD': 当日到期作废积分 }
    spends: {},          // 逐笔消耗流水回填：{ 'YYYY-MM-DD': 当日消耗积分 }
    usageMeta: null,     // 逐笔消耗采集元信息
    expiredSchedule: {}, // 已过期明细按到期日回填：{ 'YYYY-MM-DD': 当日作废积分 }
    expiredGains: {},    // 已过期明细按到账日回填：{ 'YYYY-MM-DD': 当日到账积分 }
    expiredMeta: null,   // 已过期明细采集元信息
    expirations: {},     // 手工登记到期（兼容旧数据）
    totalExpiredBase: 0, // 手工登记累计过期基数
    accountSnapshot: null,
    activePackages: [],  // 有效账户逐笔明细（未到期且仍有剩余），供即将过期明细离线展示
  };
}
function loadLedger() {
  if (!fs.existsSync(LEDGER)) return emptyLedger();
  try {
    const l = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
    // v1 → v2 升级：保留手工登记，补齐新字段
    if (!l.version || l.version < 2) {
      l.version = 2;
      l.gains = l.gains || {};
      l.expireSchedule = l.expireSchedule || {};
      for (const s of (l.snapshots || [])) { s.net = s.net != null ? s.net : (num(s.earned) - num(s.spent)); }
    }
    l.expirations = l.expirations || {};
    l.gains = l.gains || {};
    l.expireSchedule = l.expireSchedule || {};
    l.spends = l.spends || {};
    l.expiredSchedule = l.expiredSchedule || {};
    l.expiredGains = l.expiredGains || {};
    return l;
  } catch (e) { throw new Error('账本文件损坏: ' + e.message); }
}
function saveLedger(ledger) {
  ledger.updatedAt = nowISO();
  const ordered = {
    version: ledger.version, currency: ledger.currency,
    createdAt: ledger.createdAt, updatedAt: ledger.updatedAt,
    snapshots: (ledger.snapshots || []).sort((a, b) => a.date.localeCompare(b.date)),
    gains: ledger.gains,
    expireSchedule: ledger.expireSchedule,
    spends: ledger.spends || {},
    usageMeta: ledger.usageMeta || null,
    expiredSchedule: ledger.expiredSchedule || {},
    expiredGains: ledger.expiredGains || {},
    expiredMeta: ledger.expiredMeta || null,
    expirations: ledger.expirations,
    totalExpiredBase: ledger.totalExpiredBase || 0,
    accountSnapshot: ledger.accountSnapshot,
    activePackages: ledger.activePackages || [],
  };
  fs.writeFileSync(LEDGER, JSON.stringify(ordered, null, 2) + '\n', 'utf8');
  const payload = {
    generatedAt: nowISO(),
    total: ordered.snapshots.length ? ordered.snapshots[ordered.snapshots.length - 1].total : null,
    snapshots: ordered.snapshots,
    gains: ordered.gains,
    expireSchedule: ordered.expireSchedule,
    spends: ordered.spends,
    usageMeta: ordered.usageMeta,
    expiredSchedule: ordered.expiredSchedule,
    expiredGains: ordered.expiredGains,
    expiredMeta: ordered.expiredMeta,
    expirations: ordered.expirations,
    totalExpiredBase: ordered.totalExpiredBase,
    accountSnapshot: ordered.accountSnapshot,
    activePackages: ordered.activePackages,
  };
  fs.writeFileSync(DATAJS, 'window.LEDGER_DATA=' + JSON.stringify(payload) + ';\n', 'utf8');
}

async function withClient(fn) {
  const { endpoint, ticket } = loadEndpoint();
  const c = new WbipcClient(endpoint, ticket);
  await c.connect();
  try { return await fn(c); } finally { c.close(); }
}
async function fetchSummary() {
  return withClient(async c => {
    const r = await c.fetch(SUMMARY_PATH, 'POST', {});
    const body = JSON.parse(Buffer.from(r.body_b64, 'base64').toString('utf8'));
    if (body.code !== 0 || !body.data) throw new Error('余额接口异常: ' + JSON.stringify(body).slice(0, 200));
    const d = body.data;
    const groups = {};
    for (const g of (d.CreditGroups || [])) {
      groups[g.Kind] = { name: g.Name, remain: num(g.CycleRemainCapacity), total: num(g.CycleTotalCapacity), used: num(g.CycleUsedCapacity) };
    }
    return {
      total: Math.round(num(d.TotalCredits) * 100) / 100,
      groups, isPaid: !!d.IsPaidUser, subscription: d.SubscriptionPackageName || '',
    };
  });
}
/** 逐笔账户：据此回填历史每日新增与到期（真实数据） */
async function fetchAccounts() {
  return withClient(async c => {
    const r = await c.fetch(RESOURCE_PATH, 'POST', {});
    const body = JSON.parse(Buffer.from(r.body_b64, 'base64').toString('utf8'));
    if (body.code !== 0 || !body.data || !body.data.Response) throw new Error('逐笔接口异常: ' + JSON.stringify(body).slice(0, 200));
    return body.data.Response.Data.Accounts || [];
  });
}

/**
 * 逐笔消耗流水 /billing/meter/get-user-request-usage
 * 每条带 requestTime + credit(消耗分)，是官方给出的权威消耗数据。
 * 分页拉全量（近30天），按本地日聚合。
 */
async function fetchUsage(days = 30, onProgress) {
  return withClient(async c => {
    const end = new Date();
    const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
    const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} 00:00:00`;
    const all = [];
    const size = 100;
    let page = 1;
    while (page <= 50) {
      const r = await c.fetch(USAGE_PATH, 'POST', {
        startTime: fmt(start),
        endTime: `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')} 23:59:59`,
        pageNum: page, pageSize: size, appTypes: USAGE_APP_TYPES,
      });
      const body = JSON.parse(Buffer.from(r.body_b64, 'base64').toString('utf8'));
      if (body.code !== 0) throw new Error('消耗流水接口异常: ' + JSON.stringify(body).slice(0, 160));
      const d = body.data && body.data.data ? body.data.data : [];
      const total = (body.data && body.data.total) || 0;
      all.push(...d);
      if (onProgress) onProgress(page, all.length, total);
      if (d.length < size || all.length >= total) break;
      page++;
    }
    return all;
  });
}

/** 逐笔消耗流水 → 按天聚合 spends */
function applySpends(ledger, usage) {
  const spends = {};
  let total = 0;
  for (const x of usage) {
    const day = dayOf(x.requestTime);
    if (!day) continue;
    const c = num(x.credit);
    spends[day] = (spends[day] || 0) + c;
    total += c;
  }
  for (const k of Object.keys(spends)) spends[k] = Math.round(spends[k] * 100) / 100;
  ledger.spends = spends;
  ledger.usageMeta = {
    capturedAt: nowISO(),
    records: usage.length,
    total: Math.round(total * 100) / 100,
    firstDay: Object.keys(spends).sort()[0] || null,
    lastDay: Object.keys(spends).sort().pop() || null,
  };
  return { spends, total, records: usage.length };
}

/**
 * 已过期积分明细（官方「平台奖励积分 → 已过期」tab 同源）
 * Status=2 即已过期；PackageCodes 必传，否则接口报 10001。
 * 返回体在 IPC 下是 body.data.Accounts / body.data.TotalCount（少一层 data）。
 */
async function fetchExpiredPackages(onProgress) {
  return withClient(async c => {
    const all = [];
    for (const [path, codes] of [[FREE_PACKAGES_PATH, BENEFIT_CODES], [PAID_PACKAGES_PATH, PAID_CODES]]) {
      let page = 1;
      while (page <= 30) {
        const r = await c.fetch(path, 'POST', {
          PageNumber: page, PageSize: 200, Status: [2],
          OnlyValidPeriod: false, IsDisplayTotalInfo: true, OnlyExpiredPeriod: true,
          NeedActualCycleCapacityUsed: true, PackageCodes: codes,
        });
        const body = JSON.parse(Buffer.from(r.body_b64, 'base64').toString('utf8'));
        if (body.code !== 0) throw new Error('已过期明细接口异常: ' + JSON.stringify(body).slice(0, 160));
        const d = body.data || {};
        const arr = d.Accounts || [];
        all.push(...arr);
        if (onProgress) onProgress(path === FREE_PACKAGES_PATH ? '奖励积分' : '付费积分', page, all.length, d.TotalCount || 0);
        if (arr.length < 200 || all.length >= (d.TotalCount || 0)) break;
        page++;
      }
    }
    return dedupeAccounts(all);
  });
}

/** 已过期明细 + 有效账户 → 去重后的历史每日作废量 / 到账量 / 累计过期（全量覆盖，幂等） */
function applyExpiredBackfill(ledger, records, activeAccounts = []) {
  const r = aggregateExpired(records, activeAccounts);
  ledger.expiredSchedule = r.schedule;
  ledger.expiredGains = r.gains;
  ledger.expiredMeta = {
    capturedAt: nowISO(), records: r.records, total: r.total, deduped: r.deduped,
    firstDay: Object.keys(r.schedule).sort()[0] || null,
    lastDay: Object.keys(r.schedule).sort().pop() || null,
  };
  ledger.totalExpiredBase = r.total;
  return { ...r, expiredTotal: r.total };
}

/** 用逐笔账户回填 gains / expireSchedule（累计过期由 applyExpiredBackfill 统一产出） */
function applyBackfill(ledger, accounts) {
  const gains = {}, exp = {};
  let totalSize = 0, totalUsed = 0, totalRemain = 0, activeExpiredTotal = 0;
  const today = todayStr();
  for (const a of accounts) {
    const size = num(a.CycleCapacitySize != null ? a.CycleCapacitySize : a.CapacitySize);
    // 关键：用精确字段（带小数），绝不用取整的 CycleCapacityUsed —— 否则与精确基线相减会严重低估消耗
    const used = num(a.CycleCapacityUsedPrecise != null ? a.CycleCapacityUsedPrecise :
                 (a.ActualCycleCapacityUsed != null ? a.ActualCycleCapacityUsed :
                 (a.CycleCapacityUsed != null ? a.CycleCapacityUsed : a.CapacityUsed)));
    const remain = num(a.CycleCapacityRemainPrecise != null ? a.CycleCapacityRemainPrecise :
                   (a.CycleCapacityRemain != null ? a.CycleCapacityRemain : a.CapacityRemain));
    totalSize += size; totalUsed += used; totalRemain += remain;
    // 到账日 → 当日新增
    const g = dayOf(a.CreateTime);
    if (g) gains[g] = (gains[g] || 0) + size;
    // 到期日 → 当日作废量（CycleEndTime 是权威到期日；Status=3 且 ExpiredTime 已到则以其为准）
    let e = dayOf(a.CycleEndTime);
    if (a.Status === 3 && a.ExpiredTime) e = dayOf(a.ExpiredTime);
    if (e) exp[e] = (exp[e] || 0) + remain;
    // 有效账户中已过期且有剩余：仅作统计参考，由 applyExpiredBackfill 去重后统一写入
    if (e && e < today && remain > 0) activeExpiredTotal += remain;
  }
  const round = o => { for (const k of Object.keys(o)) o[k] = Math.round(o[k] * 100) / 100; return o; };
  ledger.gains = round(gains);
  ledger.expireSchedule = round(exp);
  ledger.accountSnapshot = {
    capturedAt: nowISO(), count: accounts.length,
    totalSize: Math.round(totalSize * 100) / 100,
    totalUsed: Math.round(totalUsed * 100) / 100,
    totalRemain: Math.round(totalRemain * 100) / 100,
  };
  ledger.activePackages = expiringPackages(accounts, today);
  return { gains, exp, activeExpiredTotal: Math.round(activeExpiredTotal * 100) / 100, totalSize, totalUsed };
}

function doBackfill(ledger, accounts) {
  const r = applyBackfill(ledger, accounts);
  saveLedger(ledger);
  console.log(`[逐笔回填成功] ${accounts.length} 笔账户`);
  console.log('  历史到账日', Object.keys(r.gains).length, '天');
  console.log('  历史到期日', Object.keys(r.exp).length, '天');
  console.log('  累计容量', r.totalSize, '已用', r.totalUsed);
  console.log('  有效账户中已过期剩余', r.activeExpiredTotal, '（与已过期明细去重后写入累计过期）');
  return r;
}

function doCollect(seedMode) {
  const t0 = Date.now();
  const ledger = loadLedger();
  let done = 0;
  const step = (name, detail) => {
    done++;
    console.log(`[进度 ${String(Math.round(done / 4 * 100)).padStart(3, ' ')}% · ${done}/4] ${name} 完成${detail ? '（' + detail + '）' : ''}`);
  };
  console.log('[进度   0% · 0/4] 开始采集：余额快照、逐笔账户、消耗流水、已过期明细（4 路并行）');
  const pSummary = fetchSummary().then(r => { step('余额快照', '余额 ' + r.total); return r; });
  const pAccounts = fetchAccounts().then(r => { step('逐笔账户', r.length + ' 笔'); return r; });
  const pUsage = fetchUsage(30, (page, got, total) => {
    console.log(`[进行中] 消耗流水 第 ${page} 页，已取 ${got} 条${total ? ' / 共 ' + total + ' 条' : ''}...`);
  }).then(r => { step('消耗流水', r.length + ' 条'); return r; });
  const pExpired = fetchExpiredPackages((kind, page, got, total) => {
    console.log(`[进行中] 已过期明细（${kind}）第 ${page} 页，已取 ${got} 笔${total ? ' / 共 ' + total + ' 笔' : ''}...`);
  }).then(r => { step('已过期明细', r.length + ' 笔'); return r; });

  return Promise.all([pSummary, pAccounts, pUsage, pExpired]).then(([summary, accounts, usage, expired]) => {
    console.log('[进度 100%] 数据齐全，正在计算并写入账本...');
    const today = applyBackfill(ledger, accounts);   // 逐笔账户 → 到账/到期
    const expiredAgg = applyExpiredBackfill(ledger, expired, accounts); // 两路去重 → 历史作废与累计过期
    const spentAgg = applySpends(ledger, usage);     // 逐笔流水 → 每日消耗（权威）
    const date = todayStr();
    const usedNow = today.totalUsed;
    const prev = ledger.snapshots.filter(s => s.date < date).pop();
    const idx = ledger.snapshots.findIndex(s => s.date === date);
    const net = prev ? Math.round((summary.total - prev.total) * 100) / 100 : 0;

    // 消耗用官方逐笔流水按日聚合（真实带时间戳），不再用已用量差分估算。
    const spent = ledger.spends[date] != null ? ledger.spends[date] : 0;
    const spentMethod = 'usage-log';
    const earned = today.gains[date] || 0;

    const snap = {
      date, capturedAt: nowISO(), total: summary.total,
      groups: summary.groups, earned, spent, net,
      usedTotal: usedNow, spentMethod, source: 'ipc',
      isPaid: summary.isPaid, subscription: summary.subscription,
    };
    if (idx >= 0) ledger.snapshots[idx] = snap;
    else ledger.snapshots.push(snap);
    saveLedger(ledger);
    console.log(`[采集成功] ${date}（耗时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
    console.log(`  余额        ${summary.total}`);
    console.log(`  今日到账    +${earned}`);
    console.log(`  今日消耗    −${spent}（逐笔流水 ${ledger.usageMeta.records} 条聚合）`);
    console.log(`  逐笔账户    ${accounts.length} 笔`);
    console.log(`  历史消耗    已回填 ${Object.keys(ledger.spends).length} 天 / ${spentAgg.total} 分`);
    console.log(`  已过期明细  ${expiredAgg.records} 笔 / 作废 ${expiredAgg.total} / ${Object.keys(expiredAgg.schedule).length} 天`);
    console.log(`  账本快照数  ${ledger.snapshots.length}`);
    return snap;
  });
}

function doExpire(args) {
  const ledger = loadLedger();
  if (args[0] === 'clear') {
    delete ledger.expirations[args[1]];
    console.log(`[已清除] ${args[1]} 的到期登记`);
  } else {
    const amount = Number(args[1]);
    if (!args[0] || !Number.isFinite(amount)) {
      console.error('用法: node collect.js --expire <YYYY-MM-DD> <数量>  或  --expire clear <YYYY-MM-DD>');
      process.exit(1);
    }
    ledger.expirations[args[0]] = amount;
    console.log(`[已登记] ${args[0]} 到期 ${amount}`);
  }
  saveLedger(ledger);
}

function doStatus() {
  const l = loadLedger();
  console.log('=== 账本概况 ===');
  console.log('快照数:', l.snapshots.length);
  console.log('首次:', l.snapshots[0] ? l.snapshots[0].date : '无');
  console.log('最近:', l.snapshots.length ? l.snapshots[l.snapshots.length - 1].date : '无');
  console.log('最新余额:', l.snapshots.length ? l.snapshots[l.snapshots.length - 1].total : '无');
  console.log('逐笔到账日:', Object.keys(l.gains || {}).length, '天');
  console.log('逐笔到期日:', Object.keys(l.expireSchedule || {}).length, '天');
  console.log('逐笔消耗日:', Object.keys(l.spends || {}).length, '天 /', l.usageMeta ? l.usageMeta.records + '条' : '无');
  console.log('已过期明细:', l.expiredMeta ? `${l.expiredMeta.records} 笔 / ${l.expiredMeta.total} @ ${l.expiredMeta.capturedAt}` : '无');
  console.log('历史作废日:', Object.keys(l.expiredSchedule || {}).length, '天');
  console.log('累计过期基数:', l.totalExpiredBase);
  console.log('逐笔账户快照:', l.accountSnapshot ? `${l.accountSnapshot.count} 笔 @ ${l.accountSnapshot.capturedAt}` : '无');
  for (const s of l.snapshots) console.log(`  ${s.date}  余额 ${s.total}  净 ${s.net != null ? s.net : '-'}`);
}

(async () => {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--expire') return doExpire(args.slice(1));
    if (args[0] === '--expired-base') {
      const v = Number(args[1]);
      if (!Number.isFinite(v) || v < 0) { console.error('用法: node collect.js --expired-base <数量>'); process.exit(1); }
      const l = loadLedger(); l.totalExpiredBase = v; saveLedger(l);
      console.log('[已设置] 历史累计过期基数 =', v);
      return;
    }
    if (args[0] === '--status') return doStatus();
    if (args[0] === '--backfill') {
      let done = 0;
      const step = name => { done++; console.log(`[进度 ${String(Math.round(done / 3 * 100)).padStart(3, ' ')}% · ${done}/3] ${name} 完成`); };
      console.log('[进度   0% · 0/3] 开始回填：逐笔账户、消耗流水、已过期明细（3 路并行）');
      const [accounts, usage, expired] = await Promise.all([
        fetchAccounts().then(r => { step('逐笔账户'); return r; }),
        fetchUsage(30, (page, got) => console.log(`[进行中] 消耗流水 第 ${page} 页，已取 ${got} 条...`)).then(r => { step('消耗流水'); return r; }),
        fetchExpiredPackages((kind, page, got) => console.log(`[进行中] 已过期明细（${kind}）第 ${page} 页，已取 ${got} 笔...`)).then(r => { step('已过期明细'); return r; }),
      ]);
      const ledger = loadLedger();
      const r = doBackfill(ledger, accounts);
      const e = applyExpiredBackfill(ledger, expired, accounts);
      const s = applySpends(ledger, usage);
      saveLedger(ledger);
      console.log(`[消耗回填成功] ${s.records} 条流水 / ${Object.keys(s.spends).length} 天 / ${s.total} 分`);
      console.log(`[已过期回填成功] ${e.records} 笔 / 作废 ${e.total} / ${Object.keys(e.schedule).length} 天`);
      return r;
    }
    await doCollect(args.includes('--seed'));
  } catch (e) {
    console.error('[失败]', e.message);
    process.exit(1);
  }
})();
