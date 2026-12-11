import { generateMnemonic, mnemonicToSeed, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { getPublicKey, sign, verify, hashes } from '@noble/ed25519'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { slh_dsa_sha2_128f } from '@noble/post-quantum/slh-dsa.js'
import { digestOf, fpOf } from './model.js'

hashes.sha512 = sha512

const enc = new TextEncoder()
const toHex = (bytes) => [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('')
const fromHex = (hex) => Uint8Array.from(hex.match(/.{2}/g), (b) => parseInt(b, 16))
const b64encode = (bytes) => {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}
const b64decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

export function randomPhrase() {
  return generateMnemonic(wordlist, 128)
}

export function isValidPhrase(phrase) {
  return validateMnemonic(String(phrase || '').trim(), wordlist)
}

export async function deriveIdentity(phrase) {
  phrase = String(phrase).trim()
  if (!validateMnemonic(phrase, wordlist)) throw new Error('invalid mnemonic phrase')
  const seed = await mnemonicToSeed(phrase)

  const edPriv = sha256(new Uint8Array([...seed, ...enc.encode('keyslots-ed25519-v1')]))
  const pub = getPublicKey(edPriv)
  const pubKeyHex = toHex(pub)

  const pqSeed = sha512(new Uint8Array([...seed, ...enc.encode('keyslots-slh-dsa-128f-v1')])).slice(0, 48)
  const { publicKey: pqPub, secretKey: pqPriv } = slh_dsa_sha2_128f.keygen(pqSeed)
  const pqPubHex = toHex(pqPub)

  const fingerprint = fpOf(pubKeyHex, pqPubHex)

  const keyMaterial = await crypto.subtle.importKey(
    'raw', new Uint8Array(seed).slice(0, 32), 'PBKDF2', false, ['deriveKey'])
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('keyslots-private-v1'), iterations: 120000, hash: 'SHA-256' },
    keyMaterial, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])

  return {
    phrase, fingerprint, pubKeyHex, pqPubHex, edPriv, pqPriv, aesKey,
    signRecord: (record) => signRecord(record, edPriv, pubKeyHex, pqPubHex, pqPriv),
    signPqDigest: (digestBytes) => b64encode(slh_dsa_sha2_128f.sign(digestBytes, pqPriv)),
  }
}


export function signRecord(record, edPriv, pubKeyHex, pqPubHex, pqPriv = null) {
  const d = digestOf(record)
  const data = sign(d, edPriv)
  record.sig = { pub: pubKeyHex, pqPub: pqPubHex, data: toHex(data) }
  if (pqPriv) {
    Object.defineProperty(record, '_pqSig', {
      value: b64encode(slh_dsa_sha2_128f.sign(d, pqPriv)),
      enumerable: false,
      configurable: true,
      writable: true,
    })
  }
  return record
}

export function verifyRecord(record) {
  try {
    if (!record?.sig?.pub || !record?.sig?.pqPub || !record?.sig?.data) return false
    if (!/^[0-9a-f]{64}$/.test(record.sig.pub) || !/^[0-9a-f]{64}$/.test(record.sig.pqPub)) return false
    return verify(fromHex(record.sig.data), digestOf(record), fromHex(record.sig.pub))
  } catch {
    return false
  }
}

export function verifyRecordBy(record, pubKeyHex, pqPubHex) {
  if (!record?.sig?.pub || record.sig.pub !== pubKeyHex) return false
  if (pqPubHex && record.sig.pqPub !== pqPubHex) return false
  return verifyRecord(record)
}

export function verifyDigest(digestHexStr, sigHex, pubKeyHex) {
  try {
    return verify(fromHex(sigHex), fromHex(digestHexStr), fromHex(pubKeyHex))
  } catch {
    return false
  }
}

export function verifyPqDigest(digestHexStr, pqSigB64, pqPubHex) {
  try {
    if (typeof pqSigB64 !== 'string' || typeof pqPubHex !== 'string' || !/^[0-9a-f]{64}$/.test(pqPubHex)) return false
    const sig = b64decode(pqSigB64)
    if (sig.length !== 17088) return false
    return slh_dsa_sha2_128f.verify(sig, fromHex(digestHexStr), fromHex(pqPubHex))
  } catch {
    return false
  }
}


export async function sealRecord(record, aesKey, mode = 'plain') {
  if (mode === 'plain') return { enc: 'plain', payload: JSON.stringify(record) }
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce }, aesKey, enc.encode(JSON.stringify(record)))
  return {
    enc: 'aes',
    nonce: toHex(new Uint8Array(nonce)),
    payload: toHex(new Uint8Array(ct)),
  }
}

export async function openRecord(envelope, aesKey) {
  if (envelope.enc === 'plain') return JSON.parse(envelope.payload)
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromHex(envelope.nonce) }, aesKey, fromHex(envelope.payload))
  return JSON.parse(new TextDecoder().decode(pt))
}
