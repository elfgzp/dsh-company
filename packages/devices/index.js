const name = value => typeof value === 'string' && value.length > 0 && value.trim() === value
const names = values => Array.isArray(values) && [...values].every(name)
const amount = n => Number.isFinite(n) && n >= 0
const percent = n => amount(n) && n <= 100
const count = n => Number.isSafeInteger(n) && n >= 0

export function selectDevice(devices, requirements, now) {
  if (!Array.isArray(devices) || !count(now) || !names(requirements?.capabilities) ||
      !amount(requirements.memoryMiB) || !amount(requirements.diskMiB) ||
      !percent(requirements.maxCpuPercent)) return null

  // A stale or rejected observation still makes the device identity ambiguous.
  const counts = new Map()
  for (const d of devices) {
    if (name(d?.id)) counts.set(d.id, (counts.get(d.id) ?? 0) + 1)
  }
  const eligible = devices.filter(d =>
    counts.get(d?.id) === 1 && d.authorized === true && d.online === true &&
    count(d.validUntil) && d.validUntil > now &&
    names(d.capabilities) && requirements.capabilities.every(cap => d.capabilities.includes(cap)) &&
    amount(d.availableMemoryMiB) && d.availableMemoryMiB >= requirements.memoryMiB &&
    amount(d.freeDiskMiB) && d.freeDiskMiB >= requirements.diskMiB &&
    percent(d.cpuPercent) && d.cpuPercent <= requirements.maxCpuPercent &&
    count(d.active) && count(d.capacity) && d.active < d.capacity
  )
  eligible.sort((a, b) =>
    a.active / a.capacity - b.active / b.capacity ||
    a.cpuPercent - b.cpuPercent ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
  return eligible[0]?.id ?? null
}
