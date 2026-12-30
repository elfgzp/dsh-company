import test from 'node:test'
import assert from 'node:assert/strict'
import { renderBoard } from '../packages/board/index.js'

const at = Date.UTC(2031, 0, 2, 13, 40)
const example = {
  at, mode: 'shadow', cards: [{
    id: 'plan-7', title: '准备试用版', project: '新项目', priority: 'P1', role: '设计', owner: '小组甲',
    status: 'blocked', reason: '尚缺评审意见', next: '复核反馈', retryAt: at + 60_000,
    parent: 'parent-3', template: 'template-2', needsOwner: true,
    events: [{ type: 'request', at: at - 30_000, decision: '等待回复' }]
  }]
}

test('renders a standalone read-only snapshot with four views and traceable card details', () => {
  const html = renderBoard(example)
  assert.match(html, /^<!doctype html>/i)
  for (const value of ['工作台', '收件箱', '流程追踪', '资源', '影子模式', 'viewport',
    'plan-7', '准备试用版', '新项目', '设计', '小组甲', 'P1', '尚缺评审意见', '复核反馈',
    'parent-3', 'template-2', 'request', '等待回复', '回调记录',
    new Date(at + 60_000).toISOString()]) assert.ok(html.includes(value),value)
  assert.doesNotMatch(html, /<form\b|\s(?:src|href|onclick)=|\bfetch\s*\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage|\burl\s*\(/i)
})

test('does not count missing sessions or inactive work as running or requested decisions', () => {
  const cards = Object.freeze([
    {status:'in_progress', active:true, sessionId:'run-4', needsOwner:true},
    {status:'in_progress', active:false, sessionId:'run-5', needsOwner:'true'},
    {status:'in_progress', active:true, sessionId:' '},
    {status:'blocked', active:true, sessionId:'old-run'},
    {status:'todo'},
  ].map(Object.freeze))
  const html = renderBoard({ cards })
  assert.equal(html.match(/data-state="running"/g)?.length,1)
  assert.equal(html.match(/data-state="unverified"/g)?.length,2)
  assert.equal(html.match(/data-inbox="yes"/g)?.length,1)
  assert.match(html,/执行待核实/)
  assert.ok(html.includes('run-4'))
})

test('uses escaped text only, never raw payloads, data URLs or unlisted fields', () => {
  const unsafe = '</script><svg onload="bad()"> & </option><img src=x>'
  const html = renderBoard({
    at: unsafe, mode: unsafe, private: 'must-omit', devices:[{id:unsafe}], pools:[{id:unsafe}],
    cards: [{
      id:unsafe,title:unsafe,role:unsafe,project:unsafe,status:unsafe,owner:unsafe,priority:unsafe,
      sessionId:unsafe,reason:unsafe,next:unsafe,parent:unsafe,template:unsafe,notes:'must-omit',
      events:[{type:unsafe,decision:unsafe,raw:'must-omit'}]
    }]
  })
  assert.ok(html.includes('&lt;/script&gt;'))
  assert.doesNotMatch(html, /<svg onload|<img\b|must-omit|innerHTML|insertAdjacentHTML|document\.write/i)
  assert.equal(html.match(/<script\b/g)?.length,1)
  assert.equal(html.match(/<\/script>/g)?.length,1)
  assert.ok(!html.split('<script>')[1].split('</script>')[0].includes('bad()'))
})

test('distinguishes stale, unknown and zero observations without implying resource eligibility', () => {
  const html = renderBoard({at,mode:'demo',devices:[
    {id:'node-a',online:false,active:0,capacity:4},{id:'node-b',online:true}
  ],pools:[
    {id:'pool-a',remaining:0,reserved:0,validUntil:at},
    {id:'pool-b',remaining:700,reserved:32,validUntil:at+100000,retryAt:at+50000},
    {id:'pool-c'}
  ]})
  for (const label of ['演示','node-a','node-b','离线','在线','pool-a','pool-b','pool-c','已过期','退避中','未提供','700','32'])
    assert.ok(html.includes(label),label)
  assert.match(html,/>0</)
  assert.doesNotMatch(html,/NaN|Infinity|undefined|Invalid Date/)
})

test('handles incomplete inputs and does not fabricate event or device details', () => {
  for (const sample of [undefined,null,{}, {at:1e19, cards:[null,{status:'toString',events:[null]}], pools:{}, devices:[false]}]) {
    const html = renderBoard(sample)
    assert.ok(html.includes('暂无设备记录'))
    assert.ok(html.includes('暂无额度记录'))
    assert.doesNotMatch(html,/NaN|Infinity|undefined|Invalid Date|\[object Object\]/)
  }
})

test('combines windows of a pool and compares expiry against the viewing time', () => {
  const html = renderBoard({ at, checkedAt: at + 3000, pools: [
    {id: 'same', label: 'Metered', window: 'Weekly', unit: '%', validUntil: at+10, remaining: 55},
    {id: 'same', label: 'Metered', window: 'Daily', unit: '%', validUntil: at+10, remaining: 75}
  ], devices: [{ id: 'sample', cpuPercent: 30, freeDiskMiB: 900 }] })
  assert.equal(html.match(/Metered/g)?.length, 1)
  for (const value of ['Weekly', 'Daily', '55 %', '75 %', '已过期', '900 MiB', '30 %'])
    assert.ok(html.includes(value), value)
})

test('expired observations stay visibly separate from an available balance', () => {
  const html = renderBoard({ at, checkedAt: at + 3000, pools: [
    {id: 'p', sampledAt: at, remaining: null, lastRemaining: 4242, unit: 'credits', validUntil: at+1}
  ] })
  assert.ok(html.includes('历史读数'))
  assert.ok(html.includes('4242 credits'))
  assert.ok(html.includes('已过期'))
  assert.ok(!html.includes('退避中'))
})

test('shadow subscriptions and active flow counts have separate meanings', () => {
  const html = renderBoard({ mode:'shadow', subscriptionCount:3, flowCount:0 })
  assert.ok(html.includes('拟跟进 3 张卡'))
  assert.ok(html.includes('流程摘要 0 条'))
  assert.equal(html.includes('data-state="running"'), false)
})

test('an old source timestamp stays distinct from the time of opening a view', () => {
  const old = renderBoard({mode:'shadow', at, checkedAt:at+43*60000})
  assert.ok(old.includes('读取时距采集 43 分钟'))
  assert.ok(!renderBoard({mode:'shadow', at}).includes('读取时距采集'))
  assert.ok(!renderBoard({mode:'shadow', at, checkedAt:at-1}).includes('读取时距采集'))
})

test('native mode separates read-only tracking, flow waits, owner decisions and imported rules', () => {
  const html = renderBoard({
    mode: 'native', at, importedAt: at - 60000, checkedAt: at + 60000, subscriptionCount: 7,
    automation: { total: 15, enabled: 9, checkedAt: at - 120000 },
    flowCount: 5, flowWaiting: 4, flowMissing: 2,
    cards: [{ status: 'blocked', needsOwner: true }, { status: 'todo' }],
  })
  for (const value of ['原生模式', '已登记 7 张原单', '只读跟进', '业务派工未开启',
    '原生流程 5 条', '流程等待 4', '缺报告 2', '本人待确认 1',
    '旧规则 15 条', '启用 9 条', '仅迁入时']) assert.ok(html.includes(value), value)
  for (const [label, time] of [['本次核对', at], ['迁入源采集', at - 60000], ['旧规则核对', at - 120000]]) {
    assert.ok(html.includes(label + ' <time datetime="' + new Date(time).toISOString() + '"'), label)
  }
  assert.equal(html.match(/data-inbox="yes"/g)?.length, 1)
  assert.doesNotMatch(html, /拟跟进|读取时距采集|已接入流程摘要|data-state="running"/)
})

test('native summaries keep zero distinct from unknown and omit malformed private fields', () => {
  const unknown = renderBoard({
    mode: 'native', subscriptionCount: -1, flowCount: 'not-a-count',
    automation: { enabled: 30, total: 'private', checkedAt: 'private' },
  })
  assert.ok(unknown.includes('业务派工未开启'))
  assert.doesNotMatch(unknown, /已登记 -1|原生流程 0 条|启用 30 条|流程等待 0|缺报告 0|private|not-a-count/)
  const empty = renderBoard({ mode: 'native', subscriptionCount: 0, flowCount: 0, flowWaiting: 0, flowMissing: 0,
    automation: { total: 0, enabled: 0, checkedAt: at } })
  for (const label of ['已登记 0 张原单', '原生流程 0 条', '流程等待 0', '缺报告 0', '旧规则 0 条'])
    assert.ok(empty.includes(label), label)
  assert.doesNotMatch(renderBoard({ mode: 'demo', automation: { total: 5 } }), /业务派工未开启|旧规则 5 条/)
})

test('paused work keeps its stage in the list and details and never advertises a retry', () => {
  const html = renderBoard({ mode: 'native', at, cards: [
    { id: 'one', status: 'todo', paused: true, retryAt: at + 80000, next: 'old-action' },
    { id: 'two', status: 'todo' },
    { id: 'three', status: 'in_progress', paused: true, active: true, sessionId: 'old' },
  ] })
  assert.equal(html.match(/待办 · 已暂停/g)?.length, 2)
  assert.equal(html.match(/data-state="todo"/g)?.length, 2)
  assert.equal(html.match(/data-paused="yes"/g)?.length, 2)
  assert.match(html, /<option value="paused">已暂停<\/option>/)
  assert.doesNotMatch(html, /old-action|下次复查|data-state="running"/)
  assert.ok(!renderBoard({ cards: [{ status: 'todo' }] }).includes('待办 · 已暂停'))
})

test('priority labels take precedence in both views and are escaped like all other text', () => {
  const html = renderBoard({ cards: [
    { id: 'one', status: 'todo', priority: 'obsolete', priorityLabel: '<Demo>' },
    { id: 'two', status: 'todo', priority: 'fallback', priorityLabel: '  ' },
  ] })
  assert.equal(html.match(/&lt;Demo&gt;/g)?.length, 2)
  assert.equal(html.match(/fallback/g)?.length, 2)
  assert.doesNotMatch(html, /obsolete|<Demo>/)
})
