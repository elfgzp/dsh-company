import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCompany } from '../packages/company/index.js'

const company = { id: 'studio', version: 1, projects: ['art', 'print'] }
function event(id, version = 1, patch = {}) {
  return {
    source: 'source',
    eventId: id + '-' + version,
    version,
    card: {
      project: 'art',
      id,
      status: 'blocked',
      blockedBy: 'budget',
      active: false,
      needsOwner: false,
      retryAt: null,
      ...patch
    }
  }
}
function clock() {
  const timers = new Map()
  let at = 100
  return {
    now: () => at,
    schedule(fn, ms) {
      timers.set(fn, at + ms)
      assert.equal(timers.size, 1, 'only one alarm across all checks and card deadlines')
      return () => timers.delete(fn)
    },
    jump(to) {
      at = to
    },
    next: () => Math.min(...timers.values()),
    fire(to) {
      at = to
      const [fn, due] = [...timers][0] ?? []
      assert(due <= at, 'expected a due alarm at ' + to)
      timers.delete(fn)
      fn()
    }
  }
}
const pool = {
  id: 'budget',
  scope: 'stage',
  everyMs: 100,
  targets: (card) => (card.blockedBy === 'budget' ? ['shared'] : []),
  read: () => null
}
function file(t) {
  const dir = mkdtempSync(join(tmpdir(), 'check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'test.db')
}

test('company and project discovery work without cards, no change does not replan', async (t) => {
  const c = clock(),
    observed = []
  let plans = 0
  const app = openCompany(':memory:', company, {
    ...c,
    devices() {
      plans++
      return []
    },
    checks: ['company', 'project'].map((scope) => ({
      id: scope,
      scope,
      everyMs: 50,
      read: ({ target }) => observed.push(target)
    }))
  })
  t.after(() => app.close())
  assert.equal(c.next(), 150)
  const initial = plans
  c.fire(150)
  await app.settled()
  assert.deepEqual(observed.sort(), ['art', 'print', 'studio'])
  assert.equal(plans, initial)
  assert.equal(c.next(), 200)
})

test('one pool shared across projects, pause and terminal events retire only their own waits', async (t) => {
  const c = clock(),
    seen = []
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [{ ...pool, read: (x) => seen.push(x.subscriptions.length) }]
  })
  t.after(() => app.close())
  app.batch(() => {
    for (let i = 0; i < 50; i++) app.receive(event('row' + i, 1, { project: i % 2 ? 'art' : 'print' }))
    app.receive(event('paused', 1, { paused: true }))
  })
  assert.equal(app.checkState().length, 1)
  assert.equal(app.checkState()[0].waiting, 50)
  c.jump(200)
  for (let i = 0; i < 50; i++) app.invalidate('budget', 'shared')
  assert.equal(app.invalidate('budget', 'unknown'), false)
  c.fire(200)
  await app.settled()
  assert.deepEqual(seen, [50])
  app.receive(event('row0', 2, { status: 'review', blockedBy: null }))
  assert.equal(app.checkState()[0].waiting, 49)
  app.batch(() => {
    for (let i = 1; i < 50; i++) app.receive(event('row' + i, 2, { status: i % 2 ? 'done' : 'canceled' }))
  })
  assert.deepEqual(app.checkState(), [])
  assert.equal(c.next(), Infinity)
})

test('a read in flight is not duplicated, a later callback is not lost, stale results never publish', async (t) => {
  const c = clock(),
    published = [],
    pending = []
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [
      {
        ...pool,
        read: () => new Promise((resolve) => pending.push(resolve)),
        publish: (v) => {
          published.push(v)
        }
      }
    ]
  })
  t.after(() => app.close())
  app.receive(event('example'))
  c.fire(200)
  await Promise.resolve()
  assert.equal(pending.length, 1)
  app.invalidate('budget', 'shared')
  app.invalidate('budget', 'shared')
  pending.shift()('superseded')
  await app.settled()
  assert.equal(c.next(), 200)
  c.fire(200)
  await Promise.resolve()
  assert.equal(pending.length, 1)
  app.receive(event('example', 2, { paused: true }))
  pending.shift()('late')
  await app.settled()
  assert.deepEqual(published, [])
  assert.equal(c.next(), Infinity)
})

