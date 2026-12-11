import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadOrCreateIdentity, mineJoinCert } from '../relay/src/identity.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = join(HERE, 'target', 'release', 'keyslots-relay')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dir = () => mkdtempSync(join(tmpdir(), 'ks-rs-stand-'))
const BROOM = '/keyslots-0123456789abcdef0123456789abcdef'

let failures = 0
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failures++ }

function startRust(port, extra = {}, dataDir = null) {
  const dd = dataDir || dir()
  const env = {
    ...process.env,
    KEYSLOTS_RELAY_PORT: String(port),
    KEYSLOTS_RELAY_DATA: dd,
    KEYSLOTS_RELAY_POW_BITS: '8',
    KEYSLOTS_RELAY_JOIN_BITS: '10',
    KEYSLOTS_RELAY_POW_RAISE_CAP: '4',
    KEYSLOTS_RELAY_JOIN_TIMEOUT_MS: '15000',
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
    setTimeout(() => { clearInterval(t); res(false) }, 8000)
  })
  return { p, dataDir: dd, log: () => log, up }
}

function controlJoin(port, { baseCert, onJoinErr, keepOpen = false, timeout = 9000 } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/__mesh`)
    const out = { accepted: false, closeCode: null, closeReason: '', joinErrPow: null, ws: null }
    let done = false
    const finish = () => {
      if (done) return; done = true; clearTimeout(t)
      if (!keepOpen) { try { ws.close() } catch { } }
      resolve(out)
    }
    const t = setTimeout(finish, timeout)
    ws.addEventListener('message', async (ev) => {
      let m; try { m = JSON.parse(String(ev.data)) } catch { return }
      if (m.t === 'hi') {
        if (baseCert) ws.send(JSON.stringify({ t: 'join', cert: baseCert.cert, digest: baseCert.digest, sig: baseCert.sig, pqSig: baseCert.pqSig }))
      } else if (m.t === 'join-err') {
        out.joinErrPow = m.pow
        if (onJoinErr) {
          const payload = await onJoinErr(m.pow)
          if (payload) ws.send(JSON.stringify({ t: 'join', ...payload }))
        }
      } else if (m.t === 'rooms') {
        out.accepted = true; out.ws = ws; finish()
      }
    })
    ws.addEventListener('close', (ev) => { out.closeCode = ev.code; out.closeReason = String(ev.reason || ''); finish() })
    ws.addEventListener('error', () => {})
  })
}

async function spamOnce(port, room) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${room}`)
  await new Promise((res) => { ws.addEventListener('open', () => res()); ws.addEventListener('error', () => res()) })
  ws.send('this is not json')
  await sleep(40)
  try { ws.close() } catch { }
  await sleep(20)
}

const A = startRust(4851, { KEYSLOTS_RELAY_WINDOW_MS: '2000' })
if (!(await A.up)) { console.log('FAIL  rust relay did not start:', A.log().slice(-300)); process.exit(1) }
const AID = readFileSync(join(A.dataDir, 'identity.pub'), 'utf8').trim().split('\n')[0]
const B = loadOrCreateIdentity(dir())

let Bws = null
{
  const base = await mineJoinCert({ id: B, aid: AID, joinBits: 10, leaseMs: 3600000 })
  const r = await controlJoin(4851, { baseCert: base, keepOpen: true })
  check('clean B joins A at the base floor (no join-err)', r.accepted && r.joinErrPow === null)
  Bws = r.ws
  await sleep(150)
}

{
  for (let i = 0; i < 6; i++) await spamOnce(4851, BROOM)
  await sleep(100)
  const probe = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:4851${BROOM}`)
    const t = setTimeout(() => resolve(false), 2000)
    ws.addEventListener('open', () => { clearTimeout(t); resolve(true); try { ws.close() } catch { } })
    ws.addEventListener('error', () => { clearTimeout(t); resolve(false) })
  })
  check('spamming B: its IP is not banned (identity, not IP)', probe === true)
}

{
  try { Bws.close() } catch { }
  await sleep(150)
  Bws = null
  const base = await mineJoinCert({ id: B, aid: AID, joinBits: 10, leaseMs: 3600000 })
  const r = await controlJoin(4851, {
    baseCert: base,
    onJoinErr: async (pow) => {
      const c2 = await mineJoinCert({ id: B, aid: AID, joinBits: pow, leaseMs: 3600000 })
      return { cert: c2.cert, digest: c2.digest, sig: c2.sig, pqSig: c2.pqSig }
    },
  })
  check('rejoin: base cert refused, raised floor demanded (10 + 4 = 14)', r.joinErrPow === 14)
  check('rejoin: re-mint at the raised floor is accepted', r.accepted)
}

{
  await sleep(2600)
  const base = await mineJoinCert({ id: B, aid: AID, joinBits: 10, leaseMs: 3600000 })
  const r = await controlJoin(4851, { baseCert: base })
  check('decay: after the window, a base cert suffices (no join-err)', r.accepted && r.joinErrPow === null)
}

{
  const C = startRust(4852)
  await C.up
  const CID = readFileSync(join(C.dataDir, 'identity.pub'), 'utf8').trim().split('\n')[0]
  const base = await mineJoinCert({ id: B, aid: CID, joinBits: 10, leaseMs: 3600000 })
  const r = await controlJoin(4852, { baseCert: base })
  check('no global ban: B joins C at the base floor (no floor demand)', r.accepted && r.joinErrPow === null)
  C.p.kill('SIGTERM'); await sleep(150)
  try { rmSync(C.dataDir, { recursive: true, force: true }) } catch { }
}

A.p.kill('SIGTERM')
await sleep(200)
try { rmSync(A.dataDir, { recursive: true, force: true }) } catch { }
if (failures) { console.log(`\n${failures} STANDING-CHECK(S) FAILED`); process.exit(1) }
console.log('\nALL PASS (rust per-identity standing)')
process.exit(0)
