import * as Y from 'yjs'
import { openRecord, sealRecord, verifyRecord, verifyDigest, verifyPqDigest } from './identity.js'
import { verifyHash, fpOf, digestOf, digestHex, leadingZeroBits, newTombstone, POW_BITS } from './model.js'

const enc = new TextEncoder()
const b64encode = (bytes) => {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}
const b64decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

export const roomName = (hash) => `/keyslots-${hash}`
export const privateIndexRoomName = (fingerprint) => `/keyslots-private-${fingerprint}`
export const privateLinkRoomName = (fingerprint, hash) => `/keyslots-private-${fingerprint}-${hash}`
export const privateRoomName = privateIndexRoomName


async function obfuscationKey(hash) {
  const km = await crypto.subtle.importKey(
    'raw', enc.encode(`keyslots-obf-v1:${hash}`), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('keyslots-obf-salt'), iterations: 1500, hash: 'SHA-256' },
    km, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function sealPublic(record, hash, identity = null) {
  const key = await obfuscationKey(hash)
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, enc.encode(JSON.stringify(record)))
  return JSON.stringify({ enc: 'obf', nonce: b64encode(nonce), payload: b64encode(new Uint8Array(ct)), v: verHeader(record, identity) })
}

export async function openPublic(sealed, hash) {
  return openPublicEnv(typeof sealed === 'string' ? JSON.parse(sealed) : sealed, hash)
}

export async function openPublicEnv(env, hash) {
  if (env.enc !== 'obf') throw new Error(`unexpected envelope ${env.enc}`)
  const key = await obfuscationKey(hash)
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64decode(env.nonce) }, key, b64decode(env.payload))
  return JSON.parse(new TextDecoder().decode(pt))
}

export function verHeader(record, identity = null) {
  if (!record || !record.sig || !record.sig.pub || !record.sig.pqPub || !record.sig.data) return null
  const dBytes = digestOf(record)
  const d = digestHex(record)
  let pqSig = record._pqSig || null
  if (!pqSig && identity && typeof identity.signPqDigest === 'function') {
    pqSig = identity.signPqDigest(dBytes)
  }
  if (!pqSig) return null
  return { d, sig: record.sig.data, pub: record.sig.pub, pqPub: record.sig.pqPub, pqSig }
}

function checkHeader(env, record) {
  if (!env || !env.v) return false
  const v = env.v
  if (!v.d || !v.sig || !v.pub || !v.pqPub || !v.pqSig) return false
  if (!record || !record.sig) return false
  if (v.d !== digestHex(record) || v.pub !== record.sig.pub || v.pqPub !== record.sig.pqPub) return false
  if (!verifyDigest(v.d, v.sig, v.pub)) return false
  return verifyPqDigest(v.d, v.pqSig, v.pqPub)
}


export function shareLink(hash) {
  const base = (typeof location !== 'undefined' ? location.origin + location.pathname : '')
  return `${base}?l=${hash}`
}