test('restart after missing several intervals reads once, and preserves the next deadline', async (t) => {
  const db = file(t),
    c = clock()
  let reads = 0
  const open = (def = company) =>
    openCompany(db, def, {
      ...c,
      checks: [
        {
          ...pool,
          read() {
            reads++
          }
        }
      ]
    })
  let app = open()
  app.receive(event('example'))
  await app.close()
  c.jump(850)
  app = open()
  c.fire(850)
  await app.settled()
  assert.equal(reads, 1)
  await app.close()
  c.jump(890)
  app = open()
  assert.equal(c.next(), 950)
  await app.close()
  app = open({ ...company, version: 2, paused: true })
  t.after(() => app.close())
  assert.equal(c.next(), Infinity)
  assert.deepEqual(app.checkState(), [])
})

test('a broken read leaves unrelated checks scheduled and does not spin', async (t) => {
  const c = clock(),
    reads = [],
    errors = []
  const app = openCompany(':memory:', company, {
    ...c,
    onError: (e) => errors.push(e.message),
    checks: [
      {
        id: 'slow',
        scope: 'company',
        everyMs: 100,
        read() {
          throw Error('private')
        }
      },
      {
        id: 'ok',
        scope: 'company',
        everyMs: 120,
        read() {
          reads.push('ok')
        }
      }
    ]
  })
  t.after(() => app.close())
  c.fire(200)
  await app.settled()
  assert.equal(errors.length, 1)
  assert(!errors[0].includes('private'))
  assert.equal(c.next(), 220)
  c.fire(220)
  await app.settled()
  assert.deepEqual(reads, ['ok'])
  assert(c.next() > 220)
})

test('a planner exception at a deadline cannot lose the next alarm', async (t) => {
  const c = clock()
  let fail = false,
    errors = 0
  const app = openCompany(':memory:', company, {
    ...c,
    devices() {
      if (fail) throw Error('unavailable')
      return []
    },
    onError: () => errors++
  })
  t.after(() => app.close())
  app.receive(event('a', 1, { retryAt: 200 }))
  app.receive(event('b', 1, { retryAt: 400 }))
  fail = true
  c.fire(200)
  assert.equal(errors, 1)
  assert(c.next() > 200 && c.next() <= 400)
})

test('an early resource callback refreshes candidates without forging a card revision or calling authority', async (t) => {
  const c = clock(),
    changes = []
  let online = false,
    grants = 0,
    reads = 0
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [
      {
        ...pool,
        targets: () => ['shared'],
        read() {
          reads++
          return true
        },
        publish(value) {
          const changed = online !== value
          online = value
          return changed
        }
      }
    ],
    devices: () => [
      {
        id: 'desk',
        authorized: true,
        online,
        validUntil: 500,
        capabilities: [],
        availableMemoryMiB: 100,
        freeDiskMiB: 100,
        cpuPercent: 0,
        capacity: 1,
        active: 0
      }
    ],
    authority() {
      grants++
    },
    acceptIfIdle() {
      assert.fail('no delivery')
    },
    onChange: (v) => changes.push(v)
  })
  t.after(() => app.close())
  app.receive(
    event('item', 1, {
      status: 'todo',
      blockedBy: null,
      sessionId: 'existing',
      writerStopped: true,
      authorized: true,
      busy: false,
      requirements: { capabilities: [], memoryMiB: 10, diskMiB: 2, maxCpuPercent: 90 },
      routes: [
        {
          deviceId: 'desk',
          pools: [{ id: 'pool', allowed: true, validUntil: 500, cost: 1, remaining: 5, reserved: 0 }]
        }
      ]
    })
  )
  assert.equal(changes.at(-1).candidate, null)
  app.invalidate('budget', 'shared')
  c.fire(100)
  await app.settled()
  assert.equal(changes.at(-1).candidate.id, 'item')
  assert.equal(changes.at(-1).cause, 'check')
  c.fire(200)
  await app.settled()
  assert.equal(reads, 2)
  assert.equal(changes.length, 2)
  assert.equal(app.snapshot()[0].version, 1)
  assert.equal(grants, 0)
})

