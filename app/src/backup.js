
export const BACKUP_KIND = 'keyslots-backup'
export const BACKUP_VERSION = 1
export const BACKUP_ENC = 'aes-pbkdf2'

const _enc = new TextEncoder()
const _toHex = (bytes) => [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('')
const _fromHex = (hex) => Uint8Array.from(String(hex).match(/.{2}/g), (b) => parseInt(b, 16))
const _b64encode = (bytes) => {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}
const _b64decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

async function deriveBackupKey(passphrase, saltBytes, iterations = 120000) {
  const km = await crypto.subtle.importKey('raw', _enc.encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    km, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function encryptBackup(backupObj, passphrase) {
  const pass = String(passphrase || '')
  if (!pass) throw new Error('passphrase is required')
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const iter = 120000
  const key = await deriveBackupKey(pass, salt, iter)
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce }, key, _enc.encode(JSON.stringify(backupObj)))
  return {
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    enc: BACKUP_ENC,
    kdf: { iter, salt: _toHex(salt) },
    nonce: _toHex(nonce),
    payload: _b64encode(new Uint8Array(ct)),
  }
}

export function isEncryptedBackup(text) {
  try {
    const obj = JSON.parse(text)
    return !!(obj && typeof obj === 'object' && obj.kind === BACKUP_KIND && obj.enc === BACKUP_ENC)
  } catch { return false }
}

export async function decryptBackup(text, passphrase) {
  let obj
  try { obj = JSON.parse(text) } catch { throw new Error('not a JSON file') }
  if (!obj || typeof obj !== 'object') throw new Error('not a backup object')
  if (obj.kind !== BACKUP_KIND) throw new Error(`not a keyslots backup (kind: ${JSON.stringify(obj.kind ?? null)})`)
  if (typeof obj.version !== 'number' || obj.version > BACKUP_VERSION) {
    throw new Error(`unsupported backup version ${obj.version} (this app reads ≤ ${BACKUP_VERSION})`)
  }
  if (obj.enc !== BACKUP_ENC) throw new Error(`unsupported backup encryption ${JSON.stringify(obj.enc ?? null)}`)
  const iter = Number(obj.kdf && obj.kdf.iter) || 120000
  if (iter < 10000 || iter > 2000000) throw new Error('invalid backup KDF parameters')
  const saltHex = String((obj.kdf && obj.kdf.salt) || '')
  const nonceHex = String(obj.nonce || '')
  if (!/^[0-9a-f]{32}$/.test(saltHex) || !/^[0-9a-f]{24}$/.test(nonceHex) || typeof obj.payload !== 'string') {
    throw new Error('corrupted encrypted backup header')
  }
  const key = await deriveBackupKey(String(passphrase || ''), _fromHex(saltHex), iter)
  let pt
  try {
    pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: _fromHex(nonceHex) }, key, _b64decode(obj.payload))
  } catch {
    throw new Error('wrong passphrase or corrupted backup file')
  }
  return parseBackup(new TextDecoder().decode(pt))
}

export function buildBackup({ identity, records, inits }) {
  return {
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    exportedTs: Date.now(),
    phrase: identity.phrase,
    fingerprint: identity.fingerprint,
    records: records.map((r) => JSON.parse(JSON.stringify(r))),
    inits: Object.fromEntries([...inits.entries()].map(([h, i]) => [h, JSON.parse(JSON.stringify(i))])),
  }
}

export function parseBackup(text) {
  let obj
  try { obj = JSON.parse(text) } catch { throw new Error('not a JSON file') }
  if (!obj || typeof obj !== 'object') throw new Error('not a backup object')
  if (obj.kind !== BACKUP_KIND) throw new Error(`not a keyslots backup (kind: ${JSON.stringify(obj.kind ?? null)})`)
  if (typeof obj.version !== 'number' || obj.version > BACKUP_VERSION) {
    throw new Error(`unsupported backup version ${obj.version} (this app reads ≤ ${BACKUP_VERSION})`)
  }
  if (typeof obj.phrase !== 'string' || !obj.phrase.trim()) throw new Error('the backup has no seed phrase')
  if (!Array.isArray(obj.records)) throw new Error('the backup has no records list')
  const inits = obj.inits && typeof obj.inits === 'object' ? obj.inits : {}
  return { phrase: obj.phrase.trim(), records: obj.records, inits }
}

export function mergeBackup(local, backup) {
  const out = { added: 0, updated: 0, unchanged: 0, skipped: 0 }
  const byHash = new Map(local.map((r) => [r && r.hash, r]))
  for (const rec of backup) {
    if (!rec || typeof rec !== 'object' || typeof rec.hash !== 'string' || !rec.type) { out.skipped++; continue }
    const cur = byHash.get(rec.hash)
    if (!cur) { byHash.set(rec.hash, rec); out.added++; continue }
    const bts = Number(rec.updatedTs) || 0
    const cts = Number(cur.updatedTs) || 0
    if (bts > cts) { byHash.set(rec.hash, rec); out.updated++ }
    else if (bts === cts) { out.unchanged++ }
    else { out.unchanged++ }
  }
  return { records: [...byHash.values()], ...out }
}
