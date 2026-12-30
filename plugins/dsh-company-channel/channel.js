import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, closeSync, openSync } from 'node:fs'
import { resolve, join } from 'node:path'

export const validId=s=>typeof s==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(s)
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const day=86400000
const denied={status:'denied'}
function check(file,dir=false) {
  const s=lstatSync(file)
  if (!(dir?s.isDirectory():s.isFile()&&s.nlink===1) ||
    (process.getuid && (s.uid!==process.getuid() || (s.mode&0o077)))) throw Error('Private channel path required')
  return s
}
export function readPair(root) {
  check(root,true)
  const file=join(root,'pair.json')
  if(check(file).size>4096)throw Error('Invalid pair')
  const p=JSON.parse(readFileSync(file,'utf8'))
  if(!validId(p?.dsh)||!validId(p?.codex)||p.enabled!==true)throw Error('Pair not enabled')
  return {dsh:p.dsh,codex:p.codex,key:digest([p.dsh,p.codex])}
}

// A local channel is private to one OS account. A paired identity selects a
// route. It never grants permission to execute an operation or spend a quota.
export function openChannel(path,{now=Date.now}={}) {
  const root=realpathSync(resolve(path))
  check(root,true)
  const file=join(root,'messages.sqlite')
  try { closeSync(openSync(file,'wx',0o600)) } catch(e) { if(e.code!=='EEXIST')throw e }
  check(file)
  const db=new DatabaseSync(file)
  db.exec(`
    PRAGMA busy_timeout=1500;
    PRAGMA synchronous=FULL;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS messages(
      pair TEXT NOT NULL, id TEXT NOT NULL, sender TEXT NOT NULL, fingerprint TEXT NOT NULL,
      body TEXT, parent TEXT, at INTEGER NOT NULL, status TEXT NOT NULL, notice TEXT,
      PRIMARY KEY(pair,id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_unread ON messages(pair,sender)
      WHERE status IN ('pending','received');
    CREATE UNIQUE INDEX IF NOT EXISTS one_reply ON messages(pair,parent) WHERE parent IS NOT NULL;
  `)
  let closed=false
  const current=(side,session)=>{
    if(closed||!['codex','dsh'].includes(side))return null
    try {const p=readPair(root); return p[side]===session?p.key:null} catch{return null}
  }
  function transaction(side,session,fn,fail=denied) {
    const key=current(side,session)
    if(!key)return fail
    db.exec('BEGIN IMMEDIATE')
    try{
      const at=now()
      if(!Number.isSafeInteger(at)||at<0||key!==current(side,session))throw Error('Channel offline')
      db.prepare("UPDATE messages SET body=NULL,status='expired' WHERE body IS NOT NULL AND at<=?").run(at-day)
      db.prepare("DELETE FROM messages WHERE at<=?").run(at-30*day)
      const result=fn(key,at)
      db.exec('COMMIT')
      return result
    } catch(e){db.exec('ROLLBACK');throw e}
  }
  const find=(key,id)=>validId(id)&&db.prepare('SELECT * FROM messages WHERE pair=? AND id=?').get(key,id)
  const incoming=(key,side)=>db.prepare("SELECT * FROM messages WHERE pair=? AND sender<>? AND status IN ('pending','received')").get(key,side)
  const brief=row=>row?{id:row.id,status:row.status}:{status:'missing'}
  function ack(key,side,id){
    const row=find(key,id)
    if(!row||row.sender===side)return denied
    if(row.status==='pending')return {status:'unread'}
    if(row.status!=='received')return brief(row)
    db.prepare("UPDATE messages SET status='acknowledged', body=NULL WHERE pair=? AND id=?").run(key,id)
    return {status:'acknowledged',id}
  }
  return Object.freeze({
    allowed:(side,session)=>!!current(side,session),
    send(side,session,input){
      if(!input||Object.keys(input).some(k=>!['id','text','replyTo'].includes(k)))return denied
      const {id,text,replyTo}=input
      if(!validId(id)||typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>1200||
        /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)||
        (replyTo!==undefined&&!validId(replyTo)))return denied
      return transaction(side,session,(key,at)=>{
        const hash=digest([side,text.normalize('NFKC').trim().replace(/\s+/gu,' '),replyTo])
        const prior=find(key,id)
        if(prior)return prior.fingerprint===hash?brief(prior):{status:'conflict'}
        const same=db.prepare(`SELECT * FROM messages WHERE pair=? AND fingerprint=? AND
          (status IN ('pending','received') OR at>?) ORDER BY at DESC LIMIT 1`).get(key,hash,at-300000)
        if(same)return brief(same)
        const original=replyTo&&find(key,replyTo)
        if(replyTo&&(!original||original.sender===side||original.parent||original.status!=='received'))return denied
        if(db.prepare("SELECT 1 FROM messages WHERE pair=? AND sender=? AND status IN ('pending','received')").get(key,side))
          return {status:'busy'}
        if(db.prepare('SELECT count(*) n FROM messages WHERE pair=? AND at>?').get(key,at-3600000).n>=24)
          return {status:'cooldown'}
        if(replyTo)ack(key,side,replyTo)
        db.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?,?,'pending',NULL)").run(key,id,side,hash,text,replyTo??null,at)
        return {status:'pending',id}
      })
    },
    receive(side,session){
      return transaction(side,session,key=>{
        const row=incoming(key,side)
        if(!row)return {status:'empty'}
        db.prepare("UPDATE messages SET status='received' WHERE pair=? AND id=?").run(key,row.id)
        return {id:row.id,text:row.body,status:'received',...row.parent&&{replyTo:row.parent}}
      })
    },
    ack:(side,session,id)=>transaction(side,session,key=>ack(key,side,id)),
    status:(side,session,id)=>transaction(side,session,key=>brief(find(key,id))),
    claimNotice(side,session){
      return transaction(side,session,key=>{
        const row=incoming(key,side)
        if(!row||row.status!=='pending'||row.notice)return null
        db.prepare("UPDATE messages SET notice='claimed' WHERE pair=? AND id=?").run(key,row.id)
        return row.id
      },null)
    },
    noticeResult(side,session,id,result){
      return transaction(side,session,key=>{
        const row=incoming(key,side)
        if(!row||id!==row.id||row.notice!=='claimed')return denied
        const mark=result==='deferred'?null:result==='notified'?'notified':'unknown'
        db.prepare('UPDATE messages SET notice=? WHERE pair=? AND id=?').run(mark,key,id)
        return brief(row)
      })
    },
    close(){if(!closed){closed=true;db.close()}}
  })
}