test('a shared event-only check remembers later member deadlines without a periodic scan', async (t) => {
  const c = clock(),
    seen = []
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [
      {
        ...pool,
        everyMs: undefined,
        read() {
          seen.push(c.now())
        }
      }
    ]
  })
  t.after(() => app.close())
  app.batch(() => {
    app.receive(event('a', 1, { retryAt: 180 }))
    app.receive(event('b', 1, { retryAt: 230 }))
  })
  c.fire(180)
  await app.settled()
  assert.equal(app.checkState()[0].nextAt, 230)
  c.fire(230)
  await app.settled()
  assert.deepEqual(seen, [180, 230])
  assert.equal(c.next(), Infinity)
})

test('missed callback recovery may use a calendar or the actual next reset instead of a fixed interval', async (t) => {
  const c = clock(),
    seen = []
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [
      {
        id: 'accounts',
        scope: 'company',
        nextAt: (at, value) => value?.resetAt ?? 350,
        read() {
          seen.push(c.now())
          return { resetAt: 560 }
        }
      }
    ]
  })
  t.after(() => app.close())
  assert.equal(c.next(), 350)
  c.fire(360)
  await app.settled()
  assert.deepEqual(seen, [360])
  assert.equal(c.next(), 560)
})

test('timed out reads vacate logical slots and late data cannot publish', async (t) => {
  const c = clock(),
    seen = [],
    late = [],
    published = []
  const app = openCompany(
    ':memory:',
    { ...company, projects: ['a', 'b', 'c', 'd', 'e'] },
    {
      ...c,
      checks: [
        {
          scope: 'project',
          id: 'probe',
          everyMs: 100,
          timeoutMs: 50,
          read({ target }) {
            seen.push(target)
            return target === 'e' ? target : new Promise((r) => late.push(r))
          },
          publish: (value) => {
            published.push(value)
          }
        }
      ]
    }
  )
  t.after(() => app.close())
  c.fire(200)
  await Promise.resolve()
  assert.equal(seen.length, 4)
  assert.equal(c.next(), 250)
  c.fire(250)
  await app.settled()
  c.fire(250)
  await app.settled()
  late.forEach((f) => f('late'))
  await Promise.resolve()
  assert.deepEqual(published, ['e'])
  assert(c.next() > 250)
})

test('a newer definition fences an outstanding read and its old alarm', async (t) => {
  const c = clock(),
    path = file(t)
  let resolve,
    published = false
  const checks = [
    {
      ...pool,
      read: () =>
        new Promise((r) => {
          resolve = r
        }),
      publish() {
        published = true
      }
    }
  ]
  const app = openCompany(path, company, { ...c, checks })
  t.after(() => app.close())
  app.receive(event('a'))
  c.fire(200)
  await Promise.resolve()
  const other = openCompany(path, { ...company, version: 2, paused: true }, { checks })
  t.after(() => other.close())
  resolve('old')
  await app.settled()
  assert.equal(published, false)
  assert.equal(c.next(), Infinity)
  assert.deepEqual(other.checkState(), [])
})

test('a callback inside publish queues a single follow-up and keeps the new observation', async (t) => {
  const c = clock()
  let publishes = 0
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [
      {
        ...pool,
        everyMs: undefined,
        publish() {
          if (++publishes === 1) app.invalidate('budget', 'shared')
        }
      }
    ]
  })
  t.after(() => app.close())
  app.receive(event('a'))
  app.invalidate('budget', 'shared')
  c.fire(100)
  await app.settled()
  assert.equal(c.next(), 100)
  c.fire(100)
  await app.settled()
  assert.equal(publishes, 2)
  assert.equal(c.next(), Infinity)
})

