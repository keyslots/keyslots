import { startRelay } from '../src/relay.mjs'
import * as relayV from '../src/validate.mjs'
import {
  publishRecord, fetchLink, Room, roomName, privateRoomName, privateLinkRoomName,
  sealPublic, openPublic, parseShareLink, shareLink, syncPrivate, fetchPrivate, verifyLink,
  verHeader,
} from '../../app/src/net.js'
import { deriveIdentity, randomPhrase, sealRecord } from '../../app/src/identity.js'
import * as M from '../../app/src/model.js'
import * as Y from 'yjs'
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !extra ? '' : `  [${extra}]`}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const POW = 8

const DATA = mkdtempSync(join(tmpdir(), 'ks-relay-'))
const DATA2 = mkdtempSync(join(tmpdir(), 'ks-relay-'))
const DATA3 = mkdtempSync(join(tmpdir(), 'ks-relay-'))
const DATA4 = mkdtempSync(join(tmpdir(), 'ks-relay-'))
const DATA5 = mkdtempSync(join(tmpdir(), 'ks-relay-'))
let PORT = 4600
let CURRENT = null
const WS = () => `ws://127.0.0.1:${CURRENT}`
const newRelay = (opts = {}) =>
  startRelay({ port: PORT, dataDir: DATA, powBits: POW, ...opts })
    .then((rel) => { CURRENT = PORT++; return rel })

const seedA = await deriveIdentity(randomPhrase())
const seedB = await deriveIdentity(randomPhrase())

const recA = {
  type: 'group',
  title: 'Secret Video Title',
  videoId: 'dQw4w9WgXcQ',
  segments: [
    { start: 0, end: 30, name: 'intro' },
    { start: 30, end: 90, name: 'main' },
  ],
  author: seedA.fingerprint,
  createdTs: 1000,
  updatedTs: 1000,
}
M.mineRecord(recA, POW)
seedA.signRecord(recA)

