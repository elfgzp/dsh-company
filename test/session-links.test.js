import test from 'node:test'
import assert from 'node:assert/strict'
import {createWorkspace,boardRoute} from '../packages/host/index.js'
import {renderBoard} from '../packages/board/index.js'

const ref='5'.repeat(32)
const route={deviceId:'render-1',workspaceId:'project',sessionId:'unique',instance:'a'.repeat(32),local:false,private:'hidden-note'}
const card={id:'a',title:'Review',sessionLink:{ref,label:'Render One'},status:'blocked'}
const owner={principal:{kind:'owner'}}
async function request(host,token,peer=owner) {
 const res={setHeader(){},end(body){this.body=body}}
 await host.handler({method:'GET',headers:token?{'x-company-session':token}:{}},res,peer)
 return res
}
test('only owner resolves a current opaque reference, no session body or extra fields',async()=>{
 const ws=createWorkspace()
 const host=boardRoute(ws,renderBoard)
 let calls=0
 const off=ws.registerView(()=>({cards:[card]}),async key=>{calls++;return key===ref?route:null})
 const page=await request(host)
 assert.ok(page.body.includes('Render One'))
 assert(!page.body.includes('unique'))
 assert.equal((await request(host,ref,{principal:{kind:'guest'}})).statusCode,403)
 assert.equal((await request(host,'not-an-id')).statusCode,400)
 assert.equal(calls,0)
 const value=await request(host,ref)
 assert.equal(value.statusCode,200)
 const {private:_,...expected}=route
 assert.deepEqual(JSON.parse(value.body),expected)
 assert.equal((await request(host,'f'.repeat(32))).statusCode,409)
 off()
 assert.equal((await request(host,ref)).statusCode,409)
})
test('revoked view cannot return a stale destination',async()=>{
 const ws=createWorkspace(),host=boardRoute(ws,renderBoard)
 const off=ws.registerView(()=>({cards:[card]}),()=>{off();return route})
 assert.equal((await request(host,ref)).statusCode,409)
})
test('a traceable task links in all stages, an unbound card cannot guess a target',()=>{
 for(const status of ['in_progress','blocked','review','done','canceled','todo','pending']){
  const html=renderBoard({cards:[{...card,status,active:status==='in_progress',sessionId:'id'}]})
  assert.ok(html.includes('data-session-ref="'+ref+'"'))
  assert.ok(html.includes(status==='in_progress'?'打开当前会话':'查看原会话'))
 }
 const html=renderBoard({cards:[{...card,sessionLink:{ref:'unsafe',label:'bad'},sessionId:'partial'}]})
 assert(!html.includes('data-session-ref="unsafe"'))
 assert(html.includes('未核实'))
})
