import { deriveProjects } from './index.js'

// All writes here run inside the inbox transaction. An epoch identifies a visit
// to a stage. A newer revision of the same original is not another visit.
export function bindRegistry(db, definition) {
  const company = structuredClone(definition)
  deriveProjects({ ...company, paused: false }, [], { complete: true, projects: [], subscriptions: [] })
  if (company.paused !== undefined && typeof company.paused !== 'boolean') throw Error('invalid pause')
  const projects = [...company.projects].sort()
  const spec = JSON.stringify([company.id, company.version, projects, company.paused === true])
  db.exec(`
    CREATE TABLE IF NOT EXISTS company_definition (
      slot INTEGER PRIMARY KEY CHECK(slot=1), spec TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS company_stages (
      id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, subscription TEXT
    ) STRICT;
  `)
  const load = db.prepare('SELECT spec FROM company_definition WHERE slot=1')
  const row = db.prepare('SELECT epoch,subscription FROM company_stages WHERE id=?')
  const write = db.prepare('INSERT OR REPLACE INTO company_stages VALUES(?,?,?)')
  const all = db.prepare('SELECT subscription FROM company_stages WHERE subscription IS NOT NULL ORDER BY id')
  const stored = load.get()?.spec
  if (stored) {
    const [id, version] = JSON.parse(stored)
    if (id !== company.id || version > company.version) throw Error('stale company')
    if (version === company.version && stored !== spec) throw Error('company definition conflict')
  }
  db.prepare('INSERT OR REPLACE INTO company_definition VALUES (1,?)').run(spec)
  function check() {
    if (load.get()?.spec !== spec) throw Error('stale company')
  }
  function apply(card, version) {
    check()
    const old = row.get(card.id)
    const prior = old?.subscription && JSON.parse(old.subscription)
    const input = { ...card, version, origin: 'original' }
    const {subscribe} = deriveProjects({ ...company, paused:false }, [input],
      {complete:true,projects,subscriptions:[]})
    const next = !company.paused && subscribe[0]
    if (!next) {
      if (prior) write.run(card.id, old.epoch, null)
      return
    }
    if (prior?.key === next.key) return
    const same = prior && prior.project === card.project && prior.status === card.status
    const epoch = (old?.epoch ?? 0) + (same ? 0 : 1)
    write.run(card.id, epoch, JSON.stringify({ ...next, epoch }))
  }
  // Rebuild missing rows on migration and update templates on a new definition.
  for (const {card, version} of db.prepare('SELECT card,version FROM inbox_cards').all())
    apply(JSON.parse(card), version)
  return {
    check, apply,
    snapshot() {
      check()
      return {complete:true,projects:[...projects],subscriptions:all.all().map(s=>JSON.parse(s.subscription))}
    }
  }
}
