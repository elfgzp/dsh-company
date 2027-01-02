// Strategy-layer quota-cycle forecasts. Pool identities and units are supplied
// by trusted adapters. No provider or model names are embedded here.
export const DEFAULT_RUNWAY_POLICY = Object.freeze({ minimumSamples: 3,
  maxObservationAgeMs: 600000, maxSampleGapMs: 21600000, reserveFraction: 0.20, riskFloor: 0.15 })

const amount = value => Number.isFinite(value) && value >= 0

/** Estimate runway inside one quota window. Any incomparable/missing evidence => unknown. */
export function assessQuotaWindowRunway(window, now = Date.now(), policy = {}) {
  const rules = { ...DEFAULT_RUNWAY_POLICY, ...policy }
  const unknown = reason => ({ status: 'unknown', factor: 1, reason })
  if (!window || typeof window.poolId !== 'string' || !window.poolId ||
      typeof window.windowId !== 'string' || !window.windowId || typeof window.unit !== 'string' || !window.unit ||
      !amount(window.remaining) || !amount(window.reserved ?? 0) || (window.reserved ?? 0) > window.remaining ||
      !Number.isSafeInteger(window.resetAt) || window.resetAt <= now || !Number.isSafeInteger(window.sampledAt) ||
      window.sampledAt > now || now - window.sampledAt > rules.maxObservationAgeMs ||
      !Array.isArray(window.samples)) return unknown('quota-window-or-fresh-usage-data-missing')
  const rows = window.samples.filter(row => row && row.poolId === window.poolId && row.windowId === window.windowId &&
    row.unit === window.unit && row.resetAt === window.resetAt && Number.isSafeInteger(row.at) && row.at <= now && amount(row.used))
    .sort((a,b) => a.at-b.at)
  if (rows.length < rules.minimumSamples || rows.at(-1).at !== window.sampledAt ||
      now - rows[0].at > rules.maxSampleGapMs || rows.some((row,i) => i > 0 &&
        (row.at <= rows[i-1].at || row.used < rows[i-1].used))) return unknown('usage-samples-not-comparable')
  let peakRate = 0
  for (let i=1;i<rows.length;i++) peakRate=Math.max(peakRate,(rows[i].used-rows[i-1].used)/(rows[i].at-rows[i-1].at))
  if (!Number.isFinite(peakRate) || peakRate < 0) return unknown('usage-rate-invalid')
  const timeToResetMs=window.resetAt-now, available=window.remaining-(window.reserved??0)
  const projectedUse=peakRate*timeToResetMs, safeUse=available*(1-rules.reserveFraction)
  const factor=projectedUse<=safeUse || projectedUse===0 ? 1 : Math.max(rules.riskFloor,Math.min(1,safeUse/projectedUse))
  return {status:factor===1?'sustainable':'at-risk',factor,
    runwayMs:peakRate===0?null:Math.floor(available/peakRate),timeToResetMs,projectedUse,available,
    poolId:window.poolId,windowId:window.windowId,unit:window.unit,resetAt:window.resetAt,sampledAt:window.sampledAt}
}

/** Take the strictest separate window; never add balances from unrelated pools. */
export function assessModelQuotaRunway(windows, now=Date.now(), policy={}) {
  if (!Array.isArray(windows) || !windows.length) return {status:'unknown',factor:1,reason:'quota-windows-missing',windows:[]}
  const results=windows.map(row=>assessQuotaWindowRunway(row,now,policy))
  if (results.some(row=>row.status==='unknown')) return {status:'unknown',factor:1,reason:'one-or-more-windows-unknown',windows:results}
  const limiting=results.reduce((a,b)=>b.factor<a.factor?b:a)
  return {...limiting,quotaPoolId:limiting.poolId,quotaWindowId:limiting.windowId,windows:results}
}
