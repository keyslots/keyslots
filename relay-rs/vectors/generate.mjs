
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as M from '../../app/src/model.js'
import { deriveIdentity } from '../../app/src/identity.js'
import { sealPublic } from '../../app/src/net.js'
import { sha512 } from '@noble/hashes/sha2.js'

const noble = await import('@noble/ed25519')
noble.hashes.sha512 = sha512
const { sign, getPublicKey, verify } = noble

const here = dirname(fileURLToPath(import.meta.url))
const out = (name, obj) => {
  writeFileSync(join(here, name), JSON.stringify(obj, null, 1))
  console.log('wrote', name)
}

const toHex = (bytes) => [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('')
const fromHex = (hex) => Uint8Array.from(String(hex).match(/.{2}/g) || [], (b) => parseInt(b, 16))

const cases = [
  '{"b":1,"a":2}',
  '{"z":[1,2],"a":{"b":true,"c":null}}',
  '{"title":"ünïcode ✓","note":"🎬 视频","empty":""}',
  '{"s":"a\\"b\\\\c\\n\\t d\\u0001"}',
  '{"sep":"line\u2028sep\u2029end"}',
  '{"n":[0,1000,9007199254740991,-42,1.5,0.1,12.75,3600.5]}',
  '{"negzero":-0}',
  '{"nested":{"deep":{"deeper":{"x":true}},"arr":[[],{},[1,[2,[3]]]]}}',
  '{"empty_obj":{},"empty_arr":[]}',
  'null',
  'true',
  '"bare string"',
  '42',
  JSON.stringify({
    hash: '0123456789abcdef', type: 'group', title: 'Browser Test Video',
    videoId: 'dQw4w9WgXcQ', segments: [{ start: 0, end: 30, name: 'intro' }, { start: 30.5, end: 90, name: 'main ✓' }],
    author: 'a2817e8c00e30792', createdTs: 1700000000000, updatedTs: 1700000001234,
  }),
  JSON.stringify({
    hash: 'fedcba9876543210', type: 'story', title: 'A story',
    items: [{ videoId: 'dQw4w9WgXcQ', start: 0, end: 30, label: 'clip', from: { hash: '0123456789abcdef', title: 'Browser Test Video' } }],
    author: 'a2817e8c00e30792', createdTs: 5, updatedTs: 6,
  }),
  JSON.stringify({
    hash: 'ab12cd34ef56ab12', type: 'tombstone', author: 'a2817e8c00e30792',
    createdTs: 9, updatedTs: 9,
  }),
]
out('canonical.json', cases.map((input) => ({ input, expected: M.canonicalize(JSON.parse(input)) })))

const recForHash = [
  {
    type: 'group', title: 'Secret Video Title', videoId: 'dQw4w9WgXcQ',
    segments: [{ start: 0, end: 30, name: 'intro' }, { start: 30, end: 90, name: 'main' }],
    author: 'a2817e8c00e30792', createdTs: 1000, updatedTs: 1000,
  },
  {
    type: 'story', title: 'ünïcode story ✓',
    items: [{ videoId: 'abc', start: 1.5, end: 2.5, label: 'x' }],
    author: 'b3928f9d11f418a3', createdTs: 2000, updatedTs: 2001,
  },
]
const hashVectors = []
for (const base of recForHash) {
  const rec = { ...base }
  M.finalizeRecord(rec)
  hashVectors.push({ record: JSON.stringify(rec), hash: rec.hash, digest: M.digestHex(rec) })
}
out('hash.json', hashVectors)

const powCases = ['0000abcd', 'a0000000', '0f0f0f0f0f0f0f00', 'ffffffffffffffff', '0', '00000000', '8000000000000000', '1000000000000000']
out('pow.json', powCases.map((hex) => ({ hex, bits: M.leadingZeroBits(hex) })))

const enc = new TextEncoder()
const HASH = '0082454b52eabcfb'
const km = await crypto.subtle.importKey('raw', enc.encode(`keyslots-obf-v1:${HASH}`), 'PBKDF2', false, ['deriveKey'])
const key = await crypto.subtle.deriveKey(
  { name: 'PBKDF2', salt: enc.encode('keyslots-obf-salt'), iterations: 1500, hash: 'SHA-256' },
  km, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
const keyRaw = await crypto.subtle.exportKey('raw', key)
const plaintexts = [
  '{"type":"group","title":"crypto vector one","videoId":"v1","segments":[],"author":"aaaaaaaaaaaaaaaa","createdTs":1,"updatedTs":1}',
  '{"type":"story","title":"crypto vector ünïcode ✓","items":[],"author":"bbbbbbbbbbbbbbbb","createdTs":2,"updatedTs":2}',
  '{"type":"tombstone","author":"cccccccccccccccc","createdTs":3,"updatedTs":3}',
]
const samples = []
for (const pt of plaintexts) {
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, enc.encode(pt))
  samples.push({
    nonce: Buffer.from(nonce).toString('base64'),
    plaintext: pt,
    ciphertext: Buffer.from(ct).toString('base64'),
  })
}
out('crypto.json', {
  hash: HASH,
  password: `keyslots-obf-v1:${HASH}`,
  salt: 'keyslots-obf-salt',
  iterations: 1500,
  key: toHex(new Uint8Array(keyRaw)),
  samples,
})

const rfcCandidates = [
  {
    name: 'rfc8032-test-1',
    priv: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
    pub: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    message: '',
    signature: 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a1',
  },
  {
    name: 'rfc8032-test-2',
    priv: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
    pub: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
    message: '72',
    signature: '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
  },
  {
    name: 'rfc8032-test-3',
    priv: '38762cf7f55934b34d179ae6a4c80cadccbb7f0a4ddd9ccc0d0c56d160be78ef',
    pub: '878cbe58724f65a198b763b165c03c0f99e2b42d8ef01805b7951cae7bc0f914',
    message: 'af82858ab681106e058d6e71c51859aed6f036c9f89427f6',
    signature: '6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a',
  },
]
const valid = []
for (const c of rfcCandidates) {
  const pub = toHex(getPublicKey(fromHex(c.priv)))
  if (pub !== c.pub) {
    console.warn(`dropping ${c.name}: computed pub differs from the RFC value`)
    continue
  }
  let ok = false
  try { ok = verify(fromHex(c.signature), fromHex(c.message), fromHex(pub)) }
  catch { ok = false }
  if (!ok) {
    console.warn(`dropping ${c.name}: signature does not verify with @noble`)
    continue
  }
  valid.push({ name: c.name, pub, message: c.message, signature: c.signature })
}
const genPriv = fromHex('0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20')
const genPub = getPublicKey(genPriv)
for (const digest of [...hashVectors.map((v) => v.digest), '00'.repeat(32)]) {
  const sig = sign(fromHex(digest), genPriv)
  valid.push({ name: `generated-${digest.slice(0, 8)}`, pub: toHex(genPub), message: digest, signature: toHex(sig) })
}
const first = valid.find((v) => v.name.startsWith('generated-'))
const second = valid.filter((v) => v.name.startsWith('generated-'))[1]
out('ed25519.json', {
  valid,
  invalid: [
    { name: 'corrupted-signature', pub: first.pub, message: first.message, signature: first.signature.slice(0, -2) + (first.signature.endsWith('00') ? '11' : '00') },
    { name: 'corrupted-message', pub: first.pub, message: first.message.slice(0, -2) + (first.message.endsWith('00') ? '01' : '00'), signature: first.signature },
    { name: 'wrong-key', pub: toHex(getPublicKey(fromHex('ff'.repeat(32)))), message: second.message, signature: second.signature },
  ],
})

const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const id = await deriveIdentity(phrase)
const envVectors = []
for (const v of hashVectors) {
  const rec = JSON.parse(v.record)
  id.signRecord(rec)
  const env = await sealPublic(rec, rec.hash, id)
  envVectors.push({ hash: rec.hash, record: JSON.stringify(rec), envelope: env })
}
{
  const tomb = { hash: 'ab12cd34ef56ab12ab12cd34ef56ab12', type: 'tombstone', author: id.fingerprint, createdTs: 9, updatedTs: 9 }
  id.signRecord(tomb)
  const env = await sealPublic(tomb, tomb.hash, id)
  envVectors.push({ hash: tomb.hash, record: JSON.stringify(tomb), envelope: env })
}
out('envelope.json', { fingerprint: id.fingerprint, pub: id.pubKeyHex, pqPub: id.pqPubHex, envs: envVectors })

const { slh_dsa_sha2_128f } = await import('@noble/post-quantum/slh-dsa.js')
const { sha256 } = await import('@noble/hashes/sha2.js')
const seed = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f')
const edPriv = sha256(new Uint8Array([...seed, ...enc.encode('keyslots-ed25519-v1')]))
const slhSeed = sha512(new Uint8Array([...seed, ...enc.encode('keyslots-slh-dsa-128f-v1')])).slice(0, 48)
const { publicKey: pqPub, secretKey: slhPriv } = slh_dsa_sha2_128f.keygen(slhSeed)
const edPub = getPublicKey(edPriv)
const edPubHex = toHex(edPub)
const pqPubHex = toHex(pqPub)
const fp = toHex(sha256(new Uint8Array([...edPub, ...pqPub]))).slice(0, 16)
const AID = 'deadbeef00112233'
const EXP = 4102444800000
const FLOOR = 20
let nonce = 0, cert, digest
for (;;) {
  cert = { aid: AID, edPub: edPubHex, exp: EXP, fp, nonce, pqPub: pqPubHex }
  digest = toHex(sha256(enc.encode(M.canonicalize(cert))))
  if (M.leadingZeroBits(digest) >= FLOOR) break
  nonce++
}
const certSig = toHex(sign(fromHex(digest), edPriv))
const certPqSig = Buffer.from(slh_dsa_sha2_128f.sign(fromHex(digest), slhPriv)).toString('base64')
out('join_cert.json', {
  seed: toHex(seed), edPriv: toHex(edPriv), slhPriv: toHex(slhPriv),
  edPub: edPubHex, pqPub: pqPubHex, fp,
  aid: AID, exp: EXP, joinBits: FLOOR, cert, digest, sig: certSig, pqSig: certPqSig,
})

console.log('vectors done')
