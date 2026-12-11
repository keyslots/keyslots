import { startRelay } from '../src/relay.mjs'
import { loadOrCreateIdentity, mineJoinCert } from '../src/identity.mjs'
import WebSocket from 'ws'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failures++ }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dir = () => mkdtempSync(join(tmpdir(), 'ks-stand-'))

function controlJoin(port, { baseCert, onJoinErr, timeout = 9000 } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/__mesh`)
    const out = { accepted: false, closeCode: null, closeReason: '', joinErrPow: null, ws }
    let done = false
    const finish = () => { if (done) return; done = true; clearTimeout(t); resolve(out) }
    const t = setTimeout(finish, timeout)
    ws.on('message', async (data) => {
      let m; try { m = JSON.parse(data.toString()) } catch { return }
      if (m.t === 'hi') {
        if (baseCert) ws.send(JSON.stringify({ t: 'join', cert: baseCert.cert, digest: baseCert.digest, sig: baseCert.sig, pqSig: baseCert.pqSig }))
      } else if (m.t === 'join-err') {
        out.joinErrPow = m.pow
        if (onJoinErr) {
          const payload = await onJoinErr(m.pow)
          if (payload && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'join', ...payload }))
        }
      } else if (m.t === 'rooms') {
        out.accepted = true; finish()
      }
    })
    ws.on('close', (code, reason) => { out.closeCode = code; out.closeReason = String(reason); finish() })
    ws.on('error', () => {})
  })
}

{
  const A = await startRelay({ port: 4831, dataDir: dir(), powBits: 8, joinBits: 10, powRaiseCap: 4, maxViolations: 20, windowMs: 600000, banMs: 86400000 })
  const J = loadOrCreateIdentity(dir())
  check('clean peer: join floor is base (10)', A.star.joinFloorFor(J.fp) === 10)
  check('clean peer: content floor is base (8)', A.star.floorFor(null, J.fp) === 8)
  check('clean peer: standing is zero', A.star.standingFor(J.fp) === 0)
  A.star.identityStanding.set(J.fp, { n: 2, until: Date.now() + 600000 })
  check('escalated (2): join floor is base+2 (12)', A.star.joinFloorFor(J.fp) === 12)
  check('escalated (2): content floor is base+2 (10)', A.star.floorFor(null, J.fp) === 10)
  A.star.identityStanding.set(J.fp, { n: 100, until: Date.now() + 600000 })
  check('capped: join floor stops at base+cap (14)', A.star.joinFloorFor(J.fp) === 14)
  check('capped: content floor stops at base+cap (12)', A.star.floorFor(null, J.fp) === 12)
  check('capped: standing reports the cap (4)', A.star.standingFor(J.fp) === 4)
  A.star.identityStanding.set(J.fp, { n: 4, until: Date.now() - 1 })
  check('decayed: expired standing is zero', A.star.standingFor(J.fp) === 0)
  check('decayed: join floor back to base (10)', A.star.joinFloorFor(J.fp) === 10)
  check('decayed: content floor back to base (8)', A.star.floorFor(null, J.fp) === 8)
  A.star.close()
}

const A = await startRelay({ port: 4833, dataDir: dir(), powBits: 8, joinBits: 10, powRaiseCap: 4, windowMs: 2000, maxViolations: 20, banMs: 86400000 })
const AID = A.star.id.fp
const B = loadOrCreateIdentity(dir())
const BROOM = '/keyslots-0123456789abcdef0123456789abcdef'
A.star.roomFor(BROOM)

let Bws = null
{
  const base = await mineJoinCert({ id: B, aid: AID, joinBits: 10, leaseMs: 3600000 })
  const r = await controlJoin(4833, { baseCert: base })
  check('B joins A cleanly (base floor)', r.accepted)
  check('clean B: zero standing at A', A.star.standingFor(B.fp) === 0)
  Bws = r.ws
  await sleep(150)
}

{
  for (let i = 0; i < 6; i++) {
    const ws = new WebSocket(`ws://127.0.0.1:4833${BROOM}`)
    await new Promise((res) => { ws.on('open', res); ws.on('error', () => res()) })
    ws.send('this is not json')
    await sleep(60)
    try { ws.close() } catch { }
  }
  check('spamming B: standing escalated to the cap (4)', A.star.standingFor(B.fp) === 4)
  check('spamming B: join floor raised (10 + 4 = 14)', A.star.joinFloorFor(B.fp) === 14)
  check('spamming B: content floor raised (8 + 4 = 12)', A.star.floorFor(null, B.fp) === 12)
  check('spamming B: its IP is not banned (identity, not IP)', A.star.isBanned('127.0.0.1') === false)
}

{
  try { Bws.close() } catch { }
  await sleep(150)
  const base = await mineJoinCert({ id: B, aid: AID, joinBits: 10, leaseMs: 3600000 })
  const r = await controlJoin(4833, {
    baseCert: base,
    onJoinErr: async (pow) => {
      const c2 = await mineJoinCert({ id: B, aid: AID, joinBits: pow, leaseMs: 3600000 })
      return { cert: c2.cert, digest: c2.digest, sig: c2.sig, pqSig: c2.pqSig }
    },
  })
  check('rejoin: base-floor cert refused, raised floor demanded (14)', r.joinErrPow === 14)
  check('rejoin: re-mint at the raised floor is accepted', r.accepted)
  try { r.ws.close() } catch { }
  await sleep(50)
}

{
  await sleep(2300)
  check('decay: standing back to zero after the window', A.star.standingFor(B.fp) === 0)
  check('decay: join floor back to base (10)', A.star.joinFloorFor(B.fp) === 10)
  check('decay: content floor back to base (8)', A.star.floorFor(null, B.fp) === 8)
}

{
  const C = await startRelay({ port: 4834, dataDir: dir(), powBits: 8, joinBits: 10, maxViolations: 20, windowMs: 600000, banMs: 86400000 })
  check('no global ban: C has no standing for B', C.star.standingFor(B.fp) === 0)
  check('no global ban: C\'s join floor for B is base (10)', C.star.joinFloorFor(B.fp) === 10)
  const base = await mineJoinCert({ id: B, aid: C.star.id.fp, joinBits: 10, leaseMs: 3600000 })
  const r = await controlJoin(4834, { baseCert: base })
  check('no global ban: B joins C at the base floor (no floor demand)', r.accepted && r.joinErrPow === null)
  try { r.ws.close() } catch { }
  C.star.close()
}

A.star.close()
await sleep(100)
if (failures) { console.log(`${failures} FAILURES`); process.exit(1) }
console.log('ALL PASS')
process.exit(0)