export function parseShareLink(input) {
  const s = String(input || '').trim()
  if (!s) return null
  if (/^[0-9a-f]{32}$/i.test(s)) return s.toLowerCase()
  for (const part of s.split(/[?#&]/)) {
    const [k, v] = part.split('=')
    if (k === 'l' && v && /^[0-9a-f]{32}$/i.test(v)) return v.toLowerCase()
  }
  return null
}


export function verifyLink(link, linkHash) {
  if (!link) return { state: 'missing' }
  const { init } = link
  if (!init || init.hash !== linkHash || !verifyHash(init)) {
    return { state: 'broken', reason: 'the stored initial payload does not hash to this link id (damaged or forged)' }
  }
  if (!verifyRecord(init) || fpOf(init.sig.pub, init.sig.pqPub) !== init.author) {
    return { state: 'broken', reason: 'the initial payload is not signed by the seed it names' }
  }
  if (link.deleted) {
    return { state: 'deleted', hash: linkHash, author: init.author, tombstone: link.tombstone }
  }
  const author = init.author
  const byAuthor = link.revisions
    .filter((r) => r.record && r.record.hash === linkHash && verifyRecord(r.record) && fpOf(r.record.sig.pub, r.record.sig.pqPub) === author)
    .sort((a, b) => a.record.updatedTs - b.record.updatedTs)
  const record = byAuthor.length ? byAuthor[byAuthor.length - 1].record : init
  const foreign = link.revisions.filter((r) => r.record && r.record.hash === linkHash && verifyRecord(r.record) && fpOf(r.record.sig.pub, r.record.sig.pqPub) !== author)
  const newestForeign = !record || foreign.some((r) => r.record.updatedTs > record.updatedTs)
  return {
    state: newestForeign ? 'hijacked' : 'verified',
    author,
    init,
    record,
    foreignRevisions: foreign.length > 0,
  }
}


export class Room {
  constructor(wsBase, name, { kind = 'public', aesKey = null, fingerprint = null, identity = null, onPow = null } = {}) {
    this.wsBase = wsBase.replace(/\/$/, '')
    this.name = name
    this.kind = kind
    this.identity = identity
    this.aesKey = aesKey || (identity && identity.aesKey) || null
    this.fingerprint = fingerprint || (identity && identity.fingerprint) || null
    this.doc = new Y.Doc()
    this.records = this.doc.getMap('records')
    this._sentSV = new Uint8Array()
    this.ws = null
    this.connected = false
    this.powFloor = null
    this._onPow = onPow
    this._stateReceived = false
    this._waiters = []
    this._ackWaiters = []
  }

  _notify() {
    for (const w of this._waiters.splice(0)) w()
  }

  _pow(n) {
    if (typeof n !== 'number') return
    if (this.powFloor === n) return
    this.powFloor = n
    if (this._onPow) { try { this._onPow(n) } catch { } }
  }

  _markSent() {
    this._sentSV = Y.encodeStateVector(this.doc)
  }

  async _probeStatus() {
    try {
      const u = new URL(this.wsBase)
      const wantProto = location.protocol === 'https:' ? 'wss:' : 'ws:'
      if (u.protocol !== wantProto || u.host !== location.host) return null
      const proto = u.protocol === 'wss:' ? 'https:' : 'http:'
      const path = u.pathname === '/' ? '' : (u.pathname.endsWith('/') ? u.pathname : u.pathname + '/')
      const probeUrl = new URL(`${proto}//${u.host}${path}${path ? this.name.replace(/^\//, '') : this.name}`)
      const res = await fetch(probeUrl, { method: 'GET', cache: 'no-store' })
      return res.status
    } catch { return null }
  }

  static _probeNote(probe) {
    if (probe === null || probe === undefined) return ''
    if (probe === 426) return '; probe: relay reachable, the WebSocket upgrade itself failed'
    if (probe >= 500) return `; probe: HTTP ${probe} — relay down or unreachable from the proxy`
    if (probe === 404) return '; probe: HTTP 404 — no relay location at this path'
    if (probe === 403) return '; probe: HTTP 403 — blocked at the proxy'
    return `; probe: HTTP ${probe}`
  }

  async connect() {
    const probe = (typeof location === 'undefined') ? null : await this._probeStatus()
    const note = Room._probeNote(probe)
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`${this.wsBase}${this.name}`)
      this.ws.onopen = () => {
        const state = Y.encodeStateAsUpdate(this.doc)
        if (state.length) this._send({ t: 'hello', d: b64encode(state) })
        this.connected = true
        resolve()
      }
      this.ws.onmessage = (evt) => {
        let msg
        try { msg = JSON.parse(evt.data) } catch { return }
        if (msg.t === 'ack') { for (const w of this._ackWaiters.splice(0)) w(null); return }
        if (msg.t === 'err') {
          this._pow(msg.pow)
          for (const w of this._ackWaiters.splice(0)) w(new Error(msg.r || 'rejected by relay'))
          return
        }
        const update = b64decode(msg.d || '')
        if (!update.length) return
        if (msg.t === 'state' || msg.t === 'update') {
          Y.applyUpdate(this.doc, update, 'remote')
          if (msg.t === 'state') {
            this._pow(msg.pow)
            this._stateReceived = true
            this._notify()
          }
          this._markSent()
        }
      }
      this.ws.onerror = () => {
        setTimeout(() => reject(new Error('relay connection failed' + note)), 50)
      }
      this.ws.onclose = (ev) => {
        this.connected = false
        const code = ev && typeof ev.code === 'number' ? ev.code : 1006
        const reason = ev && ev.reason ? ': ' + ev.reason : ''
        reject(new Error(`relay connection failed (close ${code}${reason})${note}`))
      }
    })
  }

  _send(msg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg))
  }

  _waitAck(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for relay ack')), timeoutMs)
      this._ackWaiters.push((err) => { clearTimeout(timer); if (err) reject(err); else resolve() })
    })
  }

  async _open(sealedStr, hash) {
    const env = JSON.parse(sealedStr)
    const record = (this.kind === 'private' || this.kind === 'private-link' || this.kind === 'private-index')
      ? await openRecord(env, this.aesKey)
      : await openPublicEnv(env, hash)
    if (!checkHeader(env, record)) throw new Error('verification header does not match content')
    return record
  }

  hasInit(hash) {
    const cell = this.records.get(hash)
    return !!(cell && cell.get('init'))
  }

  async put(init, current, identity = null) {
    await this.waitForState()
    const id = identity || this.identity
    const isPriv = this.kind === 'private' || this.kind === 'private-link'
    const seal = async (rec) => isPriv
      ? JSON.stringify({ ...(await sealRecord(rec, this.aesKey, 'aes')), v: verHeader(rec, id) })
      : await sealPublic(rec, rec.hash, id)
    const sameAsInit = !current || digestHex(current) === digestHex(init)
    const existingCell = this.records.get(current.hash)
    const sealedInit = !existingCell ? await seal(init) : null
    const fp = verifyRecord(current) ? fpOf(current.sig.pub, current.sig.pqPub) : (current.author || '')
    const revKey = `r${current.updatedTs}.${fp}`
    let sealedCur = null
    if (!sameAsInit) {
      let skipRev = false
      if (existingCell) {
        const rev = existingCell.get('rev')
        if (rev && rev.has(revKey)) {
          try {
            const oldEnv = JSON.parse(rev.get(revKey))
            skipRev = !!(oldEnv && oldEnv.v && oldEnv.v.d === digestHex(current))
          } catch { skipRev = false }
        }
      }
      if (!skipRev) sealedCur = await seal(current)
    }
    this.doc.transact(() => {
      let cell = this.records.get(current.hash)
      if (!cell) {
        cell = new Y.Map()
        this.records.set(current.hash, cell)
        cell.set('init', sealedInit)
        const rev = new Y.Map()
        if (sealedCur) rev.set(revKey, sealedCur)
        cell.set('rev', rev)
      } else if (sealedCur) {
        const rev = cell.get('rev')
        rev.set(revKey, sealedCur)
      }
    })
    const update = Y.encodeStateAsUpdate(this.doc, this._sentSV)
    if (!update.length) return
    const acked = this._waitAck()
    this._send({ t: 'update', d: b64encode(update) })
    await acked
    this._markSent()
  }

  async get(hash) {
    await this.waitForState()
    const cell = this.records.get(hash)
    if (!cell) return null
    let init = null
    try { init = await this._open(cell.get('init'), hash) } catch { }
    if (!init) return null
    const revisions = []
    const rev = cell.get('rev')
    if (rev) {
      for (const key of rev.keys()) {
        let rec = null
        try { rec = await this._open(rev.get(key), hash) } catch { }
        if (rec) revisions.push({ key, record: rec })
      }
    }
    let deleted = false
    let tombstone = null
    const delStr = cell.get('del')
    if (typeof delStr === 'string') {
      try {
        const t = await this._open(delStr, hash)
        const byRightSeed = (this.kind === 'private' || this.kind === 'private-link')
          ? verifyRecord(t) && fpOf(t.sig.pub, t.sig.pqPub) === this.fingerprint
          : verifyRecord(t) && t.author && fpOf(t.sig.pub, t.sig.pqPub) === init.author
        if (byRightSeed) { deleted = true; tombstone = t }
      } catch { }
    }
    return { hash, init, revisions, deleted, tombstone }
  }

  async putTombstone(sealedStr, hash) {
    await this.waitForState()
    const cell = this.records.get(hash)
    if (!cell) throw new Error('the relay does not hold this link')
    this.doc.transact(() => cell.set('del', sealedStr))
    const update = Y.encodeStateAsUpdate(this.doc, this._sentSV)
    if (!update.length) return
    const acked = this._waitAck()
    this._send({ t: 'update', d: b64encode(update) })
    await acked
    this._markSent()
  }

  async getIndex() {
    await this.waitForState()
    const raw = this.records.get('index')
    if (typeof raw !== 'string') return {}
    try {
      const rec = await this._open(raw, '')
      if (!rec || rec.type !== 'index' || !rec.entries || typeof rec.entries !== 'object') return {}
      if (!verifyRecord(rec) || fpOf(rec.sig.pub, rec.sig.pqPub) !== this.fingerprint) return {}
      return rec.entries
    } catch { return {} }
  }

  async putIndex(entries, identity, minPow = POW_BITS) {
    await this.waitForState()
    const id = identity || this.identity
    const bits = Math.max(minPow, this.powFloor || 0)
    const rec = {
      type: 'index',
      entries,
      updatedTs: Date.now(),
      nonce: 0,
    }
    const cap = Math.pow(2, bits) * 16
    for (let n = 0; n < cap; n++) {
      rec.nonce = n
      if (leadingZeroBits(digestHex(rec)) >= bits) break
    }
    id.signRecord(rec)
    const sealed = JSON.stringify({ ...(await sealRecord(rec, this.aesKey, 'aes')), v: verHeader(rec, id) })
    this.doc.transact(() => this.records.set('index', sealed))
    const update = Y.encodeStateAsUpdate(this.doc, this._sentSV)
    if (!update.length) return
    const acked = this._waitAck()
    this._send({ t: 'update', d: b64encode(update) })
    await acked
    this._markSent()
  }

  async getAll() {
    await this.waitForState()
    const out = []
    for (const hash of this.records.keys()) out.push(await this.get(hash))
    return out.filter(Boolean)
  }

  waitForState(timeoutMs = 5000) {
    if (this._stateReceived) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for room state')), timeoutMs)
      this._waiters.push(() => { clearTimeout(timer); resolve() })
    })
  }

  close() {
    try { this.ws && this.ws.close() } catch { }
    this.doc.destroy()
  }
}


