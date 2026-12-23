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

module.exports = {
  num, todayStr, dayOf, expiredRemain, activeRemain,
  accountKey, dedupeAccounts, aggregateExpired,
};
