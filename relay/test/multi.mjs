import { startRelay } from '../src/relay.mjs'
import {
  publishEverywhere, fetchLinkAny, parseRelayList,
  syncPrivateEverywhere, deleteEverywhere, fetchLink, fetchPrivate,
} from '../../app/src/net.js'
import { deriveIdentity, randomPhrase } from '../../app/src/identity.js'
import * as M from '../../app/src/model.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const POW = 8

const DATA1 = mkdtempSync(join(tmpdir(), 'ks-relay-m1-'))
const DATA2 = mkdtempSync(join(tmpdir(), 'ks-relay-m2-'))

const r1 = await startRelay({ port: 4801, dataDir: DATA1, powBits: POW })
const r2 = await startRelay({ port: 4802, dataDir: DATA2, powBits: POW })
const R1 = 'ws://127.0.0.1:4801'
const R2 = 'ws://127.0.0.1:4802'

check('parseRelayList: mixed separators, trailing slashes, dedupe',
  JSON.stringify(parseRelayList('ws://a:4500/ , ws://b:4500\nws://a:4500  ws://c:4500/')) ===
  JSON.stringify(['ws://a:4500', 'ws://b:4500', 'ws://c:4500']))
check('parseRelayList: empty input', parseRelayList('').length === 0)

const seed = await deriveIdentity(randomPhrase())
const rec = {
  type: 'group',
  title: 'Redundant Video',
  videoId: 'dQw4w9WgXcQ',
  segments: [{ start: 0, end: 30, name: 'intro' }],
  author: seed.fingerprint,
  createdTs: 1000,
  updatedTs: 1000,
}
M.mineRecord(rec, POW)
seed.signRecord(rec)

const pub = await publishEverywhere([R1, R2], rec, rec)
check('publishEverywhere: accepted by both relays', pub.ok === 2 && pub.total === 2 && pub.errors.length === 0)
check('R1 serves the link', (await fetchLink(R1, rec.hash)).state === 'verified')
check('R2 serves the link', (await fetchLink(R2, rec.hash)).state === 'verified')

r1.wss.close()
await sleep(200)
const v = await fetchLinkAny([R1, R2], rec.hash)
check('with R1 down, the link opens from R2', v.state === 'verified' && v.record.title === 'Redundant Video')
const gone = await fetchLinkAny([R1], rec.hash)
check('with only the dead relay configured, the verdict is missing (with the error)',
  gone.state === 'missing' && gone.tried === 1 && gone.errors.length === 1)

const r1b = await startRelay({ port: 4801, dataDir: DATA1, powBits: POW })
check('restarted R1 still holds the link from disk', (await fetchLink(R1, rec.hash)).state === 'verified')

const rev = JSON.parse(JSON.stringify(rec))
rev.updatedTs = rec.updatedTs + 5000
rev.title = 'Redundant Video (rev 2)'
M.mineRevision(rev, POW)
seed.signRecord(rev)
const pub2 = await publishEverywhere([R1, R2], rec, rev)
check('the revision was published to both relays', pub2.ok === 2)
check('both relays serve the new revision',
  (await fetchLink(R1, rec.hash)).record.title === 'Redundant Video (rev 2)' &&
  (await fetchLink(R2, rec.hash)).record.title === 'Redundant Video (rev 2)')

const other = await deriveIdentity(seed.phrase)
const privRec = {
  type: 'story',
  title: 'Private Story',
  items: [{ videoId: 'dQw4w9WgXcQ', start: 0, end: 10, label: 'a' }],
  author: seed.fingerprint,
  createdTs: 2000,
  updatedTs: 2000,
}
M.mineRecord(privRec, POW)
seed.signRecord(privRec)

const sync1 = await syncPrivateEverywhere([R1, R2], seed, [{ init: privRec, current: privRec }])
check('private sync pushed to both relays', sync1.ok === 2 && sync1.errors.length === 0)

r1b.wss.close()
await sleep(200)
const sync2 = await syncPrivateEverywhere([R1, R2], other, [])
check('device 2 pulled the private story (via the live relay)',
  sync2.remotes.length === 1 && sync2.remotes[0].state === 'verified' &&
  sync2.remotes[0].record.title === 'Private Story')

const r1c = await startRelay({ port: 4801, dataDir: DATA1, powBits: POW })
const del = await deleteEverywhere([R1, R2], rec.hash, seed)
check('deleteEverywhere: tombstone landed on both relays', del.ok === 2)
const dead = await fetchLinkAny([R2, R1], rec.hash)
check('the link is dead on both relays', dead.state === 'deleted')
check('the private room is untouched by the public deletion',
  (await fetchPrivate(R2, other)).some((l) => l.record && l.record.hash === privRec.hash))

r1c.wss.close()
r2.wss.close()
await sleep(100)

if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1) }
console.log('\nall multi-relay checks passed')
process.exit(0)
