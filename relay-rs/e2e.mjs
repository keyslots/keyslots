
import { startRelay } from '../relay/src/relay.mjs'
import {
  publishRecord, fetchLink, deleteLink, putPrivate, fetchPrivate,
  sealPublic, shareLink, parseShareLink,
} from '../app/src/net.js'
import { deriveIdentity, randomPhrase } from '../app/src/identity.js'
import * as M from '../app/src/model.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const withRelay = args.includes('--with-relay')
const targetArg = args.find((a) => !a.startsWith('--'))
const POW = 12

let failures = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !extra ? '' : `  [${extra}]`}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let WS, rel, cleanup = async () => {}
if (withRelay || !targetArg) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ks-e2e-'))
  rel = await startRelay({ port: 0, dataDir, powBits: POW })
  const port = rel.wss.address().port
  WS = `ws://127.0.0.1:${port}`
  cleanup = async () => { rel.wss.close(); await sleep(100); rmSync(dataDir, { recursive: true, force: true }) }
  console.log(`(started in-process Node relay at ${WS})`)
} else {
  WS = targetArg.replace(/\/$/, '')
}

const seedA = await deriveIdentity(randomPhrase())
const recA = {
  type: 'group',
  title: 'E2E Video',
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

let v
try {
  await publishRecord(WS, recA, recA)
  v = await fetchLink(WS, recA.hash)
  check('publish -> verified', v.state === 'verified', v.state)
  check('address carries the proof of work', M.leadingZeroBits(recA.hash) >= POW)
  check('content round-trips', v.record && v.record.title === 'E2E Video' && v.record.segments.length === 2)

  v = await fetchLink(WS, 'ffffffffffffffffffffffffffffffff')
  check('unknown hash -> missing', v.state === 'missing', v.state)

  const spam = { type: 'group', title: 'spam', videoId: 'x', segments: [], author: seedA.fingerprint, createdTs: 1, updatedTs: 1 }
  M.finalizeRecord(spam)
  seedA.signRecord(spam)
  let err = ''
  try { await publishRecord(WS, spam, spam) } catch (e) { err = e.message }
  check('unmined link rejected (PoW)', /proof of work/i.test(err), err)
  v = await fetchLink(WS, spam.hash)
  check('…and nothing stored', v.state === 'missing', v.state)

  const edit = JSON.parse(JSON.stringify(recA))
  edit.segments.push({ start: 90, end: 150, name: 'outro' })
  edit.updatedTs = 2000
  M.mineRevision(edit, POW)
  seedA.signRecord(edit)
  await publishRecord(WS, recA, edit)
  v = await fetchLink(WS, recA.hash)
  check('revision served (latest by author)', v.state === 'verified' && v.record.segments.length === 3, v.state)
  check('…and its address is unchanged (the revision PoW does not re-key it)', v.record.hash === recA.hash, v.record && v.record.hash)

  const freeRide = JSON.parse(JSON.stringify(edit))
  freeRide.updatedTs = 2500
  delete freeRide.nonce
  seedA.signRecord(freeRide)
  err = ''
  try { await publishRecord(WS, recA, freeRide) } catch (e) { err = e.message }
  check('work-free revision REJECTED (proof of work required)', /proof of work/i.test(err), err)
  v = await fetchLink(WS, recA.hash)
  check('…link still on the last paid revision', v.state === 'verified' && v.record.segments.length === 3, v.state)

  const seedB = await deriveIdentity(randomPhrase())
  const hijack = JSON.parse(JSON.stringify(edit))
  hijack.title = 'B took over'
  hijack.updatedTs = 3000
  seedB.signRecord(hijack)
  err = ''
  try { await publishRecord(WS, recA, hijack) } catch (e) { err = e.message }
  check('foreign-seed revision REJECTED (not stored)', err !== '', err)
  v = await fetchLink(WS, recA.hash)
  check('…link untouched', v.state === 'verified' && v.record.title === 'E2E Video')

  const dup = JSON.parse(JSON.stringify(edit))
  dup.title = 'same clock, new content'
  seedA.signRecord(dup)
  err = ''
  try { await publishRecord(WS, recA, dup) } catch (e) { err = e.message }
  check('re-used revision key with new content REJECTED (immutable)', /immutable/.test(err), err)

  err = ''
  try { await deleteLink(WS, recA.hash, seedB) } catch (e) { err = e.message }
  check('foreign seed cannot delete (rejected)', err !== '', err)
  v = await fetchLink(WS, recA.hash)
  check('…link still alive', v.state === 'verified', v.state)

  await deleteLink(WS, recA.hash, seedA)
  v = await fetchLink(WS, recA.hash)
  check('owner deletion -> deleted by the author', v.state === 'deleted', v.state)

  const edit2 = JSON.parse(JSON.stringify(edit))
  edit2.segments.push({ start: 200, end: 240, name: 'post-mortem' })
  edit2.updatedTs = 4000
  M.mineRevision(edit2, POW)
  seedA.signRecord(edit2)
  err = ''
  try { await publishRecord(WS, recA, edit2) } catch (e) { err = e.message }
  check('write to a deleted link REJECTED (tombstone final)', /deleted|tombstone/i.test(err), err)

  {
    let sent = false
    const wsT = new WebSocket(`${WS}/keyslots-${recA.hash}`)
    const msgs = []
    const opened = new Promise((r) => { wsT.onopen = r })
    wsT.onmessage = (e) => {
      const m = JSON.parse(e.data)
      msgs.push(m)
      if (m.t === 'state' && !sent) {
        sent = true
        wsT.send(JSON.stringify({ t: 'update', d: m.d }))
      }
    }
    await opened
    let outcome = 'timeout'
    const done = await new Promise((res) => {
      const t = setTimeout(() => res(null), 5000)
      const iv = setInterval(() => {
        const a = msgs.findIndex((m) => m.t === 'ack')
        const x = msgs.findIndex((m) => m.t === 'err')
        if (a !== -1 || x !== -1) { clearTimeout(t); clearInterval(iv); res(a !== -1 && (a < x || x === -1) ? 'ack' : 'err') }
      }, 50)
    })
    outcome = done || outcome
    wsT.close()
    check('re-sending an already-stored state (incl. tombstone) is a no-op, not a violation (mesh duplicate)', outcome === 'ack', outcome)
  }

  const privRec = {
    type: 'group', title: 'Private E2E', videoId: 'e2e', segments: [],
    author: seedA.fingerprint, createdTs: 5, updatedTs: 5,
  }
  M.mineRecord(privRec, POW + 8)
  seedA.signRecord(privRec)
  await putPrivate(WS, seedA, privRec, privRec)
  const gotA = await fetchPrivate(WS, seedA)
  check('same seed reads its private record',
    gotA.some((r) => r && r.state === 'verified' && r.record && r.record.title === 'Private E2E'),
    JSON.stringify(gotA.map((r) => r && r.state)))
  const gotB = await fetchPrivate(WS, seedB)
  check('a different seed reads NOTHING private', gotB.length === 0, JSON.stringify(gotB.map((r) => r && r.state)))

  const link = shareLink(recA.hash)
  const parsed = parseShareLink(link)
  check('share link round-trips', parsed === recA.hash, `${link} -> ${parsed}`)
} finally {
  await cleanup()
}

if (failures) {
  console.log(`\n${failures} E2E CHECK(S) FAILED against ${WS}`)
  process.exit(1)
}
console.log(`\nall e2e checks passed against ${WS}`)