function mergeIndexEntries(remote, updates) {
  const merged = {}
  let changed = false
  for (const [h, e] of Object.entries(remote || {})) {
    if (/^[0-9a-f]{32}$/.test(h) && e && typeof e === 'object') {
      merged[h] = { ts: Number(e.ts) || 0, ...(e.del ? { del: true } : {}) }
    }
  }
  for (const [h, e] of Object.entries(updates || {})) {
    if (!/^[0-9a-f]{32}$/.test(h) || !e) continue
    const prev = merged[h]
    const ts = Number(e.ts) || 0
    const del = !!(e.del || (prev && prev.del))
    if (!prev || ts > prev.ts || (del && !prev.del)) {
      merged[h] = { ts: Math.max(ts, prev ? prev.ts : 0), ...(del ? { del: true } : {}) }
      changed = true
    }
  }
  return { merged, changed }
}

async function runBatched(items, fn, concurrency = 5) {
  const out = []
  for (let i = 0; i < items.length; i += concurrency) {
    const res = await Promise.allSettled(items.slice(i, i + concurrency).map(fn))
    for (const r of res) if (r.status === 'fulfilled' && r.value) out.push(r.value)
  }
  return out
}

export async function publishRecord(wsBase, init, current, onPow = null, identity = null) {
  const room = new Room(wsBase, roomName(current.hash), { onPow, identity })
  try {
    await room.connect()
    await room.put(init, current, identity)
  } finally {
    room.close()
  }
  return current
}

