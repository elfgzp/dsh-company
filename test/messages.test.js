import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyMessage, renderOwnerQuestion } from '../packages/messages/index.js'

const question = Object.freeze({
  id:'q-1', cardId:'card-1', version:3, open:true,
  context:'家庭菜谱封面要选一种插画风格',
  request:'给手写菜谱画一张适合黑白打印的封面',
  progress:'已画好一幅线描草图和一幅水彩草图，分别试印过',
  blocker:'试印时水彩浅色部分不清楚，封面用哪一幅？',
  options:Object.freeze([
    Object.freeze({id:'A',label:'用线描画',impact:'黑白打印清晰，可以直接装订'}),
    Object.freeze({id:'B',label:'用水彩画',impact:'保留柔和色彩，需要重新调色并试印'}),
  ]),
  recommended:'A', rationale:'线描画在普通打印纸上更容易看清',
})
const message = Object.freeze({
  id:'msg-1',agentId:'helper',threadId:'thread-1',senderId:'owner',intent:'consult',
})
const binding = Object.freeze({
  agentId:'helper',threadId:'thread-1',ownerId:'owner',
  actor:Object.freeze({id:'owner',kind:'person',verified:true}),
  processedIds:Object.freeze([]),active:false,queued:0,
  cardId:question.cardId,version:question.version,question,
})
const reply = Object.freeze({
  ...message,intent:'reply',cardId:'card-1',version:3,questionId:'q-1',optionId:'B',
})

test('a bound conversation never implies delegation, even when its text looks like an order', () => {
  for (const intent of ['consult',undefined]) {
    const result = classifyMessage({...message,intent,text:'立即实施',authorized:true},binding)
    assert.equal(result.action,'consult')
    assert.deepEqual(Object.keys(result).sort(),['action','reason'])
  }
  assert.equal(classifyMessage({...message,intent:'request'},binding).action,'request')
  assert.equal(classifyMessage({...message,intent:'other'},binding).action,'hold')
  for (const changed of [{id:' '},{agentId:'other'},{threadId:'other'},{senderId:'other'},
    {intent:'request',optionId:'A'}]) assert.equal(classifyMessage({...message,...changed},binding).action,'hold')
})

test('duplicate deliveries and bot echoes are ignored before handling or appending', () => {
  for (const busy of [false,true]) {
    assert.deepEqual(classifyMessage(reply,{...binding,active:busy,processedIds:[reply.id]}),
      {action:'ignore',reason:'duplicate'})
    assert.deepEqual(classifyMessage(reply,{...binding,active:busy,actor:{...binding.actor,kind:'bot'}}),
      {action:'ignore',reason:'bot-echo'})
    assert.equal(classifyMessage({...reply,senderId:'helper'},
      {...binding,actor:{...binding.actor,id:'helper'}}).action,'ignore')
  }
})

test('active and queued work can only collect supplements, never dispatch or answer twice', () => {
  for (const load of [{active:true},{queued:1},{busy:true}]) {
    for (const input of [message,{...message,intent:'request'},reply]) {
      const result=classifyMessage(input,{...binding,...load})
      assert.equal(result.action,'supplement')
      assert.deepEqual(Object.keys(result).sort(),['action','reason'])
    }
    assert.equal(classifyMessage({...reply,version:2},{...binding,...load}).action,'hold')
    assert.equal(classifyMessage({...message,cardId:'other'},{...binding,...load}).action,'hold')
  }
  assert.equal(classifyMessage({...message,intent:'supplement'},binding).action,'supplement')
  assert.equal(classifyMessage({...message,intent:'supplement'},{...binding,cardId:null}).action,'hold')
})

test('only an authenticated owner reply on the current open question yields an option', () => {
  const result=classifyMessage({...reply,body:'not copied',raw:{secret:'not copied'}},binding)
  assert.deepEqual(result,{
    action:'answer',reason:'verified-option',cardId:'card-1',questionId:'q-1',version:3,optionId:'B',
  })
  const check = (fields = {},state = {}) =>
    assert.equal(classifyMessage({...reply,...fields},{...binding,...state}).action,'hold')
  for (const fields of [{cardId:null},{cardId:'card-2'},{questionId:'q-2'},{version:2},
    {version:'3'},{optionId:'C'},{optionId:'A B'},{optionId:'B '},{optionId:undefined},{intent:undefined}]) check(fields)
  for (const fields of [{ownerId:'other'},{version:4},{actor:null},{actor:{...binding.actor,verified:'true'}},
    {actor:{...binding.actor,kind:'other'}},{processedIds:null},{queued:-1},{active:undefined},{busy:'false'}]) check({},fields)
  for (const fields of [{open:false},{open:undefined},{id:null},{cardId:'other'},{version:4},
    {options:[question.options[0],question.options[0]]}]) check({},{question:{...question,...fields}})
  check({verified:true,senderId:'owner'},{actor:{...binding.actor,verified:false}})
  assert.equal(classifyMessage(null,null).action,'hold')
})

test('plain text supplies the full decision context and instructs the owner to reply on the original question', () => {
  const text = renderOwnerQuestion({...question,debug:'never-copy',links:['never-copy'],
    options:question.options.map(option=>({...option,raw:'never-copy'}))})
  for (const expected of [question.context,question.request,question.progress,question.blocker,
    question.id,question.cardId,'版本 3','回复','原题','建议选 A',question.rationale,
    ...question.options.flatMap(option => [option.id,option.label,option.impact])]) assert.ok(text.includes(expected),expected)
  assert.ok(text.length<=600)
  assert.doesNotMatch(text,/never-copy/)
})

test('the template fails closed on missing evidence, unsafe text, ambiguity or excessive length', () => {
  for (const patch of [
    ...['id','cardId','version','open','context','request','progress','blocker','rationale','recommended','options']
      .map(k=>({[k]:undefined})),
    {open:false},{version:0},{recommended:'X'},{options:[]},{options:[question.options[0]]},
    {options:[...question.options,{id:'C',label:'补充'}]},
    {options:[...question.options,{...question.options[0],id:'C'}]},
    {context:'unsafe\nextra option'},{request:'https://example.test/path'},{blocker:'<a>link</a>'},
    {rationale:'text\u202e'}, {context:'x'.repeat(400)},
    {context:'甲'.repeat(120),request:'乙'.repeat(120),progress:'丙'.repeat(120),blocker:'丁'.repeat(120)},
  ]) {
    assert.throws(()=>renderOwnerQuestion({...question,...patch}),TypeError)
  }
  assert.throws(()=>renderOwnerQuestion(null),TypeError)
})
