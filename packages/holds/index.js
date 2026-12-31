import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const ticket = row => digest([row.fingerprint,row.salt])
const quoteBinding = selection => digest([selection.deviceId,selection.provider,selection.modelId,selection.poolId,
  selection.windows.map(w=>[w.windowId,w.unit,w.cost])])

const ids = ['operationId','deviceId','runId','sessionId','cardId','domain','poolId']
const route = ['quoteId','provider','modelId','deviceId','poolId']
const keys = [...ids,'epoch','version','validUntil','selection']
const readings = ['windowId','unit','remaining','reserved','validUntil','sampledAt']
const named = s => typeof s==='string' && !!s && s.trim()===s && !/[\u0000-\u001f\u007f]/.test(s)
const nonnegative = n => Number.isFinite(n) && n>=0 && n<=Number.MAX_SAFE_INTEGER
const time = n => Number.isSafeInteger(n) && n>=0
const positive = n => time(n) && n>0
const data = (o,k) => {
  const descriptor = Object.getOwnPropertyDescriptor(o,k)
  return descriptor?.enumerable && Object.hasOwn(descriptor,'value')
}
const exact = (o,fields) => o && typeof o==='object' &&
  [null,Object.prototype].includes(Object.getPrototypeOf(o)) &&
  Reflect.ownKeys(o).length===fields.length && fields.every(k=>data(o,k))
const list = a => Array.isArray(a) && a.length>0 && Reflect.ownKeys(a).length===a.length+1 &&
  Object.keys(a).every((k,i)=>String(i)===k && data(a,k)) && Object.keys(a).length===a.length

function identity(job, signed=false) {
  if (!exact(job,signed?[...keys,'reservationId']:keys) || !ids.every(k=>named(job[k])) ||
      ![job.epoch,job.version,job.validUntil].every(positive)) return null
  const s = job.selection
  if (!exact(s,[...route,'windows']) || !route.every(k=>named(s[k])) ||
      s.deviceId!==job.deviceId || s.quoteId!==job.poolId || !list(s.windows)) return null
  const windows = new Map()
  for (const w of s.windows) {
    if (!exact(w,['windowId','unit','cost']) || !named(w.windowId) || !named(w.unit) ||
        !nonnegative(w.cost) || !w.cost || windows.has(w.windowId)) return null
    windows.set(w.windowId,[w.unit,w.cost])
  }
  return digest([ids.map(k=>job[k]),job.epoch,job.version,job.validUntil,route.map(k=>s[k]),[...windows]])
}

function available(job,capacity,at) {
  if (!time(at) || at>=job.validUntil || !list(capacity) || capacity.length!==job.selection.windows.length)
    return false
  const expected = new Map(job.selection.windows.map(w=>[w.windowId,w.unit]))
  for (const r of capacity) {
    const floor = Object.hasOwn(r,'floor')
    if (!exact(r,floor?[...readings,'floor']:readings) || !expected.has(r.windowId) ||
        expected.get(r.windowId)!==r.unit || !time(r.sampledAt) || r.sampledAt>at ||
        !time(r.validUntil) || r.validUntil<job.validUntil || !nonnegative(r.remaining) ||
        !nonnegative(r.reserved) || (floor && !nonnegative(r.floor))) return false
    expected.delete(r.windowId)
  }
  return !expected.size
}

// Normalize the decimal representations before adding. 324 decimal places
// cover even the smallest positive JS number. Never round a floor comparison.
const scale = 324
function amount(value) {
  const [digits, exponent='0'] = String(value).split('e')
  const [whole, fraction=''] = digits.split('.')
  return BigInt(whole+fraction) * 10n ** BigInt(scale+Number(exponent)-fraction.length)
}