test('a later deadline crossed during a slow read is not acknowledged by its earlier sample', async (t) => {
  const c = clock(),
    received = []
  let finish
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [
      {
        ...pool,
        everyMs: undefined,
        read() {
          received.push(c.now())
          return received.length === 1
            ? new Promise((r) => {
                finish = r
              })
            : null
        }
      }
    ]
  })
  t.after(() => app.close())
  app.batch(() => {
    app.receive(event('a', 1, { retryAt: 190 }))
    app.receive(event('b', 1, { retryAt: 220 }))
  })
  c.fire(190)
  await Promise.resolve()
  c.fire(220)
  finish()
  await app.settled()
  assert.equal(c.next(), 220)
  c.fire(220)
  await app.settled()
  assert.deepEqual(received, [190, 220])
})

test('a paused company has no alarms even when one original has a deadline', async (t) => {
  const c = clock()
  const app = openCompany(':memory:', { ...company, paused: true }, { ...c, checks: [pool] })
  t.after(() => app.close())
  app.receive(event('a', 1, { retryAt: 200 }))
  assert.deepEqual(app.checkState(), [])
  assert.equal(c.next(), Infinity)
})

test('unrelated hints cannot bypass failure backoff', async (t) => {
  const c = clock()
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [
      {
        ...pool,
        read() {
          throw Error('busy')
        }
      }
    ]
  })
  t.after(() => app.close())
  app.receive(event('a'))
  c.fire(200)
  await app.settled()
  const retry = c.next()
  c.jump(250)
  app.invalidate('budget', 'shared')
  assert.equal(c.next(), retry)
})

test('a canceled callback from an old alarm cannot wake a re-created target', async (t) => {
  const c = clock(),
    callbacks = [],
    reads = []
  const app = openCompany(':memory:', company, {
    ...c,
    schedule(fn, delay) {
      callbacks.push(fn)
      return c.schedule(fn, delay)
    },
    checks: [
      {
        ...pool,
        read() {
          reads.push(c.now())
        }
      }
    ]
  })
  t.after(() => app.close())
  app.receive(event('a'))
  app.receive(event('a', 2, { paused: true }))
  c.jump(125)
  app.receive(event('a', 3))
  callbacks[0]()
  await app.settled()
  assert.deepEqual(reads, [])
  assert.equal(c.next(), 225)
  c.fire(225)
  await app.settled()
  assert.deepEqual(reads, [225])
})

test('two changed sources in one turn share a single read-only company projection', async (t) => {
  const c = clock(),
    events = []
  const app = openCompany(':memory:', company, {
    ...c,
    onChange: (r) => events.push(r.cause),
    checks: [{ ...pool, targets: () => ['A', 'B'], publish: () => true }]
  })
  t.after(() => app.close())
  app.receive(event('a'))
  c.fire(200)
  await app.settled()
  assert.deepEqual(events, ['facts', 'check'])
})

test('a pending event-only hint survives restart but a completed read is not replayed', async (t) => {
  const db = file(t),
    c = clock()
  let reads = 0
  const open = () =>
    openCompany(db, company, { ...c, checks: [{ ...pool, everyMs: undefined, read: () => ++reads }] })
  let app = open()
  app.receive(event('a'))
  app.invalidate('budget', 'shared')
  await app.close()
  c.jump(300)
  app = open()
  c.fire(300)
  await app.settled()
  await app.close()
  app = open()
  t.after(() => app.close())
  assert.equal(reads, 1)
  assert.equal(c.next(), Infinity)
})

test('bad check definitions and target keys fail closed', async (t) => {
  for (const checks of [
    [pool, pool],
    [{ ...pool, everyMs: 0 }],
    [{ ...pool, scope: 'card' }],
    [{ ...pool, everyMs: 2, nextAt: () => 1000 }],
    [{ ...pool, read: null }]
  ]) {
    assert.throws(() => openCompany(':memory:', company, { checks }), /check definition/)
  }
  const c = clock()
  const app = openCompany(':memory:', company, { ...c, checks: [{ ...pool, targets: () => [''] }] })
  t.after(() => app.close())
  assert.throws(() => app.receive(event('a')), /check target/)
  assert.deepEqual(app.checkState(), [])
})

