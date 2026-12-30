import test from 'node:test'
import assert from 'node:assert/strict'
import { renderBoard } from '../packages/board/index.js'

const at = Date.UTC(2031, 0, 2)
const health = { at, tracked:10, assessed:10, quoted:1, sourceCount:2, windows:4,
  cooling:1, remote:1, nextCheckAt:null }
const coverage = { tracked:10, missingRole:2, missingScope:3, missingQuote:4, ready:1 }
function resources(patch, mode = 'native') {
  const snapshot = { mode, checkedAt:at+1000, budgetHealth:{ ...health, ...patch } }
  return renderBoard(snapshot).split('<section id="resources"')[1].split('</main>')[0]
}
const words = html => html.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ')

test('explains the budget checks for each card without requiring a model catalog', () => {
  const report = words(resources({ coverage }))
  for (const value of ['预算依据','缺岗位 2','缺授权范围 3','缺报价 4','依据齐全 1','业务派工未开启'])
    assert.ok(report.includes(value),value)
  assert.doesNotMatch(report,/模型目录|允许派工/)
  for (const patch of [{ready:2},{missingQuote:null},{missingRole:-1,missingScope:6},{tracked:11,ready:2}])
    assert.match(words(resources({coverage:{...coverage,...patch}})),/预算依据 未知/)
  assert.match(words(resources({at:at-300000,coverage})),/预算依据 未知/)
  for (const legacy of [resources({}),resources({coverage},'shadow')])
    assert.doesNotMatch(legacy,/预算依据/)
})

const model = (id,multiplier,retryAt=null) => ({ id, multiplier, retryAt })
const catalog = { at, failed:1, sources:[
  {id:'private-a',label:'源甲',models:[model('common',0),model('omega',null)]},
  {id:'private-a',label:'源甲',models:[model(' common ',0),model('beta',0.75)]},
  {id:'private-b',label:'源乙',models:[model('common',3,at+30000)]}
] }

test('coverage and model discovery are independent of dispatch, pricing and scope evidence',()=>{
  const counters={scopeChecked:6,scopeDenied:1,scopeUnknown:2,quoteRequested:3}
  const render=patch=>words(resources({coverage,catalog,...counters,...patch}))
  assert.match(render({}),/范围已判定 6 .*其中未获许可 1 .*范围未知 2 .*已请求报价 3 .*完整报价 1/)
  for(const key of Object.keys(counters)){
    const partial={...counters}
    delete partial[key]
    const report=words(resources({coverage,catalog,...partial}))
    assert.match(report,/许可范围与报价未知/)
    assert.match(report,/缺岗位 2 .*缺授权范围 3 .*缺报价 4/)
    assert.match(report,/4 个模型条目/)
    assert.doesNotMatch(report,/完整报价 \d|范围已判定 \d|已请求报价 \d/)
  }
  for(const broken of [{...coverage,ready:2},{...coverage,missingRole:1,missingScope:4}]){
    const report=render({coverage:broken})
    assert.match(report,/许可范围与报价未知/)
    assert.doesNotMatch(report,/完整报价 \d|其中未获许可 \d/)
  }
})

test('collapses the directory, merging duplicate IDs only within one source', () => {
  const html = resources({catalog})
  const report = words(html)
  for (const value of ['模型目录','2 个来源','4 个模型条目','1 个来源采集失败','仅作目录','源甲 3 个模型',
    '源乙 1 个模型','common 0×','omega 倍率未知','beta 0.75×','common 3×','冷却至 2031-01-02 00:00:30 UTC'])
    assert.ok(report.includes(value),value)
  assert.equal(report.match(/common/g)?.length,2)
  assert.equal(report.match(/源甲/g)?.length,1)
  assert.match(html,/<details[^>]*>\s*<summary>[^<]*模型目录/)
  assert.doesNotMatch(html,/private-[ab]|<details[^>]*\bopen\b|免费|预算依据/)
  assert.doesNotMatch(resources({catalog},'shadow'),/模型目录/)
})

test('does not infer an empty or current directory from expired or missing observations', () => {
  for (const patch of [{at:at-299000},{at:at+1001},{sources:null},{failed:undefined},
    {sources:[null]}, {sources:[{id:'',models:[]}]}, {sources:[{id:1,models:null}]},
    {sources:[{id:'one',models:[{id:null}]}]}]) {
    const report = words(resources({coverage,catalog:{...catalog,...patch}}))
    assert.match(report,/模型目录 未知/)
    assert.match(report,/依据齐全 1/)
    assert.doesNotMatch(report,/common|0 个模型条目/)
  }
  const failed = words(resources({catalog:{at,sources:[],failed:3}}))
  assert.match(failed,/3 个来源采集失败/)
  assert.doesNotMatch(failed,/0 个来源|0 个模型条目/)
  assert.match(words(resources({catalog:{at,sources:[],failed:0}})),/0 个来源 · 0 个模型条目/)
  assert.match(words(resources({at:at-300000,catalog})),/common 0×/)
})

test('escapes labels, treats conflicting rates as unknown and preserves the longest active cooldown', () => {
  const rows = [
    model('delta',0,at+50000), model('delta',0,at+10000), model('delta',2),
    model('<img src=x>',-1),model('bad','<script>alert(1)</script>'), model('expired',2,at+1000)
  ]
  for (const models of [rows,[...rows].reverse()]) {
    const html = resources({catalog:{at,failed:0,sources:[{id:'private-key',label:'A&B <em>"Ü"</em>',models}]}})
    const report = words(html)
    assert.match(report,/A&amp;B &lt;em&gt;&quot;Ü&quot;&lt;\/em&gt;/)
    assert.match(report,/delta 倍率未知 冷却至 2031-01-02 00:00:50 UTC/)
    assert.equal(report.match(/冷却至/g)?.length,1)
    assert.match(report,/&lt;img src=x&gt; 倍率未知/)
    assert.match(report,/bad 倍率未知/)
    assert.doesNotMatch(html,/private-key|<img|<script>|alert\(|-1×|0×/)
  }
})
