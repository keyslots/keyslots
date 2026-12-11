
import { sha256 } from '@noble/hashes/sha2.js'
import { sign, getPublicKey } from '@noble/ed25519'
import { slh_dsa_sha2_128f } from '@noble/post-quantum/slh-dsa.js'
import { canonicalize, leadingZeroBits, verifySig, verifyPqSig, fpOf } from './validate.mjs'
import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

const enc = new TextEncoder()
const toHex = (bytes) => Buffer.from(bytes).toString('hex')
const fromHex = (hex) => new Uint8Array(Buffer.from(String(hex), 'hex'))
const toB64 = (bytes) => Buffer.from(bytes).toString('base64')
const HEX16 = /^[0-9a-f]{16}$/
const HEX64 = /^[0-9a-f]{64}$/
const SECRET_LEN = 96

function makeIdentity(edPriv, slhPriv) {
  const edPub = toHex(getPublicKey(edPriv))
  const pqPub = toHex(slh_dsa_sha2_128f.getPublicKey(slhPriv))
  return {
    fp: fpOf(edPub, pqPub),
    edPub,
    pqPub,
    sign: (digestHex) => {
      const d = fromHex(digestHex)
      return { sig: toHex(sign(d, edPriv)), pqSig: toB64(slh_dsa_sha2_128f.sign(d, slhPriv)) }
    },
  }
}

export function loadOrCreateIdentity(dataDir) {
  const keyPath = join(dataDir, 'identity.key')
  const pubPath = join(dataDir, 'identity.pub')
  if (existsSync(keyPath) && existsSync(pubPath)) {
    const text = readFileSync(keyPath, 'utf8').trim()
    if (/^[0-9a-f]{192}$/i.test(text)) {
      const raw = fromHex(text)
      return makeIdentity(raw.slice(0, 32), raw.slice(32))
    }
  }
  const edPriv = randomBytes(32)
  const slhPriv = slh_dsa_sha2_128f.keygen().secretKey
  writeFileSync(keyPath, toHex(Buffer.concat([edPriv, slhPriv])), { mode: 0o600 })
  chmodSync(keyPath, 0o600)
  const id = makeIdentity(edPriv, slhPriv)
  writeFileSync(pubPath, `${id.fp}\n${id.edPub}\n${id.pqPub}\n`)
  return id
}

export async function mineJoinCert({ id, aid, joinBits, leaseMs = 3600000, shouldStop }) {
  const exp = Date.now() + leaseMs
  for (let nonce = 0; ; nonce++) {
    if (shouldStop && shouldStop()) return null
    const cert = { aid, exp, edPub: id.edPub, fp: id.fp, nonce, pqPub: id.pqPub }
    const digest = toHex(sha256(enc.encode(canonicalize(cert))))
    if (leadingZeroBits(digest) >= joinBits) {
      const { sig, pqSig } = id.sign(digest)
      return { cert, digest, sig, pqSig }
    }
    if ((nonce & 0x1fff) === 0 && nonce > 0) await new Promise((r) => setImmediate(r))
  }
}

export function verifyJoinCert(msg, myFp, joinBits) {
  const { cert, digest, sig, pqSig } = msg || {}
  if (!cert || typeof cert !== 'object') return 'join cert missing'
  if (typeof cert.fp !== 'string' || !HEX16.test(cert.fp)) return 'join cert fp invalid'
  if (typeof cert.edPub !== 'string' || !HEX64.test(cert.edPub)) return 'join cert edPub invalid'
  if (typeof cert.pqPub !== 'string' || !HEX64.test(cert.pqPub)) return 'join cert pqPub invalid'
  if (cert.aid !== myFp) return 'join cert is not for this relay'
  if (typeof cert.exp !== 'number' || !Number.isFinite(cert.exp) || cert.exp <= Date.now()) {
    return 'join cert expired'
  }
  if (typeof digest !== 'string' || !HEX64.test(digest)) return 'join digest invalid'
  if (typeof sig !== 'string' || typeof pqSig !== 'string') return 'join signature missing'
  if (toHex(sha256(enc.encode(canonicalize(cert)))) !== digest) return 'join digest does not match cert'
  if (fpOf(cert.edPub, cert.pqPub) !== cert.fp) return 'join cert fp does not match its keys'
  if (!verifySig(digest, sig, cert.edPub)) return 'join cert signature is invalid'
  if (!verifyPqSig(digest, pqSig, cert.pqPub)) return 'join cert pq signature is invalid'
  if (leadingZeroBits(digest) < joinBits) return { powOnly: true }
  return null
}
