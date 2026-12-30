import test from 'node:test'
import assert from 'node:assert/strict'
import { renderBoard } from '../packages/board/index.js'

const at = Date.UTC(2031, 0, 2)
const native = { mode:'native', at, checkedAt:at+1000 }
const handover = { complete:true, at, peers:2, listed:240, pages:3, candidates:8,
  matched:5, absent:2, shared:1, checked:3, other:'hidden-value' }
const words = html => html.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ')
const summary = snapshot => words(renderBoard(snapshot).split('<section id="metrics"')[0].split('<main')[1])

test('directory identities and observable queues are separate optional native measurements', () => {
  const report = summary({ ...native, handover })
  for (const label of ['目录匹配 5 / 8','队列可核 3 / 5','未找到 2','重复关联 1','2 台设备','3 页','240 条记录'])
    assert.ok(report.includes(label), label)
  assert.doesNotMatch(report,/hidden-value/)
  for (const sample of [native, { ...native, mode:'shadow', handover }])
    assert.doesNotMatch(summary(sample),/目录匹配|队列可核/)
})

test('an actual zero is separate from partial, old, inconsistent or future measurements', () => {
  const read = patch => summary({ ...native, handover:{ ...handover, ...patch } })
  assert.match(read({checked:0}),/队列可核 0 \/ 5/)
  assert.match(read({matched:0, absent:7, checked:0}),/目录匹配 0 \/ 8/)
  for (const patch of [{complete:false},{at:native.checkedAt-300000},{at:native.checkedAt+1},
    {pages:-1},{listed:4},{peers:0},{matched:4},{checked:6},{checked:'private-value'},{shared:null}]) {
    const report = read(patch)
    assert.match(report,/目录匹配 未知/)
    assert.match(report,/队列可核 未知/)
    assert.doesNotMatch(report,/private-value|目录匹配 0|队列可核 0/)
  }
})

const budgetHealth = { at, tracked:18, assessed:12, quoted:3, sourceCount:4, windows:6,
  cooling:2, remote:1, nextCheckAt:at+90000, extra:'hidden-value' }
const resources = snapshot => words(renderBoard(snapshot).split('<section id="resources"')[1].split('</main>')[0])

test('resources distinguish readings, complete quotes and the separate dispatch decision', () => {
  const snapshot = { ...native, budgetHealth }
  const report = resources(snapshot)
  for (const value of ['额度读数','实测来源 4','有效读数 6','退避模型 2','远端设备 1',
    '派工许可','需跟进 18','已核预算 12','完整报价 3','业务派工未开启','下次复查'])
    assert.ok(report.includes(value), value)
  assert.doesNotMatch(report,/hidden-value|已获授权|允许派工/)
  assert.doesNotMatch(summary(snapshot),/额度读数|派工许可/)
  for (const sample of [native, { ...snapshot, mode:'shadow' }])
    assert.doesNotMatch(resources(sample),/额度读数|派工许可/)
})

test('invalid or stale diagnostics cannot claim a quote or silently imply zero', () => {
  const read = patch => resources({ ...native, budgetHealth:{ ...budgetHealth, ...patch } })
  for (const patch of [{tracked:-1},{quoted:13},{assessed:19},{sourceCount:7},{windows:'raw-value'},
    {cooling:null},{remote:0.1},{at:native.checkedAt-300000},{at:native.checkedAt+1},
    {nextCheckAt:'raw-value'}]) {
    const report = read(patch)
    assert.match(report,/额度读数 未知/)
    assert.match(report,/派工许可/)
    assert.doesNotMatch(report,/raw-value|已核预算 \d|完整报价 \d|实测来源 \d|有效读数 \d/)
  }
  assert.match(read({quoted:0,nextCheckAt:null}),/完整报价 0/)
  assert.match(read({nextCheckAt:at+1000}),/复查已到期/)
})

test('reports directory-only hosts separately from queue probes and budget reporters',()=>{
  const coverage={matchPeers:0,listOnlyPeers:2,unknown:2,cold:0,unregistered:0}
  const render=extra=>summary({...native,handover:{...handover,...coverage,checked:0,matched:2,absent:5,...extra}})
  const page=render({})
  assert.match(page,/仅支持目录 2/)
  assert.match(page,/支持队列核对 0/)
  assert.match(page,/队列未知 2/)
  assert.match(page,/目录未命中不代表会话不存在/)
  const mixed=render({matchPeers:1,listOnlyPeers:1,unknown:0,cold:1,unregistered:1})
  assert.match(mixed,/未加载 1/)
  assert.match(mixed,/未登记 1/)
  for(const patch of [{matchPeers:2},{unknown:3},{cold:-1},{unknown:'hidden-value'},{complete:false}]){
    assert.doesNotMatch(render(patch),/仅支持目录|支持队列核对|hidden-value/)
  }
  assert.match(resources({...native,budgetHealth}),/上报预算的远端设备 1/)
})

test('an unplugged budget authority is distinct from an exhausted account',()=>{
 const read=patch=>resources({...native,budgetHealth:{...budgetHealth,quoted:0,...patch}})
 assert.match(read({authority:false}),/未收到预算岗的核价凭据/)
 assert.doesNotMatch(read({authority:false}),/账户耗尽/)
 for(const patch of [{},{authority:true},{authority:false,at:at+2000}]){
   assert.doesNotMatch(read(patch),/未收到预算岗的核价凭据/)
 }
})

test('remote roster counts and scanned directories have different meanings from queue and budget',()=>{
 const read=patch=>summary({...native,handover:{...handover,reason:'complete',rosterKnown:true,
   remotePeers:5,onlinePeers:4,scannedPeers:2,...patch}})
 assert.match(read({}),/远端名册 5 · 在线 4 · 可核目录 2 · 已扫描 2/)
 assert.match(read({reason:'scanIncomplete',complete:false,scannedPeers:1}),/已扫描 1.*目录核对未完成/)
 assert.match(read({reason:'noEligible',complete:false,onlinePeers:0,peers:0,scannedPeers:0}),/在线 0.*没有可核目录的远端/)
 assert.match(read({reason:'devicesFailed',complete:false,rosterKnown:false}),/设备列表读取失败，在线数量待核/)
 for(const patch of [{onlinePeers:6},{scannedPeers:3},{reason:'rosterChanged',complete:false},
    {rosterKnown:false},{reason:'private-value'},{at:native.checkedAt-300000}]) {
   const report=read(patch)
   assert.doesNotMatch(report,/远端名册 \d|已扫描 \d|private-value|目录匹配 5/)
 }
})
