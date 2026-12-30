const stages = ['pending', 'todo', 'in_progress', 'blocked', 'review']
const validId = id => typeof id === 'string' && id.length > 0 && id.trim() === id && !/[\u0000-\u001f]/.test(id)
const validVersion = n => Number.isSafeInteger(n) && n > 0
const validPause = row => row.paused === undefined || typeof row.paused === 'boolean'

function unique(rows, id = value => value) {
  if (!Array.isArray(rows)) throw new TypeError('expected a complete array')
  const index = new Map()
  for (const row of rows) {
    const key = id(row)
    if (!validId(key)) throw new TypeError('missing original identity')
    if (index.has(key)) throw new Error('duplicate identity')
    index.set(key, row)
  }
  return index
}

function subscription(companyId, templateVersion, project, cardId, status, version) {
  const key = JSON.stringify([companyId, templateVersion, project, cardId, status, version])
  return { key, companyId, templateVersion, project, cardId, status, version }
}

// The adapter must attest that the definition, original cards and managed
// subscriptions are all complete and belong to the same snapshot.
export function deriveProjects(company, cards, current) {
  if (current?.complete !== true || company?.paused === true)
    return { createProjects: [], retire: [], subscribe: [] }
  if (!validId(company.id) || !validVersion(company.version) || !validPause(company))
    throw new TypeError('invalid company')
  const desired = unique(company.projects)
  const projects = unique(current.projects)
  const createProjects = [...desired.keys()].filter(id => !projects.has(id)).sort()
  const previous = unique(current.subscriptions, row => row.cardId)
  for (const old of previous.values()) {
    const { companyId, templateVersion, project, cardId, status, version } = old
    if (companyId !== company.id || !projects.has(project) || !stages.includes(status) ||
        !validVersion(templateVersion) || templateVersion > company.version ||
        !validVersion(version) || !validPause(old) ||
        old.key !== subscription(companyId, templateVersion, project, cardId, status, version).key)
      throw new Error('unverified subscription')
  }
  const subscribe = []
  const retire = []
  for (const card of unique(cards, row => row.id).values()) {
    if (card.origin !== 'original') throw new Error('original cards only')
    if (!desired.has(card.project) || !validVersion(card.version) || !validPause(card) ||
        ![...stages, 'done', 'canceled'].includes(card.status))
      throw new TypeError('invalid original')
    const old = previous.get(card.id)
    if (old && (card.version < old.version || (card.version === old.version &&
        (card.status !== old.status || card.project !== old.project))))
      throw new Error('stale or conflicting original')
    if (card.status === 'done' || card.status === 'canceled') continue
    previous.delete(card.id)
    if (old?.paused === true) continue
    if (card.paused === true) {
      if (old) retire.push(old)
      continue
    }
    const row = subscription(company.id, company.version, card.project, card.id, card.status, card.version)
    if (old?.key !== row.key) {
      if (old) retire.push(old)
      subscribe.push(row)
    }
  }
  for (const old of previous.values()) retire.push(old)
  const byCard = (a, b) => a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0
  return {
    createProjects,
    retire: retire.sort(byCard).map(row => subscription(row.companyId, row.templateVersion,
      row.project, row.cardId, row.status, row.version)),
    subscribe: subscribe.sort(byCard),
  }
}