export async function fetchLink(wsBase, hash, onPow = null) {
  const room = new Room(wsBase, roomName(hash), { onPow })
  try {
    await room.connect()
    return verifyLink(await room.get(hash), hash)
  } finally {
    room.close()
  }
}

export async function putPrivateLink(wsBase, identity, init, current, onPow = null) {
  const room = new Room(wsBase, privateLinkRoomName(identity.fingerprint, current.hash),
    { kind: 'private-link', identity, onPow })
  try {
    await room.connect()
    await room.put(init, current, identity)
  } finally {
    room.close()
  }
  return current
}

export async function fetchPrivateLink(wsBase, identity, hash, onPow = null) {
  const room = new Room(wsBase, privateLinkRoomName(identity.fingerprint, hash),
    { kind: 'private-link', identity, onPow })
  try {
    await room.connect()
    return verifyLink(await room.get(hash), hash)
  } finally {
    room.close()
  }
}

export async function putPrivate(wsBase, identity, init, current, onPow = null) {
  return _putPrivate(wsBase, identity, init, current, onPow)
}

async function _putPrivate(wsBase, identity, init, current, onPow = null) {
  await putPrivateLink(wsBase, identity, init, current, onPow)
  const idxRoom = new Room(wsBase, privateIndexRoomName(identity.fingerprint),
    { kind: 'private-index', identity, onPow })
  try {
    await idxRoom.connect()
    const remote = await idxRoom.getIndex()
    const { merged, changed } = mergeIndexEntries(remote, {
      [current.hash]: { ts: current.updatedTs || 0 },
    })
    if (changed) await idxRoom.putIndex(merged, identity)
  } finally {
    idxRoom.close()
  }
  return current
}

