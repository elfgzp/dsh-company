import { isAbsolute } from 'node:path'
import { openChannel, readPair } from './channel.js'
import { registerDsh } from './dsh.js'
import { notifyCodex } from './codex.js'

export const name='company-channel'
export const inject=['tools']

// The peer is supplied by the host. Tool inputs never select a server,
// executable, path, destination, session, notification format or role.
export function install(ctx,root,getPeer=()=>null) {
  if (!root || !isAbsolute(root)) return
  const channel=openChannel(root)
  let closed=false
  async function send(side,session,input) {
    const result=channel.send(side,session,input)
    if(result.status!=='pending')return result
    // The message is durable already. A dropped notification must not
    // turn successful submission into a request to send the text again.
    try {
      const rpc=getPeer()
      if(typeof rpc!=='function')return result
      const pair=readPair(root)
      if(pair.dsh!==session)return result
      const id=channel.claimNotice('codex',pair.codex)
      if(!id)return result
      const notify=await notifyCodex((method,params)=>{
        if(closed||readPair(root).key!==pair.key)throw Error('Pair changed')
        return rpc(method,params)
      },pair.codex,id)
      if(!closed)channel.noticeResult('codex',pair.codex,id,notify)
    } catch { /* Receive is available independently of the optional notice. */ }
    return result
  }
  let unbind
  try { unbind=registerDsh(ctx,{...channel,send}) }
  catch (err) { channel.close();throw err }
  return ()=>{
    if(closed)return
    closed=true
    try { unbind() } finally { channel.close() }
  }
}

export function apply(ctx) {
  return install(ctx,process.env.DSH_COMPANY_CHANNEL_DIR,()=>{
    const peer=ctx.get?.('companyCodexNotice')
    if(peer?.version===1&&typeof peer.rpc==='function')return peer.rpc.bind(peer)
  })
}