test('a membership change rechecks only remaining subscribers and never publishes the old snapshot', async (t) => {
  const c = clock(),
    published = []
  let finish
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [
      {
        ...pool,
        read: ({ subscriptions }) =>
          subscriptions.length === 2
            ? new Promise((r) => {
                finish = r
              })
            : 'new',
        publish: (value, ctx) => {
          published.push([value, ctx.subscriptions.map((s) => s.cardId)])
        }
      }
    ]
  })
  t.after(() => app.close())
  app.batch(() => {
    app.receive(event('a'))
    app.receive(event('b'))
  })
  c.fire(200)
  await Promise.resolve()
  app.receive(event('a', 2, { status: 'done' }))
  finish('old')
  await app.settled()
  c.fire(200)
  await app.settled()
  assert.deepEqual(published, [['new', ['b']]])
})

test('an empty list of checks never changes existing deadline delivery policy', async (t) => {
  const c = clock(),
    tried = []
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [],
    devices: () => [
      {
        id: 'desk',
        authorized: true,
        online: true,
        validUntil: 500,
        capabilities: [],
        availableMemoryMiB: 100,
        freeDiskMiB: 100,
        cpuPercent: 0,
        capacity: 1,
        active: 0
      }
    ],
    authority({ card }) {
      tried.push(card.id)
    },
    acceptIfIdle() {
      assert.fail('no grant')
    }
  })
  t.after(() => app.close())
  app.receive(
    event('a', 1, {
      status: 'todo',
      blockedBy: null,
      sessionId: 'existing',
      writerStopped: true,
      authorized: true,
      busy: false,
      retryAt: 150,
      requirements: { capabilities: [], memoryMiB: 10, diskMiB: 2, maxCpuPercent: 90 },
      routes: [
        {
          deviceId: 'desk',
          pools: [{ id: 'pool', allowed: true, validUntil: 500, cost: 1, remaining: 5, reserved: 0 }]
        }
      ]
    })
  )
  c.fire(150)
  await app.settled()
  assert.deepEqual(tried, ['a'])
})

test('a live quote cooldown wakes its registered reader even if the card has no retryAt', async (t) => {
  const c = clock(),
    samples = []
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [{ ...pool, everyMs: undefined, targets: () => ['shared'], read: () => samples.push(c.now()) }],
    budget: () => ({
      sources: [
        { origin: 'local', poolId: 'shared', trusted: true, sampledAt: 90, validUntil: 500, retryAt: 170 }
      ],
      offers: [{ poolId: 'shared', modelAllowed: true, deviceAllowed: true, validUntil: 500 }],
      holds: []
    })
  })
  t.after(() => app.close())
  app.receive(event('a', 1, { status: 'todo', blockedBy: null, busy: false, authorized: true }))
  assert.equal(c.next(), 170)
  assert.equal(app.checkState()[0].nextAt, 170)
  c.fire(170)
  await app.settled()
  assert.deepEqual(samples, [170])
  assert.equal(c.next(), Infinity)
})

test('readers over the concurrency limit retain a due quote after its deadline disappears', async (t) => {
  const c = clock(),
    samples = []
  const app = openCompany(':memory:', company, {
    ...c,
    checks: [
      {
        ...pool,
        everyMs: undefined,
        targets: () => ['one', 'two', 'three', 'four', 'five'],
        read: ({ target }) => samples.push(target)
      }
    ],
    budget: () => ({
      sources: [
        { origin: 'local', poolId: 'shared', trusted: true, sampledAt: 90, validUntil: 500, retryAt: 170 }
      ],
      offers: [{ poolId: 'shared', modelAllowed: true, deviceAllowed: true, validUntil: 500 }],
      holds: []
    })
  })
  t.after(() => app.close())
  app.receive(event('a', 1, { status: 'todo', blockedBy: null, busy: false, authorized: true }))
  assert.equal(c.next(), 170)
  assert.equal(app.checkState()[0].nextAt, 170)
  c.fire(170)
  await app.settled()
  assert.equal(samples.length, 4)
  c.fire(170)
  await app.settled()
  assert.equal(new Set(samples).size, 5)
  assert.equal(c.next(), Infinity)
})
