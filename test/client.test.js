import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import {createWorkspace, boardRoute} from '../packages/host/index.js'
import {renderBoard} from '../packages/board/index.js'

test('sidebar and main panel share one plugin key', () => {
  const registrations = []
  const loader = { load(spec) {
    spec.factory(() => ({})).apply({ slots: {
      inject: (_, f) => f(),
      register: definition => registrations.push(definition)
    } })
  } }
  vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: loader }
  })
  assert.equal(registrations.length, 2)
  assert.equal(registrations[0].id, 'company-policies')
  assert.equal(registrations[1].key, registrations[0].id)
})

test('a role approval shortcut resolves through the owner route and opens only a unique existing session', async () => {
  const ref = 'e'.repeat(32)
  const target = {deviceId:'host',workspaceId:'workspace',sessionId:'private-id',local:true,reason:'private-body'}
  const card = {id:'item',status:'todo',project:'Demo',reviewRole:'Reviewer',reviewSessionState:'approval',
    reviewLink:{ref,label:'Demo reviewer'}}
  const host = createWorkspace(), route = boardRoute(host, renderBoard)
  const off = host.registerView(()=>({mode:'native',cards:[card]}),key=>key===ref?target:null)
  let kind = 'owner'
  const fetch = async (url,{method='GET',headers}) => {
    assert.equal(url.pathname,route.path)
    assert.equal(method,'GET')
    const response = {setHeader(){},end(body){this.body=body}}
    await route.handler({method,headers:headers??{}},response,{principal:{kind}})
    return {status:response.statusCode,text:async()=>response.body}
  }
  const html = await (await fetch(new URL(route.path,'https://demo.invalid/'),{method:'GET'})).text()
  assert.equal(html.match(/查看岗位审批/g)?.length,2)
  assert.doesNotMatch(html,/private-id|private-body/)
  const opened = [], responses = []
  const workspace = {workspaceId:target.workspaceId,sessionIds:[target.sessionId]}
  const catalog = {phase:'ready',items:[workspace],archivedSessionIds:[]}
  const contentWindow = { postMessage(data){ responses.push(data) } }
  let receive, panel, loaded = false
  const react = {
    createElement(type,props){ if(type==='iframe')props.ref.current={contentWindow} },
    useState(value){ if(!loaded){loaded=true;return [html]} return [value,()=>{}] },
    useReducer:()=>[0,()=>{}], useRef:()=>({}),useEffect(){},
    useLayoutEffect(fn){ queueMicrotask(fn) }
  }
  const window = {addEventListener(topic,fn){if(topic==='message') receive=fn},
    __ModuleLoader__:{load(spec){
      spec.factory(()=>react).apply({
        inject(_,fn){fn({sessions:{list:{getSnapshot:()=>({phase:'ready',byId:{[target.sessionId]:{}}})}},
          workspaces:{list:{getSnapshot:()=>catalog}}})},
        slots:{inject:(_,fn)=>fn(),register(slot,fn){if(slot.name==='main')panel=fn}},
        uiWorkspace:{openSession:id=>opened.push(id)}
      })
    }}}
  const location = new URL('https://demo.invalid/')
  vm.runInNewContext(readFileSync(new URL('../client.js',import.meta.url),'utf8'),{
    window,document:{baseURI:location.href},location,URL,AbortController,fetch,setTimeout(){},clearTimeout(){}
  })
  panel()
  await Promise.resolve()
  const click = async () => {
    receive({origin:'null',source:contentWindow,data:{type:'company:session',ref}})
    await new Promise(resolve=>setImmediate(resolve))
  }
  await click()
  assert.deepEqual(opened,[target.sessionId])
  kind='guest'
  await click()
  kind='owner'
  catalog.archivedSessionIds.push(target.sessionId)
  await click()
  catalog.archivedSessionIds=[]
  workspace.sessionIds.push(target.sessionId)
  await click()
  workspace.sessionIds.pop()
  catalog.items.push({workspaceId:target.workspaceId,sessionIds:[]})
  await click()
  catalog.items.pop()
  off()
  await click()
  assert.deepEqual(opened,[target.sessionId])
  assert.equal(responses.length,6)
  assert.doesNotMatch(JSON.stringify(responses),/private-id|private-body/)
})
