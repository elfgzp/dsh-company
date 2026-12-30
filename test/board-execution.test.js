import test from 'node:test'
import assert from 'node:assert/strict'
import { renderBoard } from '../packages/board/index.js'

const at = Date.UTC(2031,0,2)
const snapshot = {mode:'native',at,checkedAt:at+1000,budgetHealth:{at,tracked:2,assessed:2,quoted:2,
  sourceCount:1,windows:1,cooling:0,remote:0,nextCheckAt:null}}
const live = {status:'in_progress',active:true,sessionId:'example'}
const views = html => [html.split('<main')[1].split('<section id="metrics"')[0],
  html.split('<section id="resources"')[1].split('</main>')[0]]

test('the native overview and resource panel distinguish a connected adapter from per-card permission', () => {
  for (const input of [snapshot,{...snapshot,budgetHealth:null}]) {
    const html = renderBoard({...input,executionConnected:true})
    for (const view of views(html)) {
      assert.match(view,/已接入/)
      assert.match(view,/开工须逐单授权/)
      assert.doesNotMatch(view,/业务派工未开启|只读跟进|已获授权|允许派工/)
    }
    assert.doesNotMatch(html,/data-state="running"/)
  }
  for (const executionConnected of [undefined,0,false,1,'true',{}]) {
    const [summary,resources] = views(renderBoard({...snapshot,executionConnected}))
    assert.match(summary,/只读跟进/)
    for (const view of [summary,resources]) assert.match(view,/业务派工未开启/)
  }
  assert.doesNotMatch(renderBoard({...snapshot,mode:'demo',executionConnected:true}),/开工须逐单授权/)
})

const states = html => Array.from(html.matchAll(/data-state="([a-z]+)"/g), m => m[1])

test('only live sessions with unexpired execution evidence count, except legacy cards without that field', () => {
  const fresh = {...live,executionUntil:snapshot.checkedAt+1}
  const invalid = [
    ...[at,at+1,snapshot.checkedAt,null,undefined,0,-1,NaN,Infinity,'future',String(at+5000),
      Number.MAX_SAFE_INTEGER,at+1234.5].map(executionUntil => ({...live,executionUntil})),
    ...['', '   ', null, 123].map(sessionId => ({...fresh,sessionId})),
    {...fresh,active:false}, {...fresh,paused:true}
  ]
  const html = renderBoard({...snapshot,cards:[live,fresh,...invalid]})
  assert.deepEqual(states(html),['running','running',...invalid.map(() => 'unverified')])
  assert.ok(html.includes('执行中</span><strong>2</strong>'))
})

test('execution checks use the snapshot clock and reject missing or invalid time', () => {
  const cards = [live,{...live,executionUntil:at+1}]
  assert.deepEqual(states(renderBoard({at,cards})), ['running','running'])
  for (const clock of [{},{at:NaN},{at,checkedAt:-1},{at,checkedAt:at+.5},{at,checkedAt:'invalid'}]) {
    assert.deepEqual(states(renderBoard({...clock,cards})), ['running','unverified'])
  }
})