async function main() {
  let rel

  const sample = { type: 'story', title: 'ünïcode ✓', items: [{ a: 1, b: [{ z: 1, y: 2 }] }], nonce: 7, hash: 'ab12' }
  check('contract: relay and app canonicalize identically', relayV.canonicalize(sample) === M.canonicalize(sample))
  check('contract: relay and app derive the same hash', relayV.deriveHash(sample) === M.deriveHash(sample))
  check('contract: relay and app compute the same digest', relayV.digestHex(sample) === M.digestHex(sample))
  check('contract: relay and app count leading zero bits the same',
    ['0000abcd', 'a0000000', '0f0f0f0f0f0f0f00', 'ffffffffffffffff'].every((h) => relayV.leadingZeroBits(h) === M.leadingZeroBits(h)))

  rel = await newRelay()
  await publishRecord(WS(), recA, recA)
  let v = await fetchLink(WS(), recA.hash)
  check('published link opens as verified', v.state === 'verified')
  check('the verdict exposes the author from the hash', v.author === seedA.fingerprint)
  check('the fetched content matches what was published', v.record && v.record.title === 'Secret Video Title' && v.record.segments.length === 2)
  check('the stored initial payload really hashes to the address', v.init && v.init.hash === recA.hash && M.verifyHash(v.init))
  check('the address carries the proof of work', M.leadingZeroBits(recA.hash) >= POW)
  const missing = await fetchLink(WS(), 'ffffffffffffffffffffffffffffffff')
  check('fetch of an unknown hash is missing', missing.state === 'missing')
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  const unmined = { type: 'group', title: 'spam', videoId: 'x', segments: [], author: seedA.fingerprint, createdTs: 1, updatedTs: 1 }
  M.finalizeRecord(unmined)
  seedA.signRecord(unmined)
  let rejected = ''
  try { await publishRecord(WS(), unmined, unmined) } catch (e) { rejected = e.message }
  check('an unmined link is rejected by the relay (proof of work required)', /proof of work/i.test(rejected))
  v = await fetchLink(WS(), unmined.hash)
  check('…and nothing was stored', v.state === 'missing')
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  const decoy = { type: 'group', title: 'attacker payload', videoId: 'x', segments: [], author: seedA.fingerprint, createdTs: 2, updatedTs: 2 }
  M.mineRecord(decoy, POW)
  seedA.signRecord(decoy)
  const decoySealed = await sealPublic(decoy, recA.hash)
  {
    const raw = new WebSocket(`${WS()}${roomName(recA.hash)}`)
    const opened = new Promise((res) => raw.addEventListener('open', res, { once: true }))
    const stateMsg = new Promise((res) => raw.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.t === 'state') res(m.d)
    }, { once: true }))
    await opened
    const b64state = await stateMsg
    const d = new Y.Doc()
    Y.applyUpdate(d, Buffer.from(b64state, 'base64'))
    d.getMap('records').get(recA.hash).set('init', decoySealed)
    raw.send(JSON.stringify({ t: 'update', d: Buffer.from(Y.encodeStateAsUpdate(d)).toString('base64') }))
    const errMsg = await new Promise((res) => raw.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.t === 'err') res(m.r)
    }, { once: true }))
    raw.close()
    check('an init-overwrite scam is rejected by the relay (not stored)', /init|address/i.test(errMsg || ''))
  }
  v = await fetchLink(WS(), recA.hash)
  check('…the link is untouched (still verified)', v.state === 'verified' && v.record.title === 'Secret Video Title')
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  v = await fetchLink(WS(), recA.hash)
  check('link survives a relay restart (disk persistence)', v.state === 'verified' && v.record.title === 'Secret Video Title')
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  const editA = JSON.parse(JSON.stringify(recA))
  editA.segments.push({ start: 90, end: 150, name: 'outro' })
  editA.updatedTs = 2000
  M.mineRevision(editA, POW)
  seedA.signRecord(editA)
  await publishRecord(WS(), recA, editA)
  v = await fetchLink(WS(), recA.hash)
  check('edited revision keeps the same address', v.record && v.record.hash === recA.hash)
  check('edited revision is served (latest by the author)', v.state === 'verified' && v.record.segments.length === 3)
  const logLines = readFileSync(join(DATA, `_keyslots-${recA.hash}.ylog`), 'utf8').trim().split('\n')
  const decodeAlone = (line) => {
    const d = new Y.Doc()
    Y.applyUpdate(d, Buffer.from(line, 'base64'))
    return [...d.getMap('records').keys()]
  }
  const replay = new Y.Doc()
  for (const line of logLines) Y.applyUpdate(replay, Buffer.from(line, 'base64'))
  const replayCell = replay.getMap('records').get(recA.hash)
  check('the log is incremental: the revision update is a delta (no cell of its own)',
    logLines.length >= 2 && decodeAlone(logLines[0]).includes(recA.hash)
    && !decodeAlone(logLines[1]).length
    && !!replayCell && !!replayCell.get('init') && replayCell.get('rev').size === 1,
    `lines=${logLines.length} line1=${JSON.stringify(decodeAlone(logLines[0]))} line2=${JSON.stringify(decodeAlone(logLines[1]))}`)
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  const hijack = JSON.parse(JSON.stringify(editA))
  hijack.title = 'B took over'
  hijack.updatedTs = 3000
  seedB.signRecord(hijack)
  let hijackErr = ''
  try { await publishRecord(WS(), recA, hijack) } catch (e) { hijackErr = e.message }
  check('a foreign-seed revision is REJECTED by the relay (not stored)', hijackErr !== '')
  v = await fetchLink(WS(), recA.hash)
  check('…the link is untouched (still verified, author\'s content)', v.state === 'verified' && v.record.title === 'Secret Video Title')

  {
    const roomDoc = rel.star.roomFor(roomName(recA.hash)).doc
    const sealedHijack = await sealPublic(hijack, recA.hash, seedB)
    const fpB = M.fpOf(hijack.sig.pub, hijack.sig.pqPub)
    const d = new Y.Doc()
    Y.applyUpdate(d, Y.encodeStateAsUpdate(roomDoc))
    d.getMap('records').get(recA.hash).get('rev').set(`r${hijack.updatedTs}.${fpB}`, sealedHijack)
    Y.applyUpdate(roomDoc, Y.encodeStateAsUpdate(d))
    await sleep(200)
  }
  v = await fetchLink(WS(), recA.hash)
  check('even a rogue relay cannot serve the foreign revision (client rule: hijacked)', v.state === 'hijacked')
  check('…content stays the author\'s latest revision', v.record && v.record.title === 'Secret Video Title' && v.record.segments.length === 3)
  const reclaim = JSON.parse(JSON.stringify(editA))
  reclaim.segments.push({ start: 150, end: 180, name: 'encore' })
  reclaim.updatedTs = 4000
  M.mineRevision(reclaim, POW)
  seedA.signRecord(reclaim)
  await publishRecord(WS(), recA, reclaim)
  v = await fetchLink(WS(), recA.hash)
  check('author\'s next revision reclaims the link (verified again)', v.state === 'verified' && v.record.segments.length === 4)

  await publishRecord(WS(), recA, editA)
  check('re-sending an already-stored revision is idempotent (accepted)', true)
  const dupTs = JSON.parse(JSON.stringify(editA))
  dupTs.title = 'same clock, new content'
  seedA.signRecord(dupTs)
  let dupErr = ''
  try { await publishRecord(WS(), recA, dupTs) } catch (e) { dupErr = e.message }
  check('a revision re-using a stored key with new content is REJECTED', /immutable/.test(dupErr), dupErr)
  v = await fetchLink(WS(), recA.hash)
  check('…the stored revision log is untouched (reclaim still served)',
    v.state === 'verified' && v.record.segments.length === 4 &&
    rel.star.rooms.get(roomName(recA.hash)).doc.getMap('records').get(recA.hash).get('rev').size === 3)
  {
    const forged = JSON.parse(JSON.stringify(editA))
    forged.updatedTs = 12345
    M.mineRevision(forged, POW)
    seedA.signRecord(forged)
    const forgedSealed = await sealPublic(forged, recA.hash)
    const raw = new WebSocket(`${WS()}${roomName(recA.hash)}`)
    const opened = new Promise((res) => raw.addEventListener('open', res, { once: true }))
    const stateMsg = new Promise((res) => raw.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.t === 'state') res(m.d)
    }, { once: true }))
    await opened
    const d = new Y.Doc()
    Y.applyUpdate(d, Buffer.from(await stateMsg, 'base64'))
    d.getMap('records').get(recA.hash).get('rev').set(`r5555.${seedA.fingerprint}`, forgedSealed)
    raw.send(JSON.stringify({ t: 'update', d: Buffer.from(Y.encodeStateAsUpdate(d)).toString('base64') }))
    const errMsg = await new Promise((res) => raw.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.t === 'err' || m.t === 'ack') res(m.t === 'err' ? m.r : 'ACKED')
    }, { once: true }))
    raw.close()
    check('a revision key that does not match its signed content is REJECTED',
      /fingerprint|timestamp|malformed/.test(errMsg || ''), errMsg)
  }
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  {
    const roomDoc = rel.star.roomFor(roomName(recA.hash)).doc
    const forgedInit = { type: 'group', title: 'attacker payload', videoId: 'x', segments: [], author: seedB.fingerprint, createdTs: 1, updatedTs: 1 }
    M.finalizeRecord(forgedInit)
    seedB.signRecord(forgedInit)
    const forgedSealed = await sealPublic(forgedInit, recA.hash)
    const d = new Y.Doc()
    Y.applyUpdate(d, Y.encodeStateAsUpdate(roomDoc))
    d.getMap('records').get(recA.hash).set('init', forgedSealed)
    Y.applyUpdate(roomDoc, Y.encodeStateAsUpdate(d))
    await sleep(200)
  }
  v = await fetchLink(WS(), recA.hash)
  check('a damaged/forged init breaks the link (nothing is served)', v.state === 'broken' && !v.record)
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  const logs = readdirSync(DATA).filter((f) => f.endsWith('.ylog')).map((f) => readFileSync(join(DATA, f), 'utf8')).join('')
  check('relay disk holds no plaintext title', !logs.includes('Secret Video Title'))
  check('relay disk holds no plaintext video id', !logs.includes('dQw4w9WgXcQ'))
  check('relay disk is non-empty (it stored something)', logs.length > 0)
  const sealed = await sealPublic(recA, recA.hash)
  let wrongKeyFailed = false
  try { await openPublic(sealed, 'ffffffffffffffffffffffffffffffff') } catch { wrongKeyFailed = true }
  check('a record sealed for one hash cannot be opened with another', wrongKeyFailed)
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  const recG = { type: 'group', title: 'Gossip Video', videoId: 'ggg', segments: [{ start: 0, end: 10, name: 's1' }], author: seedA.fingerprint, createdTs: 6000, updatedTs: 6000 }
  M.mineRecord(recG, POW)
  seedA.signRecord(recG)
  await publishRecord(WS(), recG, recG)
  const c1 = new Room(WS(), roomName(recG.hash))
  const c2 = new Room(WS(), roomName(recG.hash))
  await c1.connect(); await c2.connect()
  await c2.waitForState()
  const editG = JSON.parse(JSON.stringify(recG))
  editG.segments.push({ start: 10, end: 20, name: 's2' })
  editG.updatedTs = 7000
  M.mineRevision(editG, POW)
  seedA.signRecord(editG)
  await c1.put(recG, editG)
  await sleep(300)
  const seen = await c2.get(recG.hash)
  check('a live peer sees the new revision via gossip', seen && seen.revisions.length === 1 &&
    seen.revisions.some((r) => r.record.updatedTs === 7000 && r.record.segments.length === 2))
  c1.close(); c2.close()
  rel.wss.close()
  await sleep(100)

  check('parseShareLink: bare 32-hex id', parseShareLink(recA.hash) === recA.hash)
  check('parseShareLink: full link', parseShareLink(`https://x.example/app/index.html?l=${recA.hash}`) === recA.hash)
  check('parseShareLink: rejects old 11-hex ids', parseShareLink('a1b2c3d4e5f') === null)
  check('parseShareLink: rejects garbage', parseShareLink('not a link') === null)
  check('shareLink round-trips through parseShareLink', parseShareLink(shareLink(recA.hash)) === recA.hash)

  rel = await newRelay()
  const phraseA = randomPhrase()
  const devA1 = await deriveIdentity(phraseA)
  const devA2 = await deriveIdentity(phraseA)
  const devB = await deriveIdentity(randomPhrase())
  const privRec = {
    type: 'story',
    title: 'My Private Story Title',
    items: [{ videoId: 'zzz', start: 0, end: 5, label: 'x' }],
    author: devA1.fingerprint,
    createdTs: 500,
    updatedTs: 500,
  }
  M.mineRecord(privRec, POW)
  devA1.signRecord(privRec)
  await syncPrivate(WS(), devA1, [{ init: privRec, current: privRec }])
  const asSeenByA2 = await fetchPrivate(WS(), devA2)
  check('same seed on another device reads its private link', asSeenByA2.length === 1 && asSeenByA2[0].state === 'verified' && asSeenByA2[0].record.title === 'My Private Story Title')
  const otherRec = { type: 'group', title: 'B in A room', videoId: 'y', segments: [], author: devB.fingerprint, createdTs: 9, updatedTs: 9 }
  M.mineRecord(otherRec, POW)
  devB.signRecord(otherRec)
  let privReject = ''
  {
    const bRoom = new Room(WS(), privateLinkRoomName(devA1.fingerprint, otherRec.hash), { kind: 'private-link', identity: devB })
    await bRoom.connect()
    try { await bRoom.put(otherRec, otherRec, devB); } catch (e) { privReject = e.message }
    bRoom.close()
  }
  check('a different seed cannot WRITE to A\'s private link room (rejected)', /seed that does not own/.test(privReject), privReject)
  let privIdxReject = ''
  {
    const bIdx = new Room(WS(), privateRoomName(devA1.fingerprint), { kind: 'private-index', identity: devB })
    await bIdx.connect()
    try { await bIdx.putIndex({ [otherRec.hash]: { ts: 9 } }, devB, POW) } catch (e) { privIdxReject = e.message }
    bIdx.close()
  }
  check('a different seed cannot WRITE to A\'s private index room (rejected)', /seed that does not own/.test(privIdxReject), privIdxReject)
  const intruder = new Room(WS(), privateLinkRoomName(devA1.fingerprint, privRec.hash), { kind: 'private-link', identity: devB })
  await intruder.connect()
  const asIntruder = (await intruder.getAll()).map((l) => verifyLink(l, l.hash))
  intruder.close()
  check('an intruder in the private room reads nothing', asIntruder.every((x) => x.state !== 'verified' && !x.record))
  const privLogs = readdirSync(DATA).filter((f) => f.includes('private')).map((f) => readFileSync(join(DATA, f), 'utf8')).join('')
  check('relay disk holds no plaintext of the private record', !privLogs.includes('My Private Story Title'))
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  const { deleteLink, deletePrivate } = await import('../../app/src/net.js')
  const recH = { type: 'group', title: 'Deletion Test', videoId: 'hhh', segments: [{ start: 0, end: 5, name: 's' }], author: seedA.fingerprint, createdTs: 8100, updatedTs: 8100 }
  M.mineRecord(recH, POW)
  seedA.signRecord(recH)
  await publishRecord(WS(), recH, recH)
  const bDelRes = await deleteLink(WS(), recH.hash, seedB).catch((e) => e.message)
  check('a foreign seed cannot delete the link (rejected)', /author|seed/.test(String(bDelRes)))
  let delRes = await deleteLink(WS(), recG.hash, seedA)
  check('the author can delete their link (tombstone accepted)', delRes === 'deleted')
  v = await fetchLink(WS(), recG.hash)
  check('a deleted link reads as deleted, nothing is served', v.state === 'deleted' && !v.record)
  const afterDel = JSON.parse(JSON.stringify(recG))
  afterDel.segments.push({ start: 30, end: 40, name: 'zzz' })
  afterDel.updatedTs = 8000
  seedA.signRecord(afterDel)
  let deadErr = ''
  try { await publishRecord(WS(), recG, afterDel) } catch (e) { deadErr = e.message }
  check('a dead link rejects further writes (tombstone is final)', /deleted|tombstone/i.test(deadErr))
  delRes = await deleteLink(WS(), recG.hash, seedA)
  check('a second deletion is reported as already deleted', delRes === 'already-deleted')
  {
    const raw = new WebSocket(`${WS()}${roomName(recG.hash)}`)
    const opened = new Promise((res) => raw.addEventListener('open', res, { once: true }))
    const stateMsg = new Promise((res) => raw.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.t === 'state') res(m.d)
    }, { once: true }))
    await opened
    const b64state = await stateMsg
    const d = new Y.Doc()
    Y.applyUpdate(d, Buffer.from(b64state, 'base64'))
    d.getMap('records').get(recG.hash).delete('del')
    raw.send(JSON.stringify({ t: 'update', d: Buffer.from(Y.encodeStateAsUpdate(d)).toString('base64') }))
    const errMsg = await new Promise((res) => raw.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      if (m.t === 'err') res(m.r)
    }, { once: true }))
    raw.close()
    check('a tombstone can never be deleted (rejected)', /deleted|tombstone/i.test(errMsg || ''))
  }
  rel.wss.close()
  await sleep(100)
  rel = await newRelay()
  v = await fetchLink(WS(), recG.hash)
  check('the deletion survives a relay restart', v.state === 'deleted')
  rel.wss.close()
  await sleep(100)

  rel = await newRelay()
  const { fetchPrivate: fetchPriv } = await import('../../app/src/net.js')
  let bDelErr = ''
  {
    const bRoom = new Room(WS(), privateLinkRoomName(devA1.fingerprint, privRec.hash), { kind: 'private-link', identity: devB })
    await bRoom.connect()
    const tRec = M.newTombstone(privRec.hash, devB.fingerprint)
    devB.signRecord(tRec)
    const sealedT = JSON.stringify({
      ...(await sealRecord(tRec, devB.aesKey, 'aes')),
      v: verHeader(tRec, devB),
    })
    bDelErr = ''
    try { await bRoom.putTombstone(sealedT, privRec.hash) } catch (e) { bDelErr = e.message }
    bRoom.close()
  }
  check('a foreign seed cannot delete from the private room (rejected)', /seed/.test(bDelErr))
  let privDel = await deletePrivate(WS(), devA1, privRec.hash)
  check('the owner can delete from the private room', privDel === 'deleted')
  const asSeenByA2b = await fetchPriv(WS(), devA2)
  check('the deletion reaches the other device (link reads as deleted)',
    asSeenByA2b.length === 1 && asSeenByA2b[0].state === 'deleted' && !asSeenByA2b[0].record)
  rel.wss.close()
  await sleep(100)

  const BAN_PORT = 4610
  const banRel = await startRelay({ port: BAN_PORT, dataDir: DATA2, powBits: POW, maxViolations: 3, windowMs: 60000, banMs: 3600000 })
  const BAN_WS = `ws://127.0.0.1:${BAN_PORT}`
  const raw = () => new WebSocket(BAN_WS + roomName(recA.hash))
  const waitFor = (ws, ev) => new Promise((res) => ws.addEventListener(ev, () => res(), { once: true }))
  const badDoc = new Y.Doc()
  const badCell = new Y.Map()
  badDoc.getMap('records').set('00000000000000010000000000000001', badCell)
  badCell.set('init', JSON.stringify({ enc: 'obf', nonce: 'xx', payload: 'yy' }))
  const badUpdate = Y.encodeStateAsUpdate(badDoc)
  for (let i = 0; i < 3; i++) {
    const w = raw()
    await waitFor(w, 'open')
    w.send(JSON.stringify({ t: 'update', d: Buffer.from(badUpdate).toString('base64') }))
    await sleep(150)
    w.close()
  }
  const w4 = raw()
  const closed4403 = await Promise.race([
    new Promise((res) => w4.addEventListener('close', (e) => res(e.code === 4403), { once: true })),
    sleep(2000).then(() => false),
  ])
  check('after repeated violations the IP is blocked (close 4403)', closed4403)
  w4.close()
  banRel.star.close()
  banRel.wss.close()
  await sleep(100)

  const FLOOR_PORT = 4614
  const floorRel = await startRelay({ port: FLOOR_PORT, dataDir: DATA5, powBits: POW, maxViolations: 20, windowMs: 60000, banMs: 3600000 })
  {
    const recLow = M.newGroup({ title: 'under-floored', videoId: 'x', author: seedA.fingerprint })
    M.addSegment(recLow, { start: 0, end: 9, name: 's' })
    M.mineRecord(recLow, 4)
    seedA.signRecord(recLow)
    const lowDoc = new Y.Doc()
    lowDoc.getMap('records').set(recLow.hash, new Y.Map()).set('init', await sealPublic(recLow, recLow.hash))
    const lowUpd = Y.encodeStateAsUpdate(lowDoc)
    const sendLow = () => new Promise((resolve) => {
      const w = new WebSocket(`ws://127.0.0.1:${FLOOR_PORT}/keyslots-${recLow.hash}`)
      const to = setTimeout(() => { try { w.close() } catch { }; resolve(null) }, 2000)
      w.onmessage = (evt) => {
        const m = JSON.parse(evt.data)
        if (m.t === 'err') { clearTimeout(to); try { w.close() } catch { }; resolve(m) }
      }
      w.onopen = () => w.send(JSON.stringify({ t: 'update', d: Buffer.from(lowUpd).toString('base64') }))
    })
    const statePow = async () => {
      const w = new WebSocket(`ws://127.0.0.1:${FLOOR_PORT}/keyslots-${recLow.hash}`)
      const m = await new Promise((resolve) => {
        const to = setTimeout(() => resolve(null), 2000)
        w.onmessage = (evt) => { const x = JSON.parse(evt.data); if (x.t === 'state') { clearTimeout(to); resolve(x) } }
      })
      try { w.close() } catch { }
      return m && m.pow
    }
    check('a fresh connection is told the base PoW floor (state.pow)', (await statePow()) === POW)
    const e1 = await sendLow(); const e2 = await sendLow(); const e3 = await sendLow()
    check('an under-floored (but validly signed) write is refused…',
      !!(e1 && /proof of work/.test(e1.r)))
    check('…and each offence raises the floor one bit (err.pow)',
      e1.pow === POW + 1 && e2.pow === POW + 2 && e3.pow === POW + 3,
      `pow=${e1 && e1.pow},${e2 && e2.pow},${e3 && e3.pow}`)
    check('…announced on the next connection too (state.pow)', (await statePow()) === POW + 3)
    check('…and the IP is NOT banned for content offences', (await statePow()) !== undefined)
    const recHi = M.newGroup({ title: 'raised floor', videoId: 'x', author: seedA.fingerprint })
    M.addSegment(recHi, { start: 0, end: 9, name: 's' })
    M.mineRecord(recHi, POW + 3)
    seedA.signRecord(recHi)
    const hiDoc = new Y.Doc()
    hiDoc.getMap('records').set(recHi.hash, new Y.Map()).set('init', await sealPublic(recHi, recHi.hash))
    const hiAck = await new Promise((resolve) => {
      const w = new WebSocket(`ws://127.0.0.1:${FLOOR_PORT}/keyslots-${recHi.hash}`)
      const to = setTimeout(() => resolve(false), 2000)
      w.onmessage = (evt) => {
        const m = JSON.parse(evt.data)
        if (m.t === 'ack') { clearTimeout(to); resolve(true) }
        if (m.t === 'err') { clearTimeout(to); resolve(`err:${m.r}`) }
      }
      w.onopen = () => w.send(JSON.stringify({ t: 'update', d: Buffer.from(Y.encodeStateAsUpdate(hiDoc)).toString('base64') }))
    })
    check('a link mined to the raised floor is accepted', hiAck === true, String(hiAck))
  }
  floorRel.star.close()
  floorRel.wss.close()
  await sleep(100)

  const HOST_PORT = 4611
  const hostRel = await startRelay({ port: HOST_PORT, dataDir: DATA, powBits: POW, host: '127.0.0.1' })
  {
    const w = new WebSocket(`ws://127.0.0.1:${HOST_PORT}` + roomName(recA.hash))
    await waitFor(w, 'open')
    check('a relay started with host=127.0.0.1 accepts loopback clients', w.readyState === WebSocket.OPEN)
    w.close()
  }
  hostRel.star.close(); hostRel.wss.close(); await sleep(100)

  const CAP_PORT = 4612
  const capRel = await startRelay({ port: CAP_PORT, dataDir: DATA3, powBits: POW, maxPayload: 64 * 1024, maxViolations: 1, windowMs: 60000, banMs: 3600000 })
  {
    const w = new WebSocket(`ws://127.0.0.1:${CAP_PORT}` + roomName(recA.hash))
    await waitFor(w, 'open')
    const big = 'x'.repeat(256 * 1024)
    w.send(big)
    let capCode = 0
    const capClosed = await Promise.race([
      new Promise((res) => w.addEventListener('close', (e) => { capCode = e.code; res(true) }, { once: true })),
      sleep(3000).then(() => false),
    ])
    console.log(`  (cap close code: ${capCode})`)
    check('an oversized message closes the connection as 1009 (message too big)', capClosed && capCode === 1009)
    const w2 = new WebSocket(`ws://127.0.0.1:${CAP_PORT}` + roomName(recA.hash))
    const capBanned = await Promise.race([
      new Promise((res) => w2.addEventListener('close', (e) => res(e.code === 4403), { once: true })),
      sleep(2000).then(() => false),
    ])
    check('an oversized message counts as a violation (next connection blocked)', capBanned)
    w2.close()
  }
  capRel.star.close(); capRel.wss.close(); await sleep(100)

  const TP_PORT = 4613
  const tpRel = await startRelay({ port: TP_PORT, dataDir: DATA4, powBits: POW, trustProxy: true, maxViolations: 2, windowMs: 60000, banMs: 3600000 })
  {
    const wsClient = (await import('ws')).default
    const asClient = (ip) => ip
      ? new wsClient(`ws://127.0.0.1:${TP_PORT}` + roomName(recA.hash), { headers: { 'x-real-ip': ip } })
      : new wsClient(`ws://127.0.0.1:${TP_PORT}` + roomName(recA.hash))
    for (let i = 0; i < 2; i++) {
      const w = asClient('203.0.113.7')
      await new Promise((res) => w.on('open', res))
      w.send(JSON.stringify({ t: 'update', d: Buffer.from(badUpdate).toString('base64') }))
      await sleep(150)
      w.close()
    }
    const w3 = asClient('203.0.113.7')
    const tpBanned = await Promise.race([
      new Promise((res) => w3.on('close', (code) => res(code === 4403))),
      sleep(2000).then(() => false),
    ])
    check('with trust-proxy the REAL client IP is banned (close 4403)', tpBanned)
    w3.close()
    const w4 = asClient(null)
    const proxyStillOk = await Promise.race([
      new Promise((res) => w4.on('open', () => res(true))),
      sleep(2000).then(() => false),
    ])
    check('...while the proxy address itself is not banned', proxyStillOk)
    w4.close()
    const bans = JSON.parse(readFileSync(join(DATA4, 'blocked.json'), 'utf8'))
    check('the ban list holds the real client IP, not the proxy', !!bans['203.0.113.7'] && !bans['127.0.0.1'])
  }
  tpRel.star.close(); tpRel.wss.close(); await sleep(100)
}

main()
  .catch((e) => { console.error('ERROR', e); failures++ })
  .finally(() => {
    rmSync(DATA, { recursive: true, force: true })
    rmSync(DATA2, { recursive: true, force: true })
    console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
    process.exit(failures === 0 ? 0 : 1)
  })
