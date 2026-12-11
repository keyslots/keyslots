import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadOrCreateIdentity, mineJoinCert } from '../relay/src/identity.mjs'
import { leadingZeroBits } from '../relay/src/validate.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = join(HERE, 'target', 'release', 'keyslots-relay')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dir = () => mkdtempSync(join(tmpdir(), 'ks-rc-join-'))

let failures = 0
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failures++ }

function startRust(port, extra = {}, dataDir = null) {
  const dd = dataDir || dir()
  const env = {
    ...process.env,
    KEYSLOTS_RELAY_PORT: String(port),
    KEYSLOTS_RELAY_DATA: dd,
    KEYSLOTS_RELAY_POW_BITS: '8',
    KEYSLOTS_RELAY_JOIN_BITS: '8',
    KEYSLOTS_RELAY_JOIN_TIMEOUT_MS: '1500',
    KEYSLOTS_RELAY_MAX_VIOLATIONS: '20',
    KEYSLOTS_RELAY_WINDOW_MS: '600000',
    KEYSLOTS_RELAY_BAN_MS: '86400000',
    ...extra,
  }
  const p = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  p.stdout.on('data', (d) => (log += d))
  p.stderr.on('data', (d) => (log += d))
  const up = new Promise((res) => {
    const t = setInterval(() => { if (/listening/.test(log)) { clearInterval(t); res(true) } }, 50)
    setTimeout(() => { clearInterval(t); res(false) }, 6000)
  })
  return { p, dataDir: dd, log: () => log, up }
}

