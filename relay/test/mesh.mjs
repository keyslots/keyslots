import { startRelay, parseCidr } from '../src/relay.mjs'
import { publishRecord, fetchLink, Room, roomName, deleteLink } from '../../app/src/net.js'
import { deriveIdentity, randomPhrase } from '../../app/src/identity.js'
import * as M from '../../app/src/model.js'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const POW = 8

const dir = () => mkdtempSync(join(tmpdir(), 'ks-mesh-'))
const PORTS = { a: 4701, b: 4702, c: 4703, b2: 4704, d: 4705, e: 4706, f: 4707, h: 4708, p: 4709, q: 4710, s: 4711, t: 4712 }
const WS = (p) => `ws://127.0.0.1:${p}`
const LOOPBACK = [parseCidr('127.0.0.0/8')]

const logLines = (d) =>
  readdirSync(d).filter((f) => f.endsWith('.ylog'))
    .map((f) => readFileSync(join(d, f), 'utf8').split('\n').filter(Boolean).length)
    .reduce((a, b) => a + b, 0)

async function until(fn, ms = 15000) {
  const t0 = Date.now()
  for (;;) {
    let v
    try { v = await fn() } catch { v = null }
    if (v) return v
    if (Date.now() - t0 > ms) return null
    await sleep(200)
  }
}

let D = null, E = null, F = null, H = null
const seedA = await deriveIdentity(randomPhrase())
const rec1 = { type: 'group', title: 'Mesh One', videoId: 'm001', segments: [{ start: 0, end: 30, name: 'a' }], author: seedA.fingerprint, createdTs: 100, updatedTs: 100 }
const rec2 = { type: 'group', title: 'Mesh Two', videoId: 'm002', segments: [{ start: 0, end: 10, name: 'b' }], author: seedA.fingerprint, createdTs: 200, updatedTs: 200 }
const rec3 = { type: 'story', title: 'Mesh Story', items: [{ videoId: 'm001', start: 0, end: 5, label: 'x' }], author: seedA.fingerprint, createdTs: 300, updatedTs: 300 }
for (const r of [rec1, rec2, rec3]) { M.mineRecord(r, POW); seedA.signRecord(r) }

const A = await startRelay({ port: PORTS.a, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000 })
const B = await startRelay({ port: PORTS.b, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.a)] })