export function openHolds(path, {now=Date.now}={}) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS holds (
      fingerprint TEXT PRIMARY KEY, salt TEXT NOT NULL,
      operation TEXT NOT NULL, epoch INTEGER NOT NULL, card TEXT NOT NULL, version INTEGER NOT NULL,
      run TEXT NOT NULL UNIQUE, quote TEXT NOT NULL UNIQUE, domain TEXT NOT NULL, session TEXT NOT NULL,
      settled INTEGER NOT NULL DEFAULT 0, UNIQUE(operation,epoch), UNIQUE(card,version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS held_card ON holds(card) WHERE settled=0;
    CREATE UNIQUE INDEX IF NOT EXISTS held_domain ON holds(domain) WHERE settled=0;
    CREATE UNIQUE INDEX IF NOT EXISTS held_session ON holds(session) WHERE settled=0;
    CREATE TABLE IF NOT EXISTS hold_basis (
      fingerprint TEXT PRIMARY KEY REFERENCES holds(fingerprint), original TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL, issued INTEGER NOT NULL, deadline INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS costs (
      fingerprint TEXT NOT NULL REFERENCES holds(fingerprint),
      pool TEXT NOT NULL, window TEXT NOT NULL, unit TEXT NOT NULL, cost TEXT NOT NULL,
      PRIMARY KEY (pool,window,fingerprint)
    );
    CREATE TABLE IF NOT EXISTS hold_settlement (
      fingerprint TEXT PRIMARY KEY REFERENCES holds(fingerprint), proof TEXT NOT NULL, evidence TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hold_provider_request (
      request_proof TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL REFERENCES holds(fingerprint)
    );
    CREATE TABLE IF NOT EXISTS hold_unstarted (
      fingerprint TEXT PRIMARY KEY REFERENCES holds(fingerprint), evidence TEXT NOT NULL,
      card TEXT NOT NULL, version INTEGER NOT NULL, quote TEXT NOT NULL, route TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS unstarted_card ON hold_unstarted(card,version);
    CREATE INDEX IF NOT EXISTS unstarted_quote ON hold_unstarted(quote)`)
  const find = db.prepare('SELECT fingerprint,salt,settled FROM holds WHERE fingerprint=?')
  const basis = db.prepare('SELECT * FROM hold_basis WHERE fingerprint=?')
  const prior = db.prepare('SELECT * FROM hold_basis WHERE original=?')
  const pin = db.prepare('INSERT INTO hold_basis VALUES (?,?,?,?,?)')
  const insert = db.prepare(`INSERT INTO holds
    (fingerprint,salt,operation,epoch,card,version,run,quote,domain,session)
    SELECT :fingerprint,:salt,:operation,:epoch,:card,:version,:run,:quote,:domain,:session
    WHERE NOT EXISTS (SELECT 1 FROM holds WHERE (card=:card AND version>=:version)
      OR (operation=:operation AND (epoch>=:epoch OR card<>:card OR domain<>:domain)))
      AND NOT EXISTS (SELECT 1 FROM hold_unstarted WHERE (card=:card AND version>:version)
        OR (quote=:quote AND (card<>:card OR version<>:version OR route<>:route)))`)
  const release = db.prepare('UPDATE holds SET settled=1 WHERE fingerprint=? AND settled=0')
  const saveSettlement = db.prepare('INSERT INTO hold_settlement VALUES (?,?,?)')
  const readSettlement = db.prepare('SELECT proof,evidence FROM hold_settlement WHERE fingerprint=?')
  const readProvider = db.prepare('SELECT request_proof FROM hold_provider_request WHERE fingerprint=?')
  const bindProvider = db.prepare('INSERT INTO hold_provider_request VALUES (?,?)')
  const validProviderProof=value=>value===undefined||typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
  const saveUnstarted = db.prepare('INSERT INTO hold_unstarted VALUES (?,?,?,?,?,?)')
  const readUnstarted = db.prepare('SELECT evidence FROM hold_unstarted WHERE fingerprint=?')
  const markUnstarted = db.prepare('UPDATE holds SET settled=2,card=?,quote=? WHERE fingerprint=? AND settled=0')
  const markRetry=db.prepare('UPDATE holds SET settled=3,card=?,quote=? WHERE fingerprint=? AND settled=0')
  const charge = db.prepare('INSERT INTO costs VALUES (?,?,?,?,?)')
  const costs = db.prepare('SELECT cost,unit FROM costs JOIN holds USING(fingerprint) WHERE pool=? AND window=? AND settled=0')
  let closed = false, writing = false

  function reserve(request,capacity,{scope=null,requestedUntil=request?.validUntil}={}) {
    if (closed || writing) return null
    writing = true
    try {
      const fingerprint = identity(request)
      if (!fingerprint) return null
      if ((scope!==null && !named(scope)) || !positive(requestedUntil) || requestedUntil<request.validUntil) return null
      const job = structuredClone(request)
      const original = identity({...job,validUntil:requestedUntil})
      db.exec('BEGIN IMMEDIATE')
      let row = find.get(fingerprint)
      const at = now()
      if (row) {
        const first = basis.get(fingerprint)
        if (!first || first.original!==original || first.scope!==digest(scope) || first.issued>at)
          throw Error('Changed request')
      }
      if (row?.settled || !available(job,capacity,at)) throw Error('Expired or retired')
      if (!row) {
        row = {fingerprint,salt:randomUUID()}
        const result = insert.run({...row,operation:digest(job.operationId),epoch:job.epoch,
          card:digest(job.cardId),version:job.version,run:digest(job.runId),quote:digest(job.poolId),
          domain:digest(job.domain),session:digest(job.sessionId),route:quoteBinding(job.selection)})
        if (!result.changes) throw Error('Stale generation')
        pin.run(fingerprint,original,digest(scope),at,job.validUntil)
        for (const w of job.selection.windows)
          charge.run(fingerprint,digest(job.selection.poolId),digest(w.windowId),digest(w.unit),String(w.cost))
      }
      // Replays are already included, so the new price is counted exactly once.
      for (const w of job.selection.windows) {
        const limit = capacity.find(item=>item.windowId===w.windowId)
        const held = total(job.selection.poolId,w.windowId,w.unit)
        const left = amount(limit.remaining)-amount(limit.reserved)-held
        if (left<0n || (Object.hasOwn(limit,'floor') && left<=amount(limit.floor)))
          throw Error('Insufficient capacity')
      }
      db.exec('COMMIT')
      return {...job,confirmed:true,reservationId:ticket(row)}
    } catch {
      try { db.exec('ROLLBACK') } catch {}
      return null
    } finally { writing = false }
  }
  function total(poolId,windowId,unit) {
    let held = 0n
    const expected = digest(unit)
    for (const line of costs.iterate(digest(poolId),digest(windowId))) {
      if (line.unit !== expected) throw Error('Conflicting unit')
      held += amount(line.cost)
    }
    return held
  }
  function reserved(poolId,windowId,unit) {
    if (closed || writing || ![poolId,windowId,unit].every(named)) return null
    try { return Number(String(total(poolId,windowId,unit))+'e-'+scale) }
    catch { return null }
  }
  function match(command, current) {
    if (closed || writing) return null
    const fingerprint = identity(command,true)
    if (!fingerprint) return null
    if (current) {
      const at = now()
      if (!time(at) || at>=command.validUntil) return null
    }
    const row = find.get(fingerprint)
    if (!row || row.settled || command.reservationId!==ticket(row)) return null
    return row
  }
  function isHeld(command,scope=null) {
    try {
      const row = match(command,true)
      if (!row || (scope!==null && !named(scope))) return false
      const first = basis.get(row.fingerprint)
      return first?.scope===digest(scope) && first.issued<=now()
    } catch { return false }
  }
  // An issuer may restart before it receives the first receipt. Recover the
  // original, shorter deadline. A new sample never extends this reservation.
  function recover(request,scope=null) {
    try {
      if (closed || writing) return null
      const original = identity(request)
      if (!original) return null
      const first = prior.get(original)
      if (!first || first.scope!==digest(scope)) return null
      const row = find.get(first.fingerprint)
      if (!row || row.settled) return null
      const command = {...structuredClone(request),validUntil:first.deadline,reservationId:ticket(row)}
      return isHeld(command,scope) ? command : null
    } catch { return null }
  }
  function settle(command,proof) {
    try {
      if (proof?.writerStopped!==true || proof.reconciled!==true) return false
      const row = match(command,false)
      if (!row) return false
      const first = basis.get(row.fingerprint)
      const at = now(), billed = proof.accountedAt
      if (!first || !time(at) || !positive(billed) || billed<=first.issued || billed>at) return false
      return release.run(row.fingerprint).changes===1
    } catch { return false }
  }
  // Confirm and preserve the same settlement atomically. A subsequent
  // consumer can finish its own commit after reopening both processes.
  // Older releases with no proof row cannot be claimed retrospectively.
  function settlementProof(proof) {
    if(!exact(proof,['writerStopped','reconciled','accountedAt','evidence'])||
       proof.writerStopped!==true||proof.reconciled!==true||!positive(proof.accountedAt)||
       typeof proof.evidence!=='string'||!/^[a-f0-9]{64}$/.test(proof.evidence))return null
    return digest([proof.accountedAt,proof.evidence])
  }
  function isSettled(command,proof) {
    try {
      if(closed||writing)return false
      const fingerprint=identity(command,true),proofHash=settlementProof(proof)
      if(!fingerprint||!proofHash)return false
      const row=find.get(fingerprint)
      return row?.settled===1&&command.reservationId===ticket(row)&&readSettlement.get(fingerprint)?.proof===proofHash
    }catch{return false}
  }
  function wasSettled(command,evidence) {
    try {
      if(closed||writing||typeof evidence!=='string'||!/^[a-f0-9]{64}$/.test(evidence))return false
      const fingerprint=identity(command,true)
      if(!fingerprint)return false
      const row=find.get(fingerprint)
      return row?.settled===1&&command.reservationId===ticket(row)&&readSettlement.get(fingerprint)?.evidence===evidence
    }catch{return false}
  }
  function wasSettledForRetry(command,evidence,{requestProof}={}) {
    try {
      if(closed||writing||!validProviderProof(requestProof)||typeof evidence!=='string'||!/^[a-f0-9]{64}$/.test(evidence)||!command?.runId?.startsWith('node:'))return false
      const fingerprint=identity(command,true),row=fingerprint&&find.get(fingerprint)
      return row?.settled===3&&command.reservationId===ticket(row)&&readSettlement.get(fingerprint)?.evidence===evidence&&
        readProvider.get(fingerprint)?.request_proof===requestProof
    }catch{return false}
  }
  // The owner must independently verify the terminal failure and accounting.
  // Only an owned node may vacate the per-card slot after an executed attempt.
  function settleForRetry(command,proof,{requestProof}={}) {
    if(typeof command?.runId!=='string'||!command.runId.startsWith('node:')||!validProviderProof(requestProof))return false
    return settleProof(command,proof,true,requestProof)
  }
  function settleWithProof(command,proof){return settleProof(command,proof,false)}
  function settleProof(command,proof,retry,requestProof) {
    if(closed||writing)return false
    try {
      const fingerprint=identity(command,true),proofHash=settlementProof(proof)
      if(!fingerprint||!proofHash)return false
      writing=true
      db.exec('BEGIN IMMEDIATE')
      const row=find.get(fingerprint),first=basis.get(fingerprint),at=now()
      if(!row||command.reservationId!==ticket(row)||!first||!time(at)||proof.accountedAt<=first.issued||proof.accountedAt>at)return false
      if(row.settled)return row.settled===(retry?3:1)&&readSettlement.get(fingerprint)?.proof===proofHash&&
        (!retry||readProvider.get(fingerprint)?.request_proof===requestProof)
      if(retry){
        if(requestProof!==undefined)bindProvider.run(requestProof,fingerprint)
        saveUnstarted.run(fingerprint,proof.evidence,digest(command.cardId),command.version,digest(command.poolId),quoteBinding(command.selection))
        if(markRetry.run(digest(['retry-card',fingerprint]),digest(['retry-quote',fingerprint]),fingerprint).changes!==1)return false
      }else if(release.run(fingerprint).changes!==1)return false
      saveSettlement.run(fingerprint,proofHash,proof.evidence)
      db.exec('COMMIT')
      return true
    }catch{return false}
    finally{try{if(db.isTransaction)db.exec('ROLLBACK')}finally{writing=false}}
  }
  // The caller must independently prove the work was never emitted. Time
  // alone only expires admission, it does not release an existing hold.
  function releaseUnstarted(command,evidence) {
    if(closed||writing||typeof evidence!=='string'||!/^[a-f0-9]{64}$/.test(evidence))return false
    try {
      const fingerprint=identity(command,true),at=now()
      if(!fingerprint||!time(at)||at<command.validUntil||!command.runId.startsWith('node:'))return false
      writing=true
      db.exec('BEGIN IMMEDIATE')
      const row=find.get(fingerprint),first=basis.get(fingerprint)
      if(!row||!first||first.issued>at||command.reservationId!==ticket(row))return false
      if(row.settled)return row.settled===2&&readUnstarted.get(fingerprint)?.evidence===evidence
      saveUnstarted.run(fingerprint,evidence,digest(command.cardId),command.version,digest(command.poolId),quoteBinding(command.selection))
      // Retain the operation, run and fingerprint as replay fences. Move the
      // unique card/version and quote keys only after saving their history.
      if(markUnstarted.run(digest(['unstarted-card',fingerprint]),digest(['unstarted-quote',fingerprint]),fingerprint).changes!==1)return false
      db.exec('COMMIT')
      return true
    }catch{return false}
    finally{try{if(db.isTransaction)db.exec('ROLLBACK')}finally{writing=false}}
  }
  function close() {
    if (!closed) db.close()
    closed = true
  }
  return Object.freeze({reserve,recover,isHeld,reserved,settle,isSettled,wasSettled,settleWithProof,wasSettledForRetry,settleForRetry,releaseUnstarted,close,
    providerRequestReplayFence:1})
}
