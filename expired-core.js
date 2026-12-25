/**
 * expired-core.js — 累计过期积分唯一口径（纯函数，无副作用）
 *
 * 口径：所有「已过期且未用完」的积分，按 AccountId 去重后之和。
 * 两路数据源合并，同一 AccountId 只计一次：
 *   1) 官方已过期明细（free + paid 两个接口，Status=2）
 *   2) 有效期内账户中到期日已过且仍有剩余的账户
 * 日历每日作废量（expiredSchedule）与累计过期（total）由同一次聚合产出，
 * 保证两者恒等，collect.js 与 server.js 共用本模块。
 */
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

function todayStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dayOf(t) {
  if (t == null) return null;
  if (typeof t === 'number') return todayStr(new Date(t));
  return String(t).slice(0, 10);
}

/** 已过期明细的精确剩余：不能用 CycleCapacityRemain（该字段过期包恒为 0） */
function expiredRemain(a) {
  return num(a.CapacityRemainPrecise != null ? a.CapacityRemainPrecise :
            (a.CapacityRemain != null ? a.CapacityRemain : a.CycleCapacityRemain));
}

/** 有效账户的精确剩余：优先 CycleCapacityRemainPrecise */
function activeRemain(a) {
  return num(a.CycleCapacityRemainPrecise != null ? a.CycleCapacityRemainPrecise :
            (a.CycleCapacityRemain != null ? a.CycleCapacityRemain :
            (a.CapacityRemainPrecise != null ? a.CapacityRemainPrecise : a.CapacityRemain)));
}

/** 账户唯一键：优先 AccountId / ResourceId / Id，缺失时用内容指纹兜底，避免误合并 */
function accountKey(a) {
  if (!a) return '';
  const id = a.AccountId != null ? a.AccountId : (a.ResourceId != null ? a.ResourceId : a.Id);
  if (id != null && String(id) !== '') return String(id);
  return ['anon', a.CreateTime, a.CycleEndTime, a.ExpiredTime,
    a.CapacitySizePrecise != null ? a.CapacitySizePrecise : a.CapacitySize,
    expiredRemain(a), activeRemain(a)].join('|');
}

/** 按 AccountId 去重（保留首次出现的记录） */
function dedupeAccounts(rows) {
  const seen = new Set(), out = [];
  for (const a of rows || []) {
    const key = accountKey(a);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(a);
  }
  return out;
}

/**
 * 合并两路数据，产出统一口径的过期日历、到账日历和累计过期。
 * @param {Array} expiredRecords 官方已过期明细（free + paid）
 * @param {Array} activeAccounts 有效账户接口返回的账户列表
 * @param {string} today 本地日期 YYYY-MM-DD
 */
function aggregateExpired(expiredRecords, activeAccounts, today = todayStr()) {
  const exp = {}, gains = {}, seen = new Set();
  let total = 0, records = 0, deduped = 0;

  for (const a of expiredRecords || []) {
    const key = accountKey(a);
    if (key && seen.has(key)) { deduped++; continue; }
    if (key) seen.add(key);
    const remain = expiredRemain(a);
    const size = num(a.CapacitySizePrecise != null ? a.CapacitySizePrecise : a.CapacitySize);
    const g = dayOf(a.CreateTime);
    if (g) gains[g] = (gains[g] || 0) + size;
    // 官方列表展示的「过期时间」= CycleEndTime
    const e = dayOf(a.CycleEndTime) || dayOf(a.ExpiredTime) || dayOf(a.DeductionEndTime);
    if (e) exp[e] = (exp[e] || 0) + remain;
    total += remain;
    records++;
  }

  for (const a of activeAccounts || []) {
    const key = accountKey(a);
    if (key && seen.has(key)) { deduped++; continue; }
    let e = dayOf(a.CycleEndTime);
    if (a.Status === 3 && a.ExpiredTime) e = dayOf(a.ExpiredTime);
    const remain = activeRemain(a);
    if (!e || e >= today || remain <= 0) continue;
    if (key) seen.add(key);
    exp[e] = (exp[e] || 0) + remain;
    total += remain;
    records++;
  }

  const round = o => { for (const k of Object.keys(o)) o[k] = Math.round(o[k] * 100) / 100; return o; };
  return {
    schedule: round(exp),
    gains: round(gains),
    total: Math.round(total * 100) / 100,
    records,
    deduped,
  };
}

/** 有效账户的精确已用 */
function activeUsed(a) {
  return num(a.CycleCapacityUsedPrecise != null ? a.CycleCapacityUsedPrecise :
            (a.ActualCycleCapacityUsed != null ? a.ActualCycleCapacityUsed :
            (a.CycleCapacityUsed != null ? a.CycleCapacityUsed : a.CapacityUsed)));
}

/** 有效账户的精确总额 */
function activeSize(a) {
  return num(a.CycleCapacitySize != null ? a.CycleCapacitySize : a.CapacitySize);
}

/** 来源文案：优先官方 grantReason，其次包名 */
function grantSource(a) {
  const attrs = a.AccountAttributes || [];
  const hit = attrs.find(x => x && x.Key === 'grantReason' && x.Value);
  return hit ? String(hit.Value) : (a.PackageName || '平台奖励积分');
}

/** 到期日：CycleEndTime 为权威，Status=3 且有 ExpiredTime 时以其为准 */
function activeEndDay(a) {
  if (a.Status === 3 && a.ExpiredTime) return dayOf(a.ExpiredTime);
  return dayOf(a.CycleEndTime) || dayOf(a.ExpiredTime);
}

function round2(n) { return Math.round(n * 100) / 100; }

/**
 * 有效账户中「未到期且仍有剩余」的逐笔明细。
 * 按到期日 + 到期时刻升序，供「即将过期」入口与日历将过期共用唯一口径。
 * @param {Array} accounts 有效账户接口返回的账户列表
 * @param {string} today 本地日期 YYYY-MM-DD
 * @param {number|null} days 仅取未来 N 天（含今日），null 表示全部
 */
function expiringPackages(accounts, today = todayStr(), days = null) {
  const limit = days ? new Date(today + 'T00:00:00') : null;
  if (limit) limit.setDate(limit.getDate() + days);
  const limitStr = limit ? todayStr(limit) : null;
  const out = [];
  for (const a of dedupeAccounts(accounts)) {
    const end = activeEndDay(a);
    const remain = activeRemain(a);
    if (!end || end < today || (limitStr && end >= limitStr) || remain <= 0) continue;
    const endRaw = (a.Status === 3 && a.ExpiredTime) ? a.ExpiredTime : (a.CycleEndTime || a.ExpiredTime || '');
    out.push({
      start: dayOf(a.CreateTime),
      end,
      time: String(endRaw).slice(11, 19),
      remain: round2(remain),
      used: round2(activeUsed(a)),
      size: round2(activeSize(a)),
      source: grantSource(a),
      name: a.PackageName || '',
    });
  }
  out.sort((x, y) => (x.end + ' ' + x.time).localeCompare(y.end + ' ' + y.time) || y.remain - x.remain);
  return out;
}

module.exports = {
  num, todayStr, dayOf, expiredRemain, activeRemain, activeUsed, activeSize,
  accountKey, dedupeAccounts, aggregateExpired,
  expiringPackages, grantSource, activeEndDay, round2,
};
