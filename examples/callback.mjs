import { openLoop } from '@elfgzp/dsh-company/loop'

const decisions = []
const loop = openLoop(':memory:', {
  now: () => 100,
  onChange: ({ decisions: rows }) => decisions.push(rows[0].action)
})
try {
  const first = { source: 'demo', eventId: 'a', version: 1,
    card: { id: 'draft', status: 'blocked', blockedBy: 'budget',
      active: false, needsOwner: false, retryAt: 130 } }
  loop.receive(first)
  loop.receive(first)
  loop.receive({ ...first, eventId: 'b', version: 2,
    card: { ...first.card, resolved: true, retryAt: null, blockedBy: null, status: 'todo' } })
  loop.receive({ ...first, eventId: 'c', version: 3,
    card: { ...first.card, blockedBy: null, status: 'done' } })
  console.log(decisions.join(' → '))
} finally {
  loop.close()
}
