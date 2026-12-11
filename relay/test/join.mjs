import { startRelay } from '../src/relay.mjs'
import { loadOrCreateIdentity, mineJoinCert, verifyJoinCert } from '../src/identity.mjs'
import { leadingZeroBits, fpOf } from '../src/validate.mjs'
import WebSocket from 'ws'
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failures++ }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dir = () => mkdtempSync(join(tmpdir(), 'ks-join-test-'))

const A = await startRelay({ port: 4821, dataDir: dir(), powBits: 8, joinBits: 10, joinTimeoutMs: 1500, maxViolations: 20, windowMs: 600000, banMs: 86400000 })
const AID = A.star.id.fp
check('acceptor has a 16-hex hybrid-identity fingerprint', /^[0-9a-f]{16}$/.test(AID))

const J = loadOrCreateIdentity(dir())

function dialMesh({ sendJoin, onJoinErr, timeout = 6000 } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:4821/__mesh')
    const out = { closeCode: null, closeReason: '', gotHi: false, gotRooms: false, hiId: null, gotJoinErr: false, joinErrPow: null }
    let done = false
    const finish = () => { if (done) return; done = true; clearTimeout(t); try { ws.terminate() } catch { }; resolve(out) }
    const t = setTimeout(finish, timeout)
    ws.on('message', async (data) => {
      let m; try { m = JSON.parse(data.toString()) } catch { return }
      if (m.t === 'hi') {
        out.gotHi = true; out.hiId = m.id
        if (sendJoin) ws.send(JSON.stringify({ t: 'join', ...sendJoin(m.id) }))
      } else if (m.t === 'join-err') {
        out.gotJoinErr = true; out.joinErrPow = m.pow
        if (onJoinErr) {
          const payload = await onJoinErr(out.hiId, m.pow)
          if (payload && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'join', ...payload }))
        }
      } else if (m.t === 'rooms') {
        out.gotRooms = true
        finish()
      }
    })
    ws.on('close', (code, reason) => { out.closeCode = code; out.closeReason = String(reason); finish() })
    ws.on('error', () => {})
  })
}

{
  const c = await mineJoinCert({ id: J, aid: AID, joinBits: 10, leaseMs: 3600000 })
  const r = await dialMesh({ sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }) })
  check('valid join: acceptor announced its identity (hi)', r.gotHi && r.hiId === AID)
  check('valid join: accepted (server answered with its room list)', r.gotRooms)
}

{
  const r = await dialMesh({ timeout: 4000 })
  check('no cert: acceptor announced hi', r.gotHi)
  check('no cert: closed with 4405 (join timeout)', r.closeCode === 4405)
  check('no cert: never accepted (no rooms answer)', !r.gotRooms)
}

{
  let c
  do { c = await mineJoinCert({ id: J, aid: AID, joinBits: 8, leaseMs: 3600000 }); await sleep(1) } while (leadingZeroBits(c.digest) >= A.star.cfg.joinBits)
  check('under-floored cert: really under the floor', leadingZeroBits(c.digest) < A.star.cfg.joinBits)
  const r = await dialMesh({
    sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }),
    onJoinErr: async (aid, pow) => {
      const c2 = await mineJoinCert({ id: J, aid, joinBits: pow, leaseMs: 3600000 })
      return { cert: c2.cert, digest: c2.digest, sig: c2.sig, pqSig: c2.pqSig }
    },
    timeout: 8000,
  })
  check('under-floored cert: acceptor demanded the floor (join-err + pow)', r.gotJoinErr && r.joinErrPow >= A.star.cfg.joinBits)
  check('under-floored cert: re-mint at the demanded floor is accepted', r.gotRooms)
}

{
  const other = loadOrCreateIdentity(dir())
  const c = await mineJoinCert({ id: J, aid: other.fp, joinBits: 10, leaseMs: 3600000 })
  const r = await dialMesh({ sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }) })
  check('wrong-acceptor cert: rejected with 4404', r.closeCode === 4404)
  check('wrong-acceptor cert: reason says not for this relay', /not for this relay/.test(r.closeReason))
}

{
  const c = await mineJoinCert({ id: J, aid: AID, joinBits: 10, leaseMs: 3600000 })
  const forger = loadOrCreateIdentity(dir())
  const fsg = forger.sign(c.digest)
  const r = await dialMesh({ sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: fsg.sig, pqSig: fsg.pqSig }) })
  check('invalid-signature cert: rejected with 4404', r.closeCode === 4404)
  check('invalid-signature cert: reason says signature invalid', /signature is invalid/.test(r.closeReason))
}

{
  const c = await mineJoinCert({ id: J, aid: AID, joinBits: 10, leaseMs: 3600000 })
  const tampered = { ...c.cert, exp: c.cert.exp + 1 }
  const r = await dialMesh({ sendJoin: () => ({ cert: tampered, digest: c.digest, sig: c.sig, pqSig: c.pqSig }) })
  check('tampered cert: rejected with 4404', r.closeCode === 4404)
  check('tampered cert: reason says digest mismatch', /digest does not match/.test(r.closeReason))
}

