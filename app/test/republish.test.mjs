
import { startRelay } from '../../relay/src/relay.mjs'
import { Room, publishRecord, fetchLink, republishIfMissing } from '../src/net.js'
import { deriveIdentity, randomPhrase } from '../src/identity.js'
import { newGroup, addSegment, mineRecord, mineRevision, leadingZeroBits, deriveHash, POW_BITS } from '../src/model.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : `  [${extra}]`}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const ident = await deriveIdentity(randomPhrase())
const rec = newGroup({ title: 'Re-push target', videoId: 'dQw4w9WgXcQ', author: ident.fingerprint })
addSegment(rec, { start: 0, end: 20, name: 'a' })
mineRecord(rec, POW_BITS)
ident.signRecord(rec)

const dataA = mkdtempSync(join(tmpdir(), 'ks-rp-a-'))
const dataB = mkdtempSync(join(tmpdir(), 'ks-rp-b-'))
const relA = await startRelay({ port: 0, dataDir: dataA, powBits: POW_BITS })
const relB = await startRelay({ port: 0, dataDir: dataB, powBits: POW_BITS })
const WA = `ws://127.0.0.1:${relA.wss.address().port}`
const WB = `ws://127.0.0.1:${relB.wss.address().port}`
await publishRecord(WA, rec, rec)

try {
  const r1 = await republishIfMissing([WA], rec, rec)
  check('relay holding the revision is skipped', r1.ok === 0 && r1.skipped === 1, JSON.stringify(r1))
  check('…and no violation was recorded', relA.star.violations.size === 0)

  const r2 = await republishIfMissing([WB], rec, rec)
  check('a fresh relay receives the record', r2.ok === 1 && r2.skipped === 0, JSON.stringify(r2))
  const served = await fetchLink(WB, rec.hash)
  check('…and serves it verified', served.state === 'verified' && served.record.hash === rec.hash, served.state)

  const r3 = await republishIfMissing([WA, WB], rec, rec)
  check('once every relay holds the revision, a re-sync writes nothing', r3.ok === 0 && r3.skipped === 2, JSON.stringify(r3))

  const stale = JSON.parse(JSON.stringify(rec))
  for (let n = rec.nonce + 1; n < rec.nonce + 200000; n++) {
    stale.nonce = n
    if (leadingZeroBits(deriveHash(stale)) >= POW_BITS) break
  }
  check('a second valid nonce exists (same revision key, different digest)',
    stale.nonce !== rec.nonce)
  ident.signRecord(stale)
  const r4 = await republishIfMissing([WA], rec, stale)
  check('legacy-mined revision: skipped, no doomed write attempted',
    r4.ok === 0 && r4.skipped === 1, JSON.stringify(r4))
  check('…and still no violation on either relay', relA.star.violations.size === 0 && relB.star.violations.size === 0)
  check('the relay keeps serving the stored revision',
    (await fetchLink(WA, rec.hash)).record.nonce === rec.nonce)
} finally {
  relA.star.close(); relA.wss.close()
  relB.star.close(); relB.wss.close()
  await sleep(100)
  rmSync(dataA, { recursive: true, force: true })
  rmSync(dataB, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