try {
  const ctl = await until(() => {
    const e = B.star.mesh.entries.values().next().value
    return e && e.control && e.control.readyState === e.control.OPEN
  })
  check('B has an open control connection to A', !!ctl)

  await publishRecord(WS(PORTS.a), rec1, rec1)
  const vB = await until(async () => {
    const v = await fetchLink(WS(PORTS.b), rec1.hash)
    return v && v.state === 'verified' ? v : null
  })
  check('a link published on A is verified on B', !!vB && vB.record.title === 'Mesh One')

  await publishRecord(WS(PORTS.b), rec2, rec2)
  const vA = await until(async () => {
    const v = await fetchLink(WS(PORTS.a), rec2.hash)
    return v && v.state === 'verified' ? v : null
  })
  check('a link published on B is verified on A', !!vA && vA.record.title === 'Mesh Two')

  const cA = new Room(WS(PORTS.a), roomName(rec1.hash))
  await cA.connect(); await cA.waitForState()
  const rev = JSON.parse(JSON.stringify(rec1))
  rev.segments.push({ start: 30, end: 60, name: 'c' })
  rev.updatedTs = 900
  M.mineRevision(rev, POW)
  seedA.signRecord(rev)
  await cA.put(rec1, rev)
  cA.close()
  const revB = await until(async () => {
    const v = await fetchLink(WS(PORTS.b), rec1.hash)
    return v && v.state === 'verified' && v.record.updatedTs === 900 ? v : null
  })
  check('a revision on A is served on B (newest revision wins)', !!revB &&
    revB.record.updatedTs === 900 && revB.record.segments.length === 2)

  const delRes = await deleteLink(WS(PORTS.a), rec2.hash, seedA)
  const delB = await until(async () => {
    const v = await fetchLink(WS(PORTS.b), rec2.hash)
    return v && v.state === 'deleted' ? v : null
  })
  check('a deletion on A is final on B', delRes === 'deleted' && !!delB && !delB.record)

  await sleep(1000)
  const n1 = logLines(A.star.dataDir) + logLines(B.star.dataDir)
  await sleep(2500)
  const n2 = logLines(A.star.dataDir) + logLines(B.star.dataDir)
  check(`logs are stable while the mesh idles (${n1} -> ${n2} lines)`, n2 === n1 && n1 > 0)

  const B2DATA = dir()
  const B2 = await startRelay({ port: PORTS.b2, dataDir: B2DATA, powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.a)] })
  const fresh1 = await until(async () => {
    const v = await fetchLink(WS(PORTS.b2), rec1.hash)
    return v && v.state === 'verified' && v.record.updatedTs === 900 ? v : null
  })
  check('a fresh relay restores the full history (incl. the revision)', !!fresh1 && fresh1.record.segments.length === 2)
  const freshDel = await until(async () => {
    const v = await fetchLink(WS(PORTS.b2), rec2.hash)
    return v && v.state === 'deleted' ? v : null
  })
  check('a fresh relay restores the tombstone (deleted stays deleted)', !!freshDel)
  B2.wss.close()

  const C = await startRelay({ port: PORTS.c, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.b)] })
  await until(() => {
    const e = C.star.mesh.entries.values().next().value
    return e && e.control && e.control.readyState === e.control.OPEN
  })
  await publishRecord(WS(PORTS.c), rec3, rec3)
  const hopA = await until(async () => {
    const v = await fetchLink(WS(PORTS.a), rec3.hash)
    return v && v.state === 'verified' ? v : null
  })
  check('C reaches A through B (multi-hop mesh)', !!hopA && hopA.record.title === 'Mesh Story')
  C.wss.close()

  D = await startRelay({ port: PORTS.d, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.b)], discover: true, maxPeers: 8, trustedCidrs: LOOPBACK, meshBase: WS(PORTS.d) })
  E = await startRelay({ port: PORTS.e, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.b)], discover: true, maxPeers: 8, trustedCidrs: LOOPBACK, meshBase: WS(PORTS.e) })
  const disc = await until(() => D.star.mesh.entries.get(WS(PORTS.e)) && E.star.mesh.entries.get(WS(PORTS.d)), 20000)
  check('discovery: D and E (each listing only B) find each other through B\'s gossip', !!disc)
  const discA = await until(() => D.star.mesh.entries.get(WS(PORTS.a)) && E.star.mesh.entries.get(WS(PORTS.a)), 20000)
  check('discovery: D and E both dial A, a relay they never configured (gossiped by B)', !!discA)

  F = await startRelay({ port: PORTS.f, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.b)], discover: true, maxPeers: 8, trustedCidrs: [], meshBase: WS(PORTS.f) })
  const fCtl = await until(() => {
    const e = F.star.mesh.entries.get(WS(PORTS.b))
    return e && e.control && e.control.readyState === e.control.OPEN
  })
  check('the guarded relay has an open control to its configured peer', !!fCtl)
  await sleep(7000)
  const fOut = [...F.star.mesh.entries.values()].filter((e) => e.control && e.control._meshServer !== true)
  check('ssrf guard: with discovery on but no trusted CIDRs, F dials only its configured peer', fOut.length === 1 && fOut[0].base === WS(PORTS.b))


  const P = await startRelay({ port: PORTS.p, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.q)] })
  const Q = await startRelay({ port: PORTS.q, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000 })
  const rec4 = { type: 'group', title: 'Mesh Four', videoId: 'm004', segments: [{ start: 0, end: 7, name: 'd' }], author: seedA.fingerprint, createdTs: 400, updatedTs: 400 }
  M.mineRecord(rec4, POW); seedA.signRecord(rec4)
  await publishRecord(WS(PORTS.p), rec4, rec4)
  const vQ = await until(async () => {
    const v = await fetchLink(WS(PORTS.q), rec4.hash)
    return v && v.state === 'verified' ? v : null
  })
  check('one-sided mesh: a fresh, unconfigured peer gets the link via the delta push', !!vQ && vQ.record.title === 'Mesh Four')
  P.star.mesh.stop(); P.wss.close(); Q.wss.close()

  const S = await startRelay({ port: PORTS.s, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.t)] })
  await sleep(3000)
  const T = await startRelay({ port: PORTS.t, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000 })
  const sCtl = await until(() => {
    const e = S.star.mesh.entries.get(WS(PORTS.t))
    return e && e.control && e.control.readyState === e.control.OPEN
  })
  check('a relay whose first dial failed (peer not up yet) reconnects when the peer starts', !!sCtl)
  const rec5 = { type: 'group', title: 'Mesh Five', videoId: 'm005', segments: [{ start: 0, end: 9, name: 'e' }], author: seedA.fingerprint, createdTs: 500, updatedTs: 500 }
  M.mineRecord(rec5, POW); seedA.signRecord(rec5)
  await publishRecord(WS(PORTS.s), rec5, rec5)
  const vT = await until(async () => {
    const v = await fetchLink(WS(PORTS.t), rec5.hash)
    return v && v.state === 'verified' ? v : null
  })
  check('content flows over the recovered dial', !!vT && vT.record.title === 'Mesh Five')
  S.star.mesh.stop(); S.wss.close(); T.wss.close()

  H = await startRelay({ port: PORTS.h, dataDir: dir(), powBits: POW, joinBits: 8, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.b)], discover: true, maxPeers: 1, trustedCidrs: LOOPBACK, meshBase: WS(PORTS.h) })
  const hCtl = await until(() => {
    const e = H.star.mesh.entries.get(WS(PORTS.b))
    return e && e.control && e.control.readyState === e.control.OPEN
  })
  check('the capped relay has an open control to its configured peer', !!hCtl)
  await sleep(7000)
  const hOut = [...H.star.mesh.entries.values()].filter((e) => e.control && e.control._meshServer !== true)
  check('peer cap: at maxPeers=1, H does not dial further gossiped bases', hOut.length === 1 && hOut[0].base === WS(PORTS.b))
} finally {
  for (const rel of [A, B]) rel.wss.close()
  for (const rel of [D, E, F, H]) if (rel) { rel.star.mesh.stop(); rel.wss.close() }
}

await sleep(200)
if (failures) { console.log(`${failures} FAILURES`); process.exit(1) }
console.log('ALL PASS')
process.exit(0)