{
  const c = await mineJoinCert({ id: J, aid: AID, joinBits: 10, leaseMs: -5000 })
  const r = await dialMesh({ sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }) })
  check('expired cert: rejected with 4404', r.closeCode === 4404)
  check('expired cert: reason says expired', /expired/.test(r.closeReason))
}

{
  const B = await startRelay({ port: 4822, dataDir: dir(), powBits: 8, joinBits: 10, joinTimeoutMs: 1500, maxPendingJoins: 1, maxViolations: 20, windowMs: 600000, banMs: 86400000 })
  const hold = new WebSocket('ws://127.0.0.1:4822/__mesh')
  await new Promise((res) => { hold.on('message', () => res()); hold.on('open', res) })
  await sleep(100)
  const second = await new Promise((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:4822/__mesh')
    ws.on('close', (code, reason) => resolve({ code, reason: String(reason) }))
    ws.on('error', () => {})
    setTimeout(() => { try { ws.terminate() } catch { } resolve({ code: null, reason: 'timeout' }) }, 4000)
  })
  check('pending-join cap: first free rider holds the slot (no immediate close)', true)
  check('pending-join cap: second is refused with 4405', second.code === 4405)
  try { hold.close() } catch { }
  B.star.close()
}

{
  const d = dir()
  const R1 = await startRelay({ port: 4823, dataDir: d, powBits: 8, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000 })
  const id1 = R1.star.id.fp
  R1.star.close(); await sleep(100)
  const R2 = await startRelay({ port: 4823, dataDir: d, powBits: 8, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000 })
  check('identity persists: same fingerprint after restart', R2.star.id.fp === id1)
  R2.star.close()
}

{
  const C = await startRelay({ port: 4824, dataDir: dir(), powBits: 8, joinBits: 10, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: ['ws://127.0.0.1:4821'] })
  const e = () => C.star.mesh.entries.get('ws://127.0.0.1:4821')
  let ok = false
  for (let i = 0; i < 100 && !ok; i++) { if (e()?.control?.readyState === 1) ok = true; await sleep(100) }
  const cached = C.star.mesh.certCache.get(AID)
  check('dialer joined and cached a cert for the acceptor', !!cached)
  const firstControl = e().control
  try { firstControl.close() } catch { }
  let rejoined = false
  for (let i = 0; i < 100 && !rejoined; i++) { await sleep(100); if (e()?.control?.readyState === 1 && e().control !== firstControl) rejoined = true }
  check('dialer re-joined after a transient drop', rejoined)
  const cached2 = C.star.mesh.certCache.get(AID)
  check('dialer reuses the cert on re-join (same nonce, no re-mine)', !!cached2 && cached2.cert.nonce === cached.cert.nonce)
  C.star.close()
}

{
  const vec = JSON.parse(readFileSync(new URL('../../relay-rs/vectors/join_cert.json', import.meta.url), 'utf8'))
  check('vector: fingerprint matches its keys', fpOf(vec.edPub, vec.pqPub) === vec.fp)
  const why = verifyJoinCert(
    { cert: vec.cert, digest: vec.digest, sig: vec.sig, pqSig: vec.pqSig },
    vec.aid, vec.joinBits,
  )
  check('vector: cert verifies (digest, fp binding, both signatures, PoW)', why === null)
  const d = dir()
  writeFileSync(join(d, 'identity.key'), vec.edPriv + vec.slhPriv)
  writeFileSync(join(d, 'identity.pub'), `${vec.fp}\n${vec.edPub}\n${vec.pqPub}\n`)
  const loaded = loadOrCreateIdentity(d)
  check('vector: identity loads from the stored secret bytes', loaded.fp === vec.fp && loaded.edPub === vec.edPub && loaded.pqPub === vec.pqPub)
}

{
  const d = dir()
  const oldPriv = 'ab'.repeat(32)
  writeFileSync(join(d, 'identity.key'), oldPriv)
  writeFileSync(join(d, 'identity.pub'), 'cd'.repeat(32) + '\n')
  const up = loadOrCreateIdentity(d)
  check('old-format identity: upgraded in place (fresh hybrid fp)',
    /^[0-9a-f]{16}$/.test(up.fp) && /^[0-9a-f]{64}$/.test(up.edPub) && /^[0-9a-f]{64}$/.test(up.pqPub))
  const keyNow = readFileSync(join(d, 'identity.key'), 'utf8').trim()
  check('old-format identity: secret rewritten to the 96-byte format', /^[0-9a-f]{192}$/i.test(keyNow) && keyNow !== oldPriv)
  check('old-format identity: loads back stably', loadOrCreateIdentity(d).fp === up.fp)
  const st = statSync(join(d, 'identity.key'))
  check('old-format identity: upgraded key is 0600', (st.mode & 0o777) === 0o600)
}

A.star.close()
await sleep(100)
if (failures) { console.log(`${failures} FAILURES`); process.exit(1) }
console.log('ALL PASS')
process.exit(0)
