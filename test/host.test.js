import assert from 'node:assert/strict'
import test from 'node:test'
import * as host from '../packages/host/index.js'

const owner = { principal: { kind: 'owner' } }
async function read(route, peer, method = 'GET') {
  const response = { setHeader() {}, end(value) { this.value = value } }
  await route.handler({ method, headers: {} }, response, peer)
  return response
}

test('only an admitted owner can see the selected snapshot, with revocation on detach', async () => {
  const service = host.createWorkspace()
  const route = host.boardRoute(service, snap => snap.cards.map(c => c.title).join())
  assert.equal(route.auth, 'required')
  assert.equal((await read(route, null)).statusCode, 403)
  assert.equal((await read(route, { principal: { kind: 'guest' } })).statusCode, 403)
  assert.equal((await read(route, owner, 'POST')).statusCode, 405)
  let calls = 0
  const release = service.registerView(() => ({ cards: [{ title: 'sample' + ++calls }] }))
  assert.throws(() => service.registerView(() => ({})))
  assert.equal((await read(route, owner)).value, 'sample1')
  release()
  assert.equal((await read(route, owner)).value, '')
  const off = service.registerView(async () => { off(); return { cards: [{ title: 'gone' }] } })
  assert.equal((await read(route, owner)).statusCode, 503)
})
