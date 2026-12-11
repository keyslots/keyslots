import {
  prefixOfHash, deriveHash, verifyHash, finalizeRecord, canonicalize, fpOf,
  mineRecord, mineRevision, verifyRevisionPoW, leadingZeroBits, digestHex, POW_BITS,
  newGroup, addSegment, removeSegment,
  newStory, clipItem, segmentItem, addItem, removeItem, moveItem,
  toVideoLayers, applyDraftToRecord,
  resolvePlayList, totalDuration, isGroup, isStory,
  fmtTime, videoIdFromInput,
  recordVersion,
} from '../model.js'
import {
  buildBackup, parseBackup, mergeBackup, encryptBackup, isEncryptedBackup, decryptBackup,
  BACKUP_KIND, BACKUP_VERSION, BACKUP_ENC,
} from '../backup.js'
import { deriveIdentity, randomPhrase, isValidPhrase, sealRecord, openRecord, signRecord, verifyRecord, verifyRecordBy, verifyDigest, verifyPqDigest } from '../identity.js'
let anchorPrefixOfHash = null
try {
  anchorPrefixOfHash = (await import('../../../anchor/src/partition.mjs')).prefixOfHash
} catch { }

let failures = 0
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`)
  if (!cond) failures++
}

const AP = '2a29b8e528a522f8'
const base = { type: 'group', title: 'T', videoId: 'v', segments: [], author: AP, createdTs: 1000, updatedTs: 1000 }
const hh = deriveHash(base)
check('deriveHash is 32 hex (128 bits)', /^[0-9a-f]{32}$/.test(hh))
check('deriveHash is deterministic (ignores its own hash field)', deriveHash(base) === hh && deriveHash({ ...base, hash: 'zzz' }) === hh)
check('the author is inside the hash: different author -> different id', deriveHash({ ...base, author: 'ffffffffffffffff' }) !== hh)
check('content-sensitive: one changed segment -> different id', deriveHash({ ...base, segments: [{ start: 0, end: 1, name: 'x' }] }) !== hh)
check('verifyHash passes for a fresh record', verifyHash({ ...base, hash: hh }))
check('verifyHash fails after an edit (content no longer matches the id)', !verifyHash({ ...base, hash: hh, title: 'T2' }))
const tampered = { ...base, hash: hh, title: 'T2' }
check('finalizeRecord re-derives the id from the content', finalizeRecord(tampered).hash === deriveHash(tampered))
check('canonicalize sorts keys at every level', canonicalize({ b: 1, a: { d: 2, c: 3 } }) === '{"a":{"c":3,"d":2},"b":1}')
const pub64a = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const pub64b = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'
check('fpOf hashes (edPub || pqPub) to a 16-hex hybrid fingerprint',
  /^[0-9a-f]{16}$/.test(fpOf(pub64a, pub64b)) &&
  fpOf(pub64a, pub64b) === fpOf(pub64a, pub64b) &&
  fpOf(pub64a, pub64b) !== fpOf(pub64b, pub64a) &&
  fpOf(pub64a) === '')
check('prefixOfHash depth0 is always 0', prefixOfHash('abcdef123456789012', 0) === 0)
check('prefixOfHash depth1: 0->0, 8->1, f->1',
  prefixOfHash('0abcdef1234', 1) === 0 &&
  prefixOfHash('8abcdef1234', 1) === 1 &&
  prefixOfHash('fabcdef1234', 1) === 1)
check('prefixOfHash depth2: 8->2, f->3, 1->0',
  prefixOfHash('8abcdef1234', 2) === 2 &&
  prefixOfHash('fabcdef1234', 2) === 3 &&
  prefixOfHash('1abcdef1234', 2) === 0)
if (anchorPrefixOfHash) {
  let contractOk = true
  for (const hash of ['0000000000000000', 'ffffffffffffffff', '8000000000000000', '123456789abcdef0', 'abcdef0123456789', hh]) {
    for (const depth of [0, 1, 2, 3, 4, 8]) {
      if (prefixOfHash(hash, depth) !== anchorPrefixOfHash(hash, depth)) contractOk = false
    }
  }
  check('app prefixOfHash matches anchor for all tested hashes/depths', contractOk)
} else {
  console.log('SKIP  app prefixOfHash vs anchor (the anchor is not in this tree)')
}

check('leadingZeroBits counts correctly',
  leadingZeroBits('0000abcd12345678') === 18 &&
  leadingZeroBits('a000000000000000') === 2 &&
  leadingZeroBits('0f0f0f0f0f0f0f00') === 4 &&
  leadingZeroBits('ffffffffffffffff') === 0 &&
  leadingZeroBits('0000000000000000') === 64)
const mined = { ...base, createdTs: 42, updatedTs: 42 }
mineRecord(mined, 12)
check('mineRecord produces an address with the required leading zeros', leadingZeroBits(mined.hash) >= 12)
check('mining is deterministic in content: the mined address verifies', verifyHash(mined))
check('the nonce is part of the payload (different nonce -> different address)',
  deriveHash({ ...mined, nonce: mined.nonce + 1 }) !== mined.hash)
const t0 = Date.now()
const minedFast = { ...base, createdTs: 43, updatedTs: 43 }
mineRecord(minedFast, 12)
check('mining 12 bits is cheap (a share must not lag)', Date.now() - t0 < 2000)

const rev = JSON.parse(JSON.stringify(mined))
rev.segments = [...rev.segments, { start: 90, end: 150, name: 'outro' }]
rev.updatedTs = 4300
mineRevision(rev, 12)
check('mineRevision finds a nonce for the new content', verifyRevisionPoW(rev, 12))
check('…and the address is UNCHANGED (the revision PoW does not re-key the link)',
  rev.hash === mined.hash)
check('the revision no longer self-hashes to its address (by design: same address, new content — validity = signature + PoW)',
  !verifyHash(rev) && verifyRevisionPoW(rev, 12))
check('a work-free revision fails the check (no nonce)',
  !verifyRevisionPoW({ ...rev, nonce: undefined }, 12))
check('…and an unmined nonce fails it (the check really looks at zero bits)',
  !verifyRevisionPoW({ ...rev, nonce: 1 }, 12) &&
  leadingZeroBits(deriveHash({ ...rev, nonce: 1 })) < 12)
check('two different revisions need two different mined nonces (work per update)',
  (() => {
    const r2 = JSON.parse(JSON.stringify(rev)); r2.updatedTs = 4400
    mineRevision(r2, 12)
    return verifyRevisionPoW(r2, 12)
  })())
check('the protocol default PoW bar is exported (clients mine to it)', POW_BITS === 12)

check('digestHex is 64 hex', /^[0-9a-f]{64}$/.test(digestHex(base)))
check('digest is content-sensitive', digestHex({ ...base, title: 'T2' }) !== digestHex(base))
check('digest ignores the signature field', digestHex({ ...base, sig: { pub: 'aa', data: 'bb' } }) === digestHex(base))
const drec = { ...base, hash: deriveHash(base) }

const g = newGroup({ title: 'My video', videoId: 'dQw4w9WgXcQ', author: AP })
check('newGroup shape', isGroup(g) && g.type === 'group' && Array.isArray(g.segments))
check('newGroup id is the real hash of its payload', verifyHash(g) && g.hash === deriveHash(g))
addSegment(g, { start: 0, end: 60, name: 'intro' })
addSegment(g, { start: 60, end: 120 })
addSegment(g, { start: 120, end: 180, name: 'outro' })
check('addSegment appends, defaults a name', g.segments.length === 3 && g.segments[1].name === 'segment 2')
const gPlays = resolvePlayList(g)
check('group play list = segments on its video',
  gPlays.length === 3 && gPlays.every((c) => c.videoId === 'dQw4w9WgXcQ') && gPlays[0].label === 'intro')
check('group totalDuration', totalDuration(g) === 180)
removeSegment(g, 1)
check('removeSegment', g.segments.length === 2 && g.segments[1].name === 'outro')

const s = newStory({ title: 'Best bits', author: AP })
check('newStory shape', isStory(s) && s.type === 'story' && Array.isArray(s.items))
addItem(s, segmentItem(g, 0))
addItem(s, clipItem({ videoId: '9bZkp7q19f0', start: 120, end: 150, label: 'the chorus' }))
addItem(s, segmentItem(g, 1))
const sPlays = resolvePlayList(s)
check('story play list stitches multiple videos in order',
  sPlays.length === 3 &&
  sPlays[0].videoId === 'dQw4w9WgXcQ' &&
  sPlays[1].videoId === '9bZkp7q19f0' &&
  sPlays[2].videoId === 'dQw4w9WgXcQ')
check('stitched segment keeps provenance', s.items[0].from?.group === g.hash && s.items[0].from?.segment === 0)
check('story totalDuration sums across videos', totalDuration(s) === 60 + 30 + 60)
moveItem(s, 0, 2)
check('moveItem reorders', s.items[2].from?.segment === 0 && s.items[0].videoId === '9bZkp7q19f0')
removeItem(s, 0)
check('removeItem', s.items.length === 2)
const s2 = newStory({ title: 'snap' })
addItem(s2, segmentItem(g, 0))
const snapStart = s2.items[0].start
const snapEnd = s2.items[0].end
g.segments[0].start = 999
addSegment(g, { start: 0, end: 5 })
check('story survives source group edit (snapshot)',
  s2.items[0].start === snapStart && s2.items[0].end === snapEnd)

check('videoIdFromInput bare id', videoIdFromInput('dQw4w9WgXcQ') === 'dQw4w9WgXcQ')
check('videoIdFromInput youtu.be', videoIdFromInput('https://youtu.be/dQw4w9WgXcQ?t=10') === 'dQw4w9WgXcQ')
check('videoIdFromInput watch?v=', videoIdFromInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ') === 'dQw4w9WgXcQ')
check('videoIdFromInput /embed/', videoIdFromInput('https://www.youtube.com/embed/dQw4w9WgXcQ') === 'dQw4w9WgXcQ')
check('videoIdFromInput /shorts/', videoIdFromInput('https://www.youtube.com/shorts/dQw4w9WgXcQ') === 'dQw4w9WgXcQ')
check('videoIdFromInput garbage -> empty', videoIdFromInput('not a url at all') === '')

const phrase = randomPhrase()
check('randomPhrase is a valid 12-word mnemonic', isValidPhrase(phrase) && phrase.split(' ').length === 12)
const id1 = await deriveIdentity(phrase)
const id2 = await deriveIdentity(phrase)
check('deriveIdentity deterministic fingerprint', id1.fingerprint === id2.fingerprint && /^[0-9a-f]{16}$/.test(id1.fingerprint))
check('deriveIdentity yields distinct fingerprints per phrase',
  (await deriveIdentity(randomPhrase())).fingerprint !== id1.fingerprint)
let threw = false
try { await deriveIdentity('definitely not a valid phrase') } catch { threw = true }
check('deriveIdentity rejects invalid phrase', threw)

const plainEnv = await sealRecord(g, id1.aesKey, 'plain')
check('sealRecord plain round trip', (await openRecord(plainEnv, id1.aesKey)).title === g.title)
const aesEnv = await sealRecord(g, id1.aesKey, 'aes')
check('sealRecord aes round trip', (await openRecord(aesEnv, id1.aesKey)).title === g.title)
check('aes envelope is not the plaintext', !aesEnv.payload.includes(g.title))

const sg = newGroup({ title: 'Signed', videoId: 'dQw4w9WgXcQ', author: id1.fingerprint })
id1.signRecord(sg)
check('signed record verifies', verifyRecord(sg))
const otherId = await deriveIdentity(randomPhrase())
check('signature is tied to the identity', verifyRecordBy(sg, id1.pubKeyHex) && !verifyRecordBy(sg, otherId.pubKeyHex))
sg.title = 'Signed but tampered'
check('tampering invalidates the signature', !verifyRecord(sg))
const sg2 = JSON.parse(JSON.stringify(sg))
sg2.title = 'Signed'
check('restored (untampered) record verifies again', verifyRecord(sg2))
delete sg2.sig
check('a record without a signature does not verify', !verifyRecord(sg2))

id1.signRecord(drec)
check('a signature over the digest verifies via verifyDigest', verifyDigest(digestHex(drec), drec.sig.data, drec.sig.pub))
check('verifyDigest rejects a wrong digest', !verifyDigest(digestHex({ ...drec, title: 'x' }), drec.sig.data, drec.sig.pub))
check('SLH-DSA-SHA2-128f hybrid signature verifies via verifyPqDigest',
  typeof drec._pqSig === 'string' && verifyPqDigest(digestHex(drec), drec._pqSig, id1.pqPubHex))
check('verifyPqDigest rejects a wrong digest', !verifyPqDigest(digestHex({ ...drec, title: 'x' }), drec._pqSig, id1.pqPubHex))

const grp = newGroup({ title: 'G', videoId: 'aaa111', author: AP })
addSegment(grp, { start: 0, end: 10, name: 'intro' })
addSegment(grp, { start: 20, end: 30, name: 'outro' })
const gl = toVideoLayers(grp)
check('group -> one video layer with its segments', gl.videos.length === 1 && gl.videos[0].videoId === 'aaa111' && gl.videos[0].segments.length === 2 && gl.videos[0].segments[0].label === 'intro')

const st = newStory({ title: 'S', author: AP })
addItem(st, clipItem({ videoId: 'bbb222', start: 0, end: 5, label: 'c1' }))
addItem(st, clipItem({ videoId: 'ccc333', start: 0, end: 5, label: 'c2' }))
addItem(st, clipItem({ videoId: 'bbb222', start: 6, end: 9, label: 'c3' }))
const sl = toVideoLayers(st)
check('story -> grouped by video (2 videos, first-seen order)', sl.videos.length === 2 && sl.videos[0].videoId === 'bbb222' && sl.videos[1].videoId === 'ccc333')
check('story grouping keeps each video’s clips', sl.videos[0].segments.length === 2 && sl.videos[1].segments.length === 1)

const rec1 = { type: 'story', title: '', author: AP, createdTs: 1, updatedTs: 1 }
const n1 = applyDraftToRecord(rec1, { title: 'One', videos: [{ videoId: 'https://youtu.be/ddd444', segments: [{ start: 0, end: 5, label: 'a' }, { start: 6, end: 9, label: 'b' }] }] })
check('one complete video -> stored as a group', n1 === 1 && rec1.type === 'group' && rec1.videoId === 'ddd444' && rec1.segments.length === 2 && rec1.segments[0].name === 'a')
check('first save mints the id', typeof rec1.hash === 'string' && rec1.hash.length === 32)

const rec2 = { type: 'group', title: '', videoId: 'ddd444', segments: [], author: AP, createdTs: 1, updatedTs: 1 }
const n2 = applyDraftToRecord(rec2, { title: 'Two', videos: [
  { videoId: 'ddd444', segments: [{ start: 0, end: 5, label: 'a' }] },
  { videoId: 'eee555', segments: [{ start: 0, end: 5, label: 'b' }] },
] })
check('two complete videos -> stored as a story (flat items, url per clip)', n2 === 2 && rec2.type === 'story' && rec2.items.length === 2 && rec2.items[0].videoId === 'ddd444' && rec2.items[1].videoId === 'eee555' && !('videoId' in rec2))

const rec3 = { type: 'story', title: '', author: AP, createdTs: 1, updatedTs: 1 }
const n3 = applyDraftToRecord(rec3, { title: 'x', videos: [{ videoId: '', segments: [{ start: 0, end: 5, label: 'a' }] }, { videoId: 'fff666', segments: [] }] })
check('incomplete videos (no url / no segments) are dropped', n3 === 0)

const rt = { type: 'story', title: '', author: AP, createdTs: 1, updatedTs: 1 }
applyDraftToRecord(rt, toVideoLayers(grp))
check('group round-trips through the two layers', rt.type === 'group' && rt.videoId === 'aaa111' && rt.segments.length === 2)

const plist = resolvePlayList(rec2)
check('a two-layer story resolves to a flat play list', plist.length === 2 && plist[0].videoId === 'ddd444' && plist[1].videoId === 'eee555')

check('recordVersion: missing v reads as 1 (pre-versioning records)', recordVersion({ type: 'group' }) === 1)
check('recordVersion: invalid v reads as 1',
  recordVersion({ v: 'x' }) === 1 && recordVersion({ v: 0 }) === 1 && recordVersion(null) === 1)
check('recordVersion: an explicit generation is honored', recordVersion({ v: 2 }) === 2)
const gv = newGroup({ title: 'V', videoId: 'x', author: AP })
check('a newly created record carries v: 1 and still self-hashes', gv.v === 1 && recordVersion(gv) === 1 && verifyHash(gv))
const gvNoV = { ...gv }
delete gvNoV.v
check('v is part of the address (it is inside the hashed payload)', deriveHash(gvNoV) !== gv.hash)
const legacy = { type: 'group', title: 'L', videoId: 'x', segments: [], author: AP, createdTs: 1, updatedTs: 1 }
const lh = deriveHash(legacy)
check('a legacy record (no v) still verifies and reads as v1', verifyHash({ ...legacy, hash: lh }) && recordVersion(legacy) === 1)
check('legacy canonical form is byte-stable (frozen)',
  digestHex(legacy) === '32636776c1636d8b013e817a7f5a39bbc1d73a686b6c6f71dec86f8e7b1b6336')
check('an unknown field passes through canonicalize untouched', (() => {
  const rec = { type: 'group', title: 'T', videoId: 'v', segments: [{ start: 0, end: 5, name: 'a' }],
    author: AP, createdTs: 1, updatedTs: 1, v: 1, futureField: { nested: ['x', 2] } }
  const c1 = canonicalize(rec)
  const edited = JSON.parse(JSON.stringify(rec))
  edited.title = 'T2'
  return c1.includes('"futureField":{"nested":["x",2]}') && canonicalize(edited).includes('"futureField":{"nested":["x",2]}')
})())
check('an unknown field is protected by the hash', (() => {
  const rec = { type: 'group', title: 'T', videoId: 'v', segments: [], author: AP, createdTs: 1, updatedTs: 1, futureField: 'x' }
  return deriveHash(rec) !== deriveHash({ type: 'group', title: 'T', videoId: 'v', segments: [], author: AP, createdTs: 1, updatedTs: 1 })
})())
check('a legacy record revision is NOT retrofitted with v', (() => {
  const rec = { ...legacy, hash: lh }
  mineRevision(rec, 12)
  return !('v' in rec) && verifyRevisionPoW(rec, 12)
})())
check('a v:1 record keeps v through a revision', (() => {
  const rec = JSON.parse(JSON.stringify(gv))
  mineRevision(rec, 12)
  return rec.v === 1 && verifyRevisionPoW(rec, 12)
})())

const phrase12 = Array.from({ length: 12 }, (_, k) => 'abandon').join(' ')
const bk = buildBackup({
  identity: { phrase: phrase12, fingerprint: AP },
  records: [{ ...base, hash: hh }],
  inits: new Map([[hh, { ...base, hash: hh }]]),
})
check('the backup carries its format version', bk.kind === BACKUP_KIND && bk.version === BACKUP_VERSION && BACKUP_VERSION === 1)
check('a current-format backup round-trips', parseBackup(JSON.stringify(bk)).records.length === 1)
check('an unknown NEWER backup version is refused (never guessed)',
  (() => { try { parseBackup(JSON.stringify({ ...bk, version: BACKUP_VERSION + 1 })); return false }
  catch (e) { return /unsupported backup version/i.test(e.message) } })())
check('a wrong-kind file is refused',
  (() => { try { parseBackup(JSON.stringify({ kind: 'other', version: 1, phrase: 'x', records: [] })); return false }
  catch (e) { return /not a keyslots backup/.test(e.message) } })())
check('a non-JSON file is refused with a plain message',
  (() => { try { parseBackup('nope'); return false } catch (e) { return e.message === 'not a JSON file' } })())
check('merge: a newer LOCAL record is kept, a newer backup record wins, junk is skipped',
  (() => {
    const merged = mergeBackup(
      [{ hash: 'a', type: 'group', updatedTs: 200 }],
      [{ hash: 'a', type: 'group', updatedTs: 100 }, { hash: 'b', type: 'group', updatedTs: 1 }, { junk: true }])
    return merged.added === 1 && merged.updated === 0 && merged.skipped === 1
      && merged.records.length === 2
      && merged.records.find((r) => r.hash === 'a').updatedTs === 200
  })())

const encBk = await encryptBackup(bk, 's3cr3t-passphrase')
const encBkStr = JSON.stringify(encBk)
check('encrypted backup hides the seed phrase and carries aes-pbkdf2 envelope',
  encBk.kind === BACKUP_KIND && encBk.version === BACKUP_VERSION && encBk.enc === BACKUP_ENC &&
  isEncryptedBackup(encBkStr) && !encBkStr.includes('abandon'))
const decBk = await decryptBackup(encBkStr, 's3cr3t-passphrase')
check('encrypted backup round-trips with the right passphrase',
  decBk.phrase === phrase12 && decBk.records.length === 1 && Object.keys(decBk.inits).length === 1)
check('encrypted backup rejects a wrong passphrase',
  await (async () => {
    try { await decryptBackup(encBkStr, 'wrong-passphrase'); return false }
    catch (e) { return /wrong passphrase/i.test(e.message) }
  })())
check('plain backup is not flagged as encrypted', !isEncryptedBackup(JSON.stringify(bk)))

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
