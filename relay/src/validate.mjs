
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { verify as edVerify, hashes } from '@noble/ed25519'
import { slh_dsa_sha2_128f } from '@noble/post-quantum/slh-dsa.js'

hashes.sha512 = sha512

const enc = new TextEncoder()
const toHex = (bytes) => [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('')
const fromHex = (hex) => {
  const s = String(hex || '')
  if (!/^[0-9a-f]+$/i.test(s) || (s.length & 1)) return new Uint8Array(0)
  return Uint8Array.from(s.match(/.{2}/g), (b) => parseInt(b, 16))
}


export function canonicalize(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalize(value[k]))
      .join(',') + '}'
  }
  return JSON.stringify(value)
}

export function deriveHash(record) {
  const { hash, sig, ...rest } = record
  return toHex(sha256(enc.encode(canonicalize(rest)))).slice(0, 32)
}

export function verifyHash(record) {
  return !!record && typeof record.hash === 'string' && record.hash === deriveHash(record)
}

export function fpOf(pubHex, pqPubHex) {
  const p = fromHex(pubHex)
  const q = fromHex(pqPubHex)
  if (p.length !== 32 || q.length !== 32) return ''
  const both = new Uint8Array(64)
  both.set(p, 0)
  both.set(q, 32)
  return toHex(sha256(both)).slice(0, 16)
}

export function digestOf(record) {
  const { sig, ...rest } = record
  return sha256(enc.encode(canonicalize(rest)))
}
export const digestHex = (record) => toHex(digestOf(record))

export function leadingZeroBits(hex) {
  let n = 0
  for (const c of String(hex)) {
    const v = parseInt(c, 16)
    if (Number.isNaN(v)) break
    if (v === 0) { n += 4; continue }
    n += (v & 8) ? 0 : 1
    n += (v & 4) ? 0 : 1
    n += (v & 2) ? 0 : 1
    n += (v & 1) ? 0 : 1
    break
  }
  return n
}


export function verifySig(digestHexStr, sigHex, pubHex) {
  try {
    const d = fromHex(digestHexStr), s = fromHex(sigHex), p = fromHex(pubHex)
    if (d.length !== 32 || s.length !== 64 || p.length !== 32) return false
    return edVerify(s, d, p)
  } catch {
    return false
  }
}

export function verifyPqSig(digestHexStr, pqSigB64, pqPubHex) {
  try {
    if (typeof pqSigB64 !== 'string' || typeof pqPubHex !== 'string' || !/^[0-9a-f]{64}$/.test(pqPubHex)) return false
    const d = fromHex(digestHexStr)
    const p = fromHex(pqPubHex)
    const sig = b64decode(pqSigB64)
    if (d.length !== 32 || p.length !== 32 || sig.length !== 17088) return false
    return slh_dsa_sha2_128f.verify(sig, d, p)
  } catch {
    return false
  }
}

export function verifyHybridHeader(v) {
  if (!v || !v.d || !v.sig || !v.pub || !v.pqPub || !v.pqSig) return 'missing'
  if (!verifySig(v.d, v.sig, v.pub)) return 'invalid'
  if (!verifyPqSig(v.d, v.pqSig, v.pqPub)) return 'invalid'
  return null
}

export function verifyRecord(record) {
  const sig = record && record.sig
  if (!sig || !sig.pub || !sig.pqPub || !sig.data) return false
  if (!/^[0-9a-f]{64}$/.test(sig.pub) || !/^[0-9a-f]{64}$/.test(sig.pqPub)) return false
  return verifySig(digestHex(record), sig.data, sig.pub)
}


const b64encode = (bytes) => Buffer.from(bytes).toString('base64')
const b64decode = (b64) => new Uint8Array(Buffer.from(b64, 'base64'))

async function obfuscationKey(hash) {
  const km = await crypto.subtle.importKey(
    'raw', enc.encode(`keyslots-obf-v1:${hash}`), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('keyslots-obf-salt'), iterations: 1500, hash: 'SHA-256' },
    km, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function openObf(env, hash) {
  if (!env || env.enc !== 'obf') throw new Error('not an obf envelope')
  const key = await obfuscationKey(hash)
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(env.nonce) }, key, b64decode(env.payload))
  return JSON.parse(new TextDecoder().decode(pt))
}