export async function fetchPrivate(wsBase, identity, onPow = null) {
  const idxRoom = new Room(wsBase, privateIndexRoomName(identity.fingerprint),
    { kind: 'private-index', identity, onPow })
  let entries = {}
  try {
    await idxRoom.connect()
    entries = await idxRoom.getIndex()
  } finally {
    idxRoom.close()
  }
  const hashes = Object.keys(entries)
  return runBatched(hashes, (h) => fetchPrivateLink(wsBase, identity, h, onPow))
}

export async function deleteLink(wsBase, hash, identity) {
  const room = new Room(wsBase, roomName(hash), { identity })
  try {
    await room.connect()
    const cell = await room.get(hash)
    if (!cell) return 'missing'
    if (cell.deleted) return 'already-deleted'
    const rec = newTombstone(hash, identity.fingerprint)
    identity.signRecord(rec)
    await room.putTombstone(await sealPublic(rec, hash, identity), hash)
    return 'deleted'
  } finally {
    room.close()
  }
}

export async function deletePrivate(wsBase, identity, hash) {
  let state = 'missing'
  const room = new Room(wsBase, privateLinkRoomName(identity.fingerprint, hash),
    { kind: 'private-link', identity })
  try {
    await room.connect()
    const cell = await room.get(hash)
    if (!cell) state = 'missing'
    else if (cell.deleted) state = 'already-deleted'
    else {
      const rec = newTombstone(hash, identity.fingerprint)
      identity.signRecord(rec)
      const sealed = JSON.stringify({ ...(await sealRecord(rec, identity.aesKey, 'aes')), v: verHeader(rec, identity) })
      await room.putTombstone(sealed, hash)
      state = 'deleted'
    }
  } finally {
    room.close()
  }
  if (state === 'deleted' || state === 'already-deleted') {
    const idxRoom = new Room(wsBase, privateIndexRoomName(identity.fingerprint),
      { kind: 'private-index', identity })
    try {
      await idxRoom.connect()
      const remote = await idxRoom.getIndex()
      const { merged, changed } = mergeIndexEntries(remote, {
        [hash]: { ts: Date.now(), del: true },
      })
      if (changed) await idxRoom.putIndex(merged, identity)
    } finally {
      idxRoom.close()
    }
  }
  return state
}

export async function syncPrivate(wsBase, identity, links, onPow = null) {
  const idxRoom = new Room(wsBase, privateIndexRoomName(identity.fingerprint),
    { kind: 'private-index', identity, onPow })
  let remoteIdx = {}
  const localByHash = new Map(links.map((l) => [l.current.hash, l]))
  try {
    await idxRoom.connect()
    remoteIdx = await idxRoom.getIndex()

    const toFetch = []
    for (const [h, info] of Object.entries(remoteIdx)) {
      const loc = localByHash.get(h)
      if (!loc || info.del || (Number(info.ts) || 0) > (loc.current.updatedTs || 0)) {
        toFetch.push(h)
      }
    }
    const remote = await runBatched(toFetch, (h) => fetchPrivateLink(wsBase, identity, h, onPow))

    const idxUpdates = {}
    for (const { init, current } of links) {
      const rInfo = remoteIdx[current.hash]
      if (rInfo && rInfo.del) continue
      if (!rInfo || (current.updatedTs || 0) > (Number(rInfo.ts) || 0)) {
        await putPrivateLink(wsBase, identity, init, current, onPow)
        idxUpdates[current.hash] = { ts: current.updatedTs || 0 }
      }
    }
    const { merged, changed } = mergeIndexEntries(remoteIdx, idxUpdates)
    if (changed) await idxRoom.putIndex(merged, identity)
    return remote
  } finally {
    idxRoom.close()
  }
}