function dialMesh(port, { sendJoin, onJoinErr, timeout = 6000 } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/__mesh`)
    const out = { closeCode: null, closeReason: '', gotHi: false, gotRooms: false, hiId: null, joinErrPows: [] }
    let done = false
    const finish = () => { if (done) return; done = true; try { ws.close() } catch { }; resolve(out) }
    const t = setTimeout(finish, timeout)
    ws.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(String(ev.data)) } catch { return }
      if (m.t === 'hi') {
        out.gotHi = true; out.hiId = m.id
        if (sendJoin) ws.send(JSON.stringify({ t: 'join', ...sendJoin(m.id) }))
      } else if (m.t === 'join-err') {
        out.joinErrPows.push(m.pow)
        if (onJoinErr) { const extra = onJoinErr(m); if (extra) ws.send(JSON.stringify({ t: 'join', ...extra })) }
      } else if (m.t === 'rooms') {
        out.gotRooms = true; clearTimeout(t); finish()
      }
    })
    ws.addEventListener('close', (ev) => { out.closeCode = ev.code; out.closeReason = String(ev.reason || ''); clearTimeout(t); finish() })
    ws.addEventListener('error', () => {})
  })
}

const A = startRust(4841)
if (!(await A.up)) { console.log('FAIL  rust relay did not start:', A.log().slice(-300)); process.exit(1) }
const AID = readFileSync(join(A.dataDir, 'identity.pub'), 'utf8').trim().split('\n')[0]
check('acceptor (rust) has a 16-hex hybrid-identity fingerprint', /^[0-9a-f]{16}$/.test(AID))
const J = loadOrCreateIdentity(dir())

{
  const c = await mineJoinCert({ id: J, aid: AID, joinBits: 8, leaseMs: 3600000 })
  const r = await dialMesh(4841, { sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }) })
  check('rust: valid join accepted (hi + rooms answer)', r.gotHi && r.hiId === AID && r.gotRooms)
}
{
  const r = await dialMesh(4841, { timeout: 4000 })
  check('rust: no cert -> close 4405 (join timeout)', r.gotHi && r.closeCode === 4405 && !r.gotRooms)
}
{
  let c; do { c = await mineJoinCert({ id: J, aid: AID, joinBits: 6, leaseMs: 3600000 }); await sleep(1) } while (leadingZeroBits(c.digest) >= 8)
  const r = await dialMesh(4841, { sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }) })
  check('rust: under-floor (proven) -> join-err, not a flat 4404', r.joinErrPows.length === 1 && r.joinErrPows[0] === 8)
  check('rust: join-err names the proof-of-work floor', r.joinErrPows.length === 1)
  const r2 = await dialMesh(4841, {
    sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }),
    onJoinErr: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }),
  })
  check('rust: second under-floor cert -> close 4404 (two strikes)', r2.joinErrPows.length === 1 && r2.closeCode === 4404 && /proof-of-work/.test(r2.closeReason))
  const forger = loadOrCreateIdentity(dir())
  const f3 = forger.sign(c.digest)
  const r3 = await dialMesh(4841, { sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: f3.sig, pqSig: f3.pqSig }) })
  check('rust: forged under-floor -> 4404 with no re-mint (framing closed)', r3.joinErrPows.length === 0 && r3.closeCode === 4404)
}
{
  const other = loadOrCreateIdentity(dir())
  const c = await mineJoinCert({ id: J, aid: other.fp, joinBits: 8, leaseMs: 3600000 })
  const r = await dialMesh(4841, { sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }) })
  check('rust: wrong-acceptor cert -> close 4404 (not for this relay)', r.closeCode === 4404 && /not for this relay/.test(r.closeReason))
}
{
  const c = await mineJoinCert({ id: J, aid: AID, joinBits: 8, leaseMs: 3600000 })
  const forger = loadOrCreateIdentity(dir())
  const f5 = forger.sign(c.digest)
  const r = await dialMesh(4841, { sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: f5.sig, pqSig: f5.pqSig }) })
  check('rust: invalid-signature cert -> close 4404', r.closeCode === 4404 && /signature is invalid/.test(r.closeReason))
}
{
  const c = await mineJoinCert({ id: J, aid: AID, joinBits: 8, leaseMs: 3600000 })
  const r = await dialMesh(4841, { sendJoin: () => ({ cert: { ...c.cert, exp: c.cert.exp + 1 }, digest: c.digest, sig: c.sig, pqSig: c.pqSig }) })
  check('rust: tampered cert -> close 4404 (digest mismatch)', r.closeCode === 4404 && /digest does not match/.test(r.closeReason))
}
{
  const c = await mineJoinCert({ id: J, aid: AID, joinBits: 8, leaseMs: -5000 })
  const r = await dialMesh(4841, { sendJoin: () => ({ cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }) })
  check('rust: expired cert -> close 4404', r.closeCode === 4404 && /expired/.test(r.closeReason))
}
{
  const B = startRust(4842, { KEYSLOTS_RELAY_JOIN_MAX_PENDING: '1' })
  if (await B.up) {
    const hold = new WebSocket('ws://127.0.0.1:4842/__mesh')
    await new Promise((res) => { hold.addEventListener('message', () => res()); hold.addEventListener('open', () => res()) })
    await sleep(150)
    const second = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:4842/__mesh')
      ws.addEventListener('close', (ev) => resolve({ code: ev.code, reason: String(ev.reason || '') }))
      ws.addEventListener('error', () => {})
      setTimeout(() => resolve({ code: null, reason: 'timeout' }), 4000)
    })
    check('rust: pending-join cap -> second refused with 4405', second.code === 4405)
    try { hold.close() } catch { }
  } else { check('rust: pending-cap relay started', false) }
  B.p.kill('SIGTERM')
}
{
  const d = dir()
  const R1 = startRust(4843, {}, d)
  await R1.up
  const id1 = readFileSync(join(d, 'identity.pub'), 'utf8').trim()
  R1.p.kill('SIGTERM'); await sleep(200)
  const R2 = startRust(4843, {}, d)
  await R2.up
  const id2 = readFileSync(join(d, 'identity.pub'), 'utf8').trim()
  check('rust: identity persists (same identity.pub after restart)', id1 === id2 && /^[0-9a-f]{16}$/.test(id1.split('\n')[0]))
  R2.p.kill('SIGTERM')
}

A.p.kill('SIGTERM')
await sleep(200)
for (const dd of [A.dataDir]) rmSync(dd, { recursive: true, force: true })
if (failures) { console.log(`\n${failures} JOIN-CHECK(S) FAILED`); process.exit(1) }
console.log('\nALL PASS (rust join handshake)')
process.exit(0)