export function parseRelayList(input) {
  const seen = new Set()
  const out = []
  for (const raw of String(input || '').split(/[\s,]+/)) {
    const base = raw.trim().replace(/\/+$/, '')
    if (!base || seen.has(base)) continue
    seen.add(base)
    out.push(base)
  }
  return out
}

export async function fetchLinkAny(relays, hash) {
  const results = await Promise.allSettled(relays.map((b) => fetchLink(b, hash)))
  const errors = []
  let deleted = null
  let best = null
  let broken = null
  results.forEach((r, i) => {
    if (r.status === 'rejected') { errors.push(`${relays[i]}: ${r.reason && r.reason.message}`); return }
    const v = r.value
    if (v.state === 'deleted') { if (!deleted) deleted = v; return }
    if (v.record) {
      const ts = (x) => (x.record && x.record.updatedTs) || 0
      if (!best || ts(v) > ts(best)) best = v
    } else if (v.state === 'broken' && !broken) broken = v
  })
  if (deleted) return { ...deleted, tried: relays.length }
  if (best) return { ...best, tried: relays.length }
  if (broken) return { ...broken, tried: relays.length }
  return { state: 'missing', tried: relays.length, errors }
}

export async function putPrivateEverywhere(relays, identity, { init, current }) {
  const results = await Promise.allSettled(
    relays.map((b) => _putPrivate(b, identity, init, current)))
  const ok = results.filter((r) => r.status === 'fulfilled').length
  return { ok, total: relays.length }
}

export async function publishEverywhere(relays, init, current, identity = null) {
  const results = await Promise.allSettled(relays.map((b) => publishRecord(b, init, current, null, identity)))
  const ok = results.filter((r) => r.status === 'fulfilled').length
  const errors = results
    .filter((r) => r.status === 'rejected')
    .map((r) => (r.reason && r.reason.message) || String(r.reason))
  if (ok === 0) throw new Error(errors.join(' | '))
  return { ok, total: relays.length, errors }
}

export async function republishIfMissing(relays, init, current, identity = null) {
  let ok = 0, skipped = 0, floor = 0
  const errors = []
  const sink = (n) => { if (n > floor) floor = n }
  for (const base of relays) {
    try {
      const v = await fetchLink(base, current.hash, sink)
      if (v.state === 'deleted') { skipped++; continue }
      if (v.record && (v.record.updatedTs || 0) >= (current.updatedTs || 0)) { skipped++; continue }
      await publishRecord(base, init, current, sink, identity)
      ok++
    } catch (e) {
      errors.push(`${base}: ${e && e.message}`)
    }
  }
  return { ok, skipped, total: relays.length, errors, floor }
}

export async function syncPrivateEverywhere(relays, identity, links) {
  const remotes = []
  const errors = []
  let ok = 0, floor = 0
  const sink = (n) => { if (n > floor) floor = n }
  for (const base of relays) {
    try {
      const remote = await syncPrivate(base, identity, links, sink)
      remotes.push(...remote)
      ok++
    } catch (e) {
      errors.push(`${base}: ${e.message}`)
    }
  }
  return { remotes, ok, total: relays.length, errors, floor }
}

export async function deleteEverywhere(relays, hash, identity) {
  const results = await Promise.all(relays.map(async (b) => {
    const states = []
    try { states.push(await deleteLink(b, hash, identity)) } catch (e) { states.push(`public: ${e.message}`) }
    try { states.push(await deletePrivate(b, identity, hash)) } catch (e) { states.push(`private: ${e.message}`) }
    return states
  }))
  const ok = results.filter((states) =>
    states.some((s) => s === 'deleted' || s === 'already-deleted')).length
  if (ok === 0) {
    throw new Error(results.map((states) => states.join('; ')).join(' | '))
  }
  return { ok, total: relays.length }
}
