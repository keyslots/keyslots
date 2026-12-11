import WebSocket from 'ws'
import { WebSocketServer } from 'ws'
import { mkdirSync, appendFileSync, readFileSync, existsSync, writeFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import net from 'node:net'
import * as Y from 'yjs'
import {
  verifySig, verifyHybridHeader, verifyHash, verifyRecord, fpOf, leadingZeroBits, deriveHash, digestHex, openObf,
} from './validate.mjs'
import { loadOrCreateIdentity, mineJoinCert, verifyJoinCert } from './identity.mjs'


function ip4toInt(ip) {
  return ip.split('.').reduce((acc, o) => ((acc << 8) | Number(o)) >>> 0, 0)
}
export function parseCidr(s) {
  const m = /^(.*?)(?:\/(\d+))?$/.exec(s.trim())
  if (!m || !m[1]) return null
  const host = m[1]
  const len = m[2] === undefined ? 32 : Number(m[2])
  if (net.isIP(host) !== 4 || !Number.isInteger(len) || len < 0 || len > 32) return null
  const mask = len === 0 ? 0 : (~0 << (32 - len)) >>> 0
  return { n: (ip4toInt(host) & mask) >>> 0, mask }
}
function isPrivateIp(host) {
  const v = net.isIP(host)
  if (v === 4) {
    const [a, b] = host.split('.').map(Number)
    return a === 0 || a === 127 || a === 10 || (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  }
  if (v === 6) {
    const h = host.toLowerCase()
    if (h.startsWith('::ffff:')) {
      const mapped = h.slice('::ffff:'.length)
      if (net.isIP(mapped) === 4) return isPrivateIp(mapped)
      return true
    }
    return h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') ||
      h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')
  }
  return false
}
function inTrustedCidrs(ip, cidrs) {
  if (net.isIP(ip) !== 4) return false
  const n = ip4toInt(ip)
  return cidrs.some((c) => c && ((n & c.mask) >>> 0) === c.n)
}
function dialGuard(base, trustedCidrs) {
  let u
  try { u = new URL(base) } catch { return 'bad url' }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return 'not ws(s)'
  if (u.username || u.password) return 'credentials in url'
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) return 'no host'
  if (host === 'localhost' || host.endsWith('.localhost')) return 'localhost'
  if (net.isIP(host) && isPrivateIp(host) && !inTrustedCidrs(host, trustedCidrs)) return 'private ip'
  return null
}


function parseRoomName(name) {
  let m = /^\/keyslots-private-([0-9a-f]{16})-([0-9a-f]{32})$/.exec(name)
  if (m) return { kind: 'private-link', fp: m[1], hash: m[2] }
  m = /^\/keyslots-private-([0-9a-f]{16})$/.exec(name)
  if (m) return { kind: 'private-index', fp: m[1] }
  m = /^\/keyslots-([0-9a-f]{32})$/.exec(name)
  if (m) return { kind: 'public', hash: m[1] }
  return null
}


async function validateIndex(indexStr, room, floor) {
  let env
  try { env = JSON.parse(indexStr) } catch { return 'index is not a valid envelope' }
  const hv = verifyHybridHeader(env && env.v)
  if (hv === 'missing') return 'index has no verification header'
  if (hv === 'invalid') return 'index signature is invalid'
  const v = env.v
  if (fpOf(v.pub, v.pqPub) !== room.fp) return 'write by a seed that does not own this room'
  if (leadingZeroBits(v.d) < floor) {
    return `index update needs >= ${floor} leading zero bits (proof of work)`
  }
  return null
}

async function validateInit(initStr, room, cfg, isKnown, hash, floor) {
  let env
  try { env = JSON.parse(initStr) } catch { return { reason: 'init is not a valid envelope' } }
  const hv = verifyHybridHeader(env && env.v)
  if (hv === 'missing') return { reason: 'init has no verification header' }
  if (hv === 'invalid') return { reason: 'init signature is invalid' }
  const v = env.v
  if (hash !== room.hash) return { reason: 'init does not address this room' }
  if (room.kind === 'private-link') {
    if (fpOf(v.pub, v.pqPub) !== room.fp) return { reason: 'write by a seed that does not own this room' }
    if (!isKnown && leadingZeroBits(hash) < floor) {
      return { reason: `new link needs >= ${floor} leading zero bits (proof of work)` }
    }
    return { reason: null, rec: null }
  }
  let rec
  try { rec = await openObf(env, hash) }
  catch { return { reason: 'init does not decrypt for this room' } }
  if (rec.hash !== hash) return { reason: 'init does not address this room' }
  if (!verifyHash(rec)) return { reason: 'init does not hash to its address' }
  if (!verifyRecord(rec) || fpOf(rec.sig.pub, rec.sig.pqPub) !== rec.author) {
    return { reason: 'init is not signed by the seed it names' }
  }
  if (v.d !== digestHex(rec) || v.pub !== rec.sig.pub || v.pqPub !== rec.sig.pqPub) {
    return { reason: 'init verification header does not match content' }
  }
  if (!isKnown && leadingZeroBits(hash) < floor) {
    return { reason: `new link needs >= ${floor} leading zero bits (proof of work)` }
  }
  return { reason: null, rec }
}

async function validateRev(revStr, key, room, author, hash, cfg, floor) {
  let env
  try { env = JSON.parse(revStr) } catch { return `revision ${key} is not an envelope` }
  const hv = verifyHybridHeader(env && env.v)
  if (hv === 'missing') return `revision ${key} has no verification header`
  if (hv === 'invalid') return `revision ${key} signature is invalid`
  const v = env.v
  if (room.kind === 'private-link') {
    if (fpOf(v.pub, v.pqPub) !== room.fp) return `revision ${key} is not by the room's seed`
    const m = /^r(\d+)\.([0-9a-f]{16})$/.exec(String(key || ''))
    if (!m) return `revision key ${key} is malformed (want r<updatedTs>.<fingerprint>)`
    if (m[2] !== room.fp) return `revision ${key} key fingerprint does not match the room's seed`
    return null
  }
  let rec
  try { rec = await openObf(env, hash) }
  catch { return `revision ${key} does not decrypt for this room` }
  if (rec.hash !== hash) return `revision ${key} does not address this link`
  if (!verifyRecord(rec) || fpOf(rec.sig.pub, rec.sig.pqPub) !== author) {
    return `revision ${key} is not signed by the link's author`
  }
  if (v.d !== digestHex(rec) || v.pub !== rec.sig.pub || v.pqPub !== rec.sig.pqPub) {
    return `revision ${key} verification header does not match content`
  }
  const m = /^r(\d+)\.([0-9a-f]{16})$/.exec(String(key || ''))
  if (!m) return `revision key ${key} is malformed (want r<updatedTs>.<fingerprint>)`
  if (m[2] !== fpOf(rec.sig.pub, rec.sig.pqPub)) return `revision ${key} key fingerprint does not match the signer`
  if (String(rec.updatedTs) !== m[1]) return `revision ${key} key timestamp does not match the record`
  if (!Number.isSafeInteger(rec.nonce) || rec.nonce < 0 || leadingZeroBits(deriveHash(rec)) < floor) {
    return `revision ${key} lacks its proof of work (>= ${floor} leading zero bits)`
  }
  return null
}

async function validateTombstone(delStr, room, author, hash) {
  let env
  try { env = JSON.parse(delStr) } catch { return 'tombstone is not a valid envelope' }
  const hv = verifyHybridHeader(env && env.v)
  if (hv === 'missing') return 'tombstone has no verification header'
  if (hv === 'invalid') return 'tombstone signature is invalid'
  const v = env.v
  if (room.kind === 'private-link') {
    if (fpOf(v.pub, v.pqPub) !== room.fp) return 'deletion by a seed that does not own this room'
    return null
  }
  let rec
  try { rec = await openObf(env, hash) }
  catch { return 'tombstone does not decrypt for this room' }
  if (rec.type !== 'tombstone') return 'not a tombstone record'
  if (rec.hash !== hash) return 'tombstone does not address this link'
  if (!verifyRecord(rec) || fpOf(rec.sig.pub, rec.sig.pqPub) !== author) {
    return 'tombstone is not signed by the link\'s author'
  }
  if (v.d !== digestHex(rec) || v.pub !== rec.sig.pub || v.pqPub !== rec.sig.pqPub) {
    return 'tombstone verification header does not match content'
  }
  return null
}

function mapsEqual(a, b) {
  const am = a instanceof Y.Map, bm = b instanceof Y.Map
  if (!am && !bm) return a === b
  if (am !== bm) return false
  if (a.size !== b.size) return false
  for (const key of a.keys()) if (b.get(key) !== a.get(key)) return false
  return true
}

function isStructural(reason) {
  return /is not a (valid )?envelope|no verification header|signature is invalid|verification header does not match|cell is not a map|cell has no init|rev is not a map|malformed update/.test(String(reason))
}

async function validateUpdate(r, updateBytes, cfg, floor) {
  const scratch = new Y.Doc()
  Y.applyUpdate(scratch, Y.encodeStateAsUpdate(r.doc))
  Y.applyUpdate(scratch, updateBytes)
  const oldRecs = r.doc.getMap('records')
  const newRecs = scratch.getMap('records')
  if (r.kind === 'private-index') {
    if (oldRecs.size === 0 && newRecs.size === 0) return null
    for (const k of newRecs.keys()) {
      if (k !== 'index') return `private index room only allows key "index"`
    }
    const oldIdx = oldRecs.get('index')
    const newIdx = newRecs.get('index')
    if (typeof oldIdx === 'string' && typeof newIdx !== 'string') return 'private index cannot be deleted'
    if (typeof newIdx !== 'string') return 'index is not a valid envelope'
    if (oldIdx !== newIdx) {
      const err = await validateIndex(newIdx, r, floor)
      if (err) return err
    }
    return null
  }
  if (newRecs.size > cfg.maxLinks) return `room exceeds ${cfg.maxLinks} links`

  for (const hash of oldRecs.keys()) {
    if (!newRecs.get(hash)) return `link ${hash}: cells are never deleted`
  }

  for (const hash of newRecs.keys()) {
    const newCell = newRecs.get(hash)
    if (!(newCell instanceof Y.Map)) return `link ${hash}: cell is not a map`
    const oldCell = oldRecs.get(hash)
    const isKnown = r.known.has(hash)
    const newInit = newCell.get('init')
    if (typeof newInit !== 'string') return `link ${hash}: cell has no init`

    let author
    const oldInit = oldCell && oldCell.get('init')
    if (typeof oldInit !== 'string') {
      const { reason, rec } = await validateInit(newInit, r, cfg, isKnown, hash, floor)
      if (reason) return `link ${hash}: ${reason}`
      author = r.kind === 'private-link' ? r.fp : (rec && rec.author)
    } else if (oldInit !== newInit) {
      return `link ${hash}: init is immutable (cannot overwrite initial payload)`
    } else {
      author = await authorFor(r, oldCell)
    }

    const oldDel = oldCell && oldCell.get('del')
    const newDel = newCell.get('del')
    if (typeof oldDel === 'string') {
      const unchanged = oldCell.get('init') === newInit && oldDel === newDel
        && mapsEqual(oldCell.get('rev'), newCell.get('rev'))
      if (!unchanged) return `link ${hash}: link is deleted (tombstone is final)`
      continue
    }
    if (typeof newDel === 'string') {
      const reason = await validateTombstone(newDel, r, author, hash)
      if (reason) return `link ${hash}: ${reason}`
    }

    const oldRev = oldCell && oldCell.get('rev')
    const newRev = newCell.get('rev')
    if (newRev != null && !(newRev instanceof Y.Map)) return `link ${hash}: rev is not a map`
    if (newRev instanceof Y.Map) {
      for (const key of newRev.keys()) {
        if (oldRev instanceof Y.Map && oldRev.has(key)) {
          if (oldRev.get(key) !== newRev.get(key)) {
            const newVal = newRev.get(key)
            let a, b
            try { a = JSON.parse(oldRev.get(key)); b = JSON.parse(newVal) } catch {
              return `link ${hash}: revision ${key} is not an envelope`
            }
            const hv = verifyHybridHeader(b && b.v)
            if (hv === 'missing') return `link ${hash}: revision ${key} has no verification header`
            if (hv === 'invalid') return `link ${hash}: revision ${key} signature is invalid`
            const bv = b.v
            const sameDigest = !!(a && a.v && a.v.d === bv.d)
            if (!sameDigest) {
              return { reason: `link ${hash}: revision ${key} is immutable (a stored value was replaced)`, noViolation: true }
            }
            if (r.kind === 'private-link') {
              return { reason: `link ${hash}: revision ${key} is immutable (a stored value was replaced)`, noViolation: true }
            }
            const revErr = await validateRev(newVal, key, r, author, hash, cfg, floor)
            if (revErr) return `link ${hash}: ${revErr}`
          }
          continue
        }
        const reason = await validateRev(newRev.get(key), key, r, author, hash, cfg, floor)
        if (reason) return `link ${hash}: ${reason}`
      }
      for (const key of oldRev instanceof Y.Map ? oldRev.keys() : []) {
        if (!newRev.has(key)) return `link ${hash}: revision ${key} was deleted`
      }
    } else if (oldRev instanceof Y.Map) {
      return `link ${hash}: revisions were deleted`
    }
  }
  return null
}

async function authorFor(r, oldCell) {
  if (r.kind === 'private-link' || r.kind === 'private-index') return r.fp
  const initStr = oldCell && oldCell.get('init')
  if (typeof initStr !== 'string') return ''
  try {
    const env = JSON.parse(initStr)
    const rec = await openObf(env, r.hash)
    return rec.author
  } catch { return '' }
}


class Star {
  constructor({ dataDir, powBits = 12, maxViolations = 20, windowMs = 600000,
    banMs = 86400000, maxLinks = 100000, powRaiseCap = 16, maxConnsPerIp = 64,
    joinBits = 22, joinLeaseMs = 3600000, joinTimeoutMs = 120000, maxPendingJoins = 8 }) {
    this.dataDir = dataDir
    this.cfg = { powBits, maxLinks, powRaiseCap, maxConnsPerIp, joinBits, joinLeaseMs, joinTimeoutMs, maxPendingJoins }
    this.violCfg = { maxViolations, windowMs, banMs }
    this.rooms = new Map()
    this.violations = new Map()
    this.powAbuse = new Map()
    this.banned = new Map()
    this.identityStanding = new Map()
    this.ipToIdentity = new Map()
    this.floorCache = new Map()
    this.connsPerIp = new Map()
    mkdirSync(this.dataDir, { recursive: true })
    this.id = loadOrCreateIdentity(this.dataDir)
    this._loadBans()
  }

  _pruneMaps() {
    const now = Date.now()
    for (const [k, v] of this.violations) if (v.until < now) this.violations.delete(k)
    for (const [k, v] of this.powAbuse) if (v.until < now) this.powAbuse.delete(k)
    for (const [k, v] of this.identityStanding) if (v.until < now) this.identityStanding.delete(k)
    for (const [k, until] of this.banned) if (until <= now) this.banned.delete(k)
    if (this.mesh) {
      for (const [k, ts] of this.mesh.failed) if (now - ts > 300000) this.mesh.failed.delete(k)
      for (const e of this.mesh.entries.values()) {
        if (this.mesh.configured.has(e.base)) continue
        if (e.control || e.rooms.size > 0 || e.severedUntil > now) continue
        if (now - (e.lastSeen || 0) < 3600000) continue
        this.mesh.entries.delete(e.base)
      }
    }
  }

  _banFile() { return join(this.dataDir, 'blocked.json') }
  _loadBans() {
    try {
      const now = Date.now()
      for (const [ip, until] of Object.entries(JSON.parse(readFileSync(this._banFile(), 'utf8')))) {
        if (until > now) this.banned.set(ip, until)
      }
    } catch { }
  }
  _saveBans() {
    const now = Date.now()
    const obj = {}
    for (const [ip, until] of this.banned) if (until > now) obj[ip] = until
    writeFileSync(this._banFile(), JSON.stringify(obj, null, 1))
  }

  roomFor(name) {
    if (!this.rooms.has(name)) {
      const meta = parseRoomName(name)
      const r = {
        ...meta,
        name,
        doc: new Y.Doc(),
        clients: new Set(),
        file: join(this.dataDir, `${name.replace(/[^a-zA-Z0-9_-]/g, '_')}.ylog`),
        known: new Set(),
        announced: false,
      }
      this._replay(r)
      r.doc.on('update', (update) => {
        appendFileSync(r.file, Buffer.from(update).toString('base64') + '\n')
      })
      this.rooms.set(name, r)
      if (r.known.size > 0 && this.mesh) {
        r.announced = true
        this.mesh.onNewRoom(name)
      }
    }
    return this.rooms.get(name)
  }

  _replay(r) {
    if (!existsSync(r.file)) return
    for (const line of readFileSync(r.file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      Y.applyUpdate(r.doc, Buffer.from(line.trim(), 'base64'))
    }
    for (const hash of r.doc.getMap('records').keys()) r.known.add(hash)
  }

  tryApply(r, updateBytes, ip = null, jid = null) {
    const run = async () => {
      const floor = jid ? this.floorFor(null, jid) : (ip ? this.floorFor(ip) : this.cfg.powBits)
      let reason, noViolation
      try { reason = await validateUpdate(r, updateBytes, this.cfg, floor) }
      catch (e) { reason = `malformed update (${e.message})` }
      if (reason && typeof reason === 'object') { noViolation = reason.noViolation; reason = reason.reason }
      if (reason) return { reason, changed: false, noViolation, structural: isStructural(reason) }
      const before = Y.encodeStateVector(r.doc)
      Y.applyUpdate(r.doc, updateBytes)
      const changed = Buffer.compare(before, Y.encodeStateVector(r.doc)) !== 0
      for (const hash of r.doc.getMap('records').keys()) r.known.add(hash)
      if (changed && !r.announced && r.known.size > 0 && this.mesh) {
        r.announced = true
        this.mesh.onNewRoom(r.name)
      }
      return { reason: null, changed }
    }
    const queued = (r._queue || Promise.resolve()).then(run, run)
    r._queue = queued.catch(() => {})
    return queued
  }

  recordViolation(ip) {
    if (ip && this.ipToIdentity.has(ip)) return false
    const { maxViolations, windowMs, banMs } = this.violCfg
    const now = Date.now()
    const v = this.violations.get(ip)
    if (!v || v.until < now) this.violations.set(ip, { n: 1, until: now + windowMs })
    else v.n++
    const entry = this.violations.get(ip)
    if (entry.n >= maxViolations && !this.banned.has(ip)) {
      this.banned.set(ip, now + banMs)
      this._saveBans()
      console.log(`[relay] BLOCKING ip ${ip} for ${Math.round(banMs / 3600000)}h (${entry.n} violations in window)`)
      return true
    }
    return false
  }

  floorFor(ip = null, jid = null) {
    const j = jid || (ip ? this.ipToIdentity.get(ip) : null)
    if (j) {
      const v = this.identityStanding.get(j)
      const n = (v && v.until > Date.now()) ? v.n : 0
      return this.cfg.powBits + Math.min(this.cfg.powRaiseCap, n)
    }
    const v = ip ? this.powAbuse.get(ip) : null
    const n = (v && v.until > Date.now()) ? v.n : 0
    return this.cfg.powBits + Math.min(this.cfg.powRaiseCap, n)
  }

  standingFor(jid) {
    const v = this.identityStanding.get(jid)
    const n = (v && v.until > Date.now()) ? v.n : 0
    return Math.min(this.cfg.powRaiseCap, n)
  }

  joinFloorFor(jid) {
    return this.cfg.joinBits + this.standingFor(jid)
  }

  recordIdentityViolation(jid) {
    const { windowMs } = this.violCfg
    const now = Date.now()
    const v = this.identityStanding.get(jid)
    if (!v || v.until < now) this.identityStanding.set(jid, { n: 1, until: now + windowMs })
    else v.n++
    return this.standingFor(jid)
  }

  recordContentViolation(ip) {
    if (ip && this.ipToIdentity.has(ip)) return this.floorFor(ip)
    const { windowMs } = this.violCfg
    const now = Date.now()
    const v = this.powAbuse.get(ip)
    if (!v || v.until < now) this.powAbuse.set(ip, { n: 1, until: now + windowMs })
    else v.n++
    return this.floorFor(ip)
  }

  isBanned(ip) {
    const until = this.banned.get(ip)
    return !!until && until > Date.now()
  }

  start({ port = 4500, host = '0.0.0.0', peers = [], meshBase = null,
    discover = false, maxPeers = 8, trustedCidrs = [],
    maxPayload = 262144, trustProxy = false }) {
    mkdirSync(this.dataDir, { recursive: true })
    const star = this
    this.cfg.maxPayload = maxPayload
    this.mesh = new Mesh(this, { peers, ownBase: meshBase, discover, maxPeers, trustedCidrs })
    const meshCap = Math.max(maxPayload * 8, 2 * 1024 * 1024)
    const wss = new WebSocketServer({ port, host, maxPayload: meshCap })
    this.wss = wss
    this._pruneTimer = setInterval(() => this._pruneMaps(), 60000)
    this._pruneTimer.unref()
    wss.on('connection', (ws, req) => {
      const xri = trustProxy ? String(req.headers['x-real-ip'] || '').trim() : ''
      const ip = (xri && net.isIP(xri)) ? xri : req.socket.remoteAddress
      ws.on('error', (e) => {
        if (/max payload/i.test(String((e && e.message) || e))) star.rejectWriter(ws, ip, 'message too large', 'parse')
      })
      if (star.isBanned(ip)) {
        ws.close(4403, 'blocked')
        return
      }
      const curConns = star.connsPerIp.get(ip) || 0
      if (curConns >= star.cfg.maxConnsPerIp && !star.ipToIdentity.has(ip)) {
        ws.close(4429, 'too many connections')
        return
      }
      star.connsPerIp.set(ip, curConns + 1)
      ws.on('close', () => {
        const n = (star.connsPerIp.get(ip) || 1) - 1
        if (n <= 0) star.connsPerIp.delete(ip)
        else star.connsPerIp.set(ip, n)
      })
      const name = new URL(req.url, 'http://x').pathname
      if (name === '/__mesh') { star.mesh.onControl(ws, ip); return }
      const meta = parseRoomName(name)
      if (!meta) { ws.close(4404, 'unknown room'); return }
      const r = star.roomFor(name)
      r.clients.add(ws)

      ws.send(JSON.stringify({ t: 'state', d: Buffer.from(Y.encodeStateAsUpdate(r.doc)).toString('base64'), pow: star.floorFor(ip) }))

      const peerJid = () => star.ipToIdentity.get(ip) || null
      ws.on('message', async (raw) => {
        if (raw.length > (star.ipToIdentity.has(ip) ? meshCap : maxPayload)) {
          ws.close(1009)
          star.rejectWriter(ws, ip, 'message too large', 'parse')
          return
        }
        let msg
        try { msg = JSON.parse(raw.toString()) } catch { star.rejectWriter(ws, ip, 'malformed message', 'parse'); return }

        if (msg.t !== 'hello' && msg.t !== 'update') return
        const update = Buffer.from(msg.d || '', 'base64')
        if (!update.length) {
          if (msg.t === 'update' && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'ack' }))
          return
        }
        if (process.env.KEYSLOTS_RELAY_DEBUG) {
          try {
            const sc = new Y.Doc()
            Y.applyUpdate(sc, update)
            const recs = sc.getMap('records')
            const keys = [...recs.keys()].map((h) => h.slice(0, 8) + ':' + (recs.get(h).get('rev') ? [...recs.get(h).get('rev').keys()].join(',') : 'norev')).join('|')
            console.log(`[relay-debug] ${msg.t} from ${ip} room=${name} size=${update.length} cells=[${keys}]`)
          } catch { }
        }
        const res = await star.tryApply(r, update, ip, peerJid())
        if (res.reason) {
          if (res.noViolation) {
            console.log(`[relay] refuse (no violation) from ${ip}: ${res.reason}`)
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'err', r: res.reason, pow: star.floorFor(ip, peerJid()) }))
          } else star.rejectWriter(ws, ip, res.reason, res.structural ? 'parse' : 'content')
          return
        }
        if (res.changed) star.broadcast(r, update, ws)
        if (msg.t === 'update' && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'ack' }))
      })
      ws.on('close', () => {
        r.clients.delete(ws)
        const inMesh = star.mesh && [...star.mesh.entries.values()].some((e) => e.rooms.has(name))
        if (r.clients.size === 0 && r.known.size === 0 && !inMesh && !existsSync(r.file)) {
          star.rooms.delete(name)
        }
      })
    })
    return new Promise((resolve) => wss.on('listening', () => resolve(wss)))
  }

  reject(ws, ip, reason, layer = 'parse') {
    console.log(`[relay] reject from ${ip}: ${reason}`)
    let pow = this.floorFor(ip)
    if (layer === 'content') pow = this.recordContentViolation(ip)
    const banned = layer === 'parse' ? this.recordViolation(ip) : false
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'err', r: reason, pow }))
    if (banned) ws.close(4403, 'blocked')
  }

  rejectWriter(ws, ip, reason, layer = 'parse') {
    const jid = this.ipToIdentity.get(ip) || null
    if (jid) return this.rejectPeer(ws, ip, jid, reason, layer)
    return this.reject(ws, ip, reason, layer)
  }

  rejectPeer(ws, ip, jid, reason, layer) {
    console.log(`[relay] reject from peer ${ip} (id ${jid.slice(0, 8)}…): ${reason}`)
    const standing = this.recordIdentityViolation(jid)
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'err', r: reason, pow: this.floorFor(null, jid) }))
    if (standing >= this.cfg.powRaiseCap) {
      const entry = this.mesh && this.mesh.entryByIp ? this.mesh.entryByIp.get(ip) : null
      if (entry && this.mesh) this.mesh.sever(entry, Date.now() + this.violCfg.windowMs)
    }
  }

  broadcast(r, updateBytes, except) {
    const msg = JSON.stringify({ t: 'update', d: Buffer.from(updateBytes).toString('base64') })
    for (const ws of r.clients) {
      if (ws !== except && ws.readyState === ws.OPEN) ws.send(msg)
    }
  }

  close() {
    if (this._pruneTimer) { clearInterval(this._pruneTimer); this._pruneTimer = null }
    if (this.mesh) this.mesh.stop()
    for (const r of this.rooms.values()) {
      for (const ws of r.clients) { try { ws.close() } catch { } }
    }
    if (this.wss) { try { this.wss.close() } catch { } }
  }
}


class MeshRoom {
  constructor(mesh, entry, name) {
    this.mesh = mesh
    this.entry = entry
    this.name = name
    this.ws = null
  }

  connect() {
    const star = this.mesh.star
    const local = star.roomFor(this.name)
    const ws = new WebSocket(`${this.entry.base}${this.name}`)
    this.ws = ws
    let stateSeen = false
    ws.on('error', () => {})
    ws.on('close', () => {
      local.clients.delete(ws)
      if (this.entry.rooms.get(this.name) === this) this.entry.rooms.delete(this.name)
    })
    ws.on('open', () => {
      local.clients.add(ws)
    })
    ws.on('message', async (data) => {
      let msg
      try { msg = JSON.parse(data.toString()) } catch { return }
      if (msg.t === 'ack') return
      if (msg.t === 'err') {
        console.log(`[mesh] ${this.entry.base} rejected our update to ${this.name}: ${msg.r}`)
        return
      }
      if (msg.t !== 'state' && msg.t !== 'update') return
      const bytes = Buffer.from(msg.d || '', 'base64')
      if (msg.t === 'state' && !stateSeen) {
        stateSeen = true
        const scratch = new Y.Doc()
        if (bytes.length) Y.applyUpdate(scratch, bytes)
        const delta = Y.encodeStateAsUpdate(local.doc, Y.encodeStateVector(scratch))
        scratch.destroy()
        if (delta.length) ws.send(JSON.stringify({ t: 'update', d: Buffer.from(delta).toString('base64') }))
      }
      if (!bytes.length) return
      const res = await star.tryApply(local, bytes, null, this.entry.jid)
      if (res.reason) { this.mesh.meshReject(this.entry, res.reason, ws, res.noViolation); return }
      if (!res.changed) return
      star.broadcast(local, bytes, ws)
    })
    return new Promise((resolve, reject) => {
      ws.on('open', resolve)
      ws.on('close', () => reject(new Error('mesh room connection closed before open')))
    })
  }
}

class Mesh {
  constructor(star, { peers = [], ownBase = null, discover = false, maxPeers = 8, trustedCidrs = [] }) {
    this.star = star
    this.ownBase = ownBase
    this.entries = new Map()
    this.controlEntries = new WeakMap()
    this.discover = discover
    this.maxPeers = maxPeers
    this.trustedCidrs = trustedCidrs
    this.failed = new Map()
    this.certCache = new Map()
    this._pendingJoins = new Set()
    this.entryByIp = new Map()
    this.configured = new Set(peers)
    for (const p of peers) this.dial(p, 0)
  }

  async certFor(aid, minFloor = 0, shouldStop) {
    const star = this.star
    const now = Date.now()
    const floor = Math.max(star.cfg.joinBits, minFloor | 0)
    const cached = this.certCache.get(aid)
    if (cached && cached.cert.exp > now + 60000 && leadingZeroBits(cached.digest) >= floor) return cached
    const c = await mineJoinCert({ id: star.id, aid, joinBits: floor, leaseMs: star.cfg.joinLeaseMs, shouldStop })
    if (c) this.certCache.set(aid, c)
    return c
  }

  entryFor(base) {
    if (!this.entries.has(base)) this.entries.set(base, { base, ip: null, control: null, rooms: new Map(), retry: 0, lastSeen: Date.now() })
    return this.entries.get(base)
  }

  isSevered(entry) { return entry.severedUntil > Date.now() }

  knownBases() {
    const out = []
    for (const e of this.entries.values()) if (!this.isSevered(e) && e.base !== this.ownBase) out.push(e.base)
    return out
  }

  activeCount() {
    let n = 0
    for (const e of this.entries.values()) if (!this.isSevered(e) && (e.control || e.rooms.size)) n++
    return n
  }

  considerGossip(bases) {
    if (!this.discover || !Array.isArray(bases)) return
    for (const base of bases) {
      if (typeof base !== 'string' || !/^wss?:\/\//.test(base)) continue
      if (this.ownBase && base === this.ownBase) continue
      if (this.entries.has(base)) continue
      const fail = this.failed.get(base)
      if (fail && Date.now() - fail < 60000) continue
      const why = dialGuard(base, this.trustedCidrs)
      if (why) {
        if (!this._gossipSkipped) this._gossipSkipped = new Set()
        if (this._gossipSkipped.size >= 1000) this._gossipSkipped = new Set()
        if (!this._gossipSkipped.has(base)) {
          this._gossipSkipped.add(base)
          console.log(`[mesh] not dialing gossiped base ${base}: ${why}`)
        }
        continue
      }
      if (this.activeCount() >= this.maxPeers) return
      this.dial(base, 0)
    }
  }

  dial(configuredBase, retry) {
    const mesh = this
    if (mesh._stopped) return
    if (retry === 0 && !mesh.configured.has(configuredBase)) {
      const why = dialGuard(configuredBase, mesh.trustedCidrs)
      if (why) {
        mesh.failed.set(configuredBase, Date.now())
        console.log(`[mesh] not dialing ${configuredBase}: ${why}`)
        return
      }
    }
    const entry = mesh.entryFor(configuredBase)
    entry.lastSeen = Date.now()
    if (mesh.isSevered(entry)) return
    const ws = new WebSocket(`${configuredBase}/__mesh`)
    let opened = false
    const announce = () => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'rooms', rs: [...mesh.star.rooms.keys()], b: mesh.ownBase || undefined, ps: mesh.knownBases() }))
    }
    const hiTimer = setTimeout(() => { if (!ws._meshJoined) { try { ws.close(4405, 'join timeout') } catch { } } }, mesh.star.cfg.joinTimeoutMs)
    ws.on('open', () => { opened = true })
    ws.on('message', async (data) => {
      let msg
      try { msg = JSON.parse(data.toString()) } catch { return }
      if (msg.t === 'hi' && typeof msg.id === 'string' && !ws._meshJoined) {
        if (!/^[0-9a-f]{16}$/.test(msg.id)) {
          try { ws.close(4405, 'incompatible peer') } catch { }
          return
        }
        ws._aid = msg.id
        entry.jid = msg.id
        ws._mineStop = { stopped: false }
        const c = await mesh.certFor(msg.id, mesh.star.floorCache.get(msg.id) || 0, () => ws._mineStop.stopped)
        if (!c || ws.readyState !== ws.OPEN) return
        ws.send(JSON.stringify({ t: 'join', cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }))
        return
      }
      if (msg.t === 'join-err' && typeof msg.pow === 'number' && !ws._reminted) {
        ws._reminted = true
        mesh.star.floorCache.set(ws._aid, msg.pow)
        ws._mineStop = { stopped: false }
        const c = await mesh.certFor(ws._aid, msg.pow, () => ws._mineStop.stopped)
        if (!c || ws.readyState !== ws.OPEN) return
        ws.send(JSON.stringify({ t: 'join', cert: c.cert, digest: c.digest, sig: c.sig, pqSig: c.pqSig }))
        return
      }
      if (msg.t === 'rooms' && Array.isArray(msg.rs)) {
        if (!ws._meshJoined) { ws._meshJoined = true; clearTimeout(hiTimer) }
        mesh.handleRooms(ws, configuredBase, msg)
        announce()
        return
      }
      if (!ws._meshJoined) return
      if (msg.t === 'room' && typeof msg.r === 'string') {
        const e = mesh.controlEntries.get(ws)
        if (e && e.base && parseRoomName(msg.r)) mesh.ensureRoom(e, msg.r)
      }
    })
    const iv = setInterval(() => { if (ws._meshJoined) announce() }, 5000)
    iv.unref()
    ws.on('close', () => {
      if (ws._mineStop) ws._mineStop.stopped = true
      clearInterval(iv)
      clearTimeout(hiTimer)
      if (!opened) mesh.failed.set(configuredBase, Date.now())
      if (entry.control === ws) entry.control = null
      if (mesh._stopped || mesh.isSevered(entry)) return
      if (mesh.entries.get(configuredBase) !== entry) return
      const delay = Math.min(30000, 1000 * 2 ** Math.min(retry, 5))
      setTimeout(() => mesh.dial(configuredBase, retry + 1), delay).unref()
    })
    ws.on('error', () => {})
  }

  handleRooms(controlWs, configuredBase, msg) {
    const announcedBase = (typeof msg.b === 'string' && /^wss?:\/\//.test(msg.b)) ? msg.b : null
    const safeAnnounced = announcedBase && (
      announcedBase === configuredBase ||
      (!dialGuard(announcedBase, this.trustedCidrs) && (this.discover || !!configuredBase))
    )
    const base = safeAnnounced ? announcedBase : (configuredBase || announcedBase)
    if (!base) return
    const entry = this.entryFor(base)
    entry.lastSeen = Date.now()
    entry.control = controlWs
    entry.canDial = !!(base === configuredBase ||
      (!dialGuard(base, this.trustedCidrs) && (this.discover || !!configuredBase)))
    this.controlEntries.set(controlWs, entry)
    if (configuredBase && safeAnnounced && base !== configuredBase) {
      const old = this.entries.get(configuredBase)
      if (old) old.control = null
      this.entries.delete(configuredBase)
      this.entries.set(base, entry)
      try { controlWs.close() } catch { }
      this.dial(base, 0)
    }
    if (entry.canDial) {
      for (const name of msg.rs) if (parseRoomName(name)) this.ensureRoom(entry, name)
    }
    this.considerGossip(msg.ps)
  }

  ensureRoom(entry, name) {
    if (entry.canDial === false) return
    if (entry.rooms.has(name) || !parseRoomName(name)) return
    const mr = new MeshRoom(this, entry, name)
    entry.rooms.set(name, mr)
    mr.connect().catch(() => { if (entry.rooms.get(name) === mr) entry.rooms.delete(name) })
  }

  onNewRoom(name) {
    for (const entry of this.entries.values()) {
      if (!entry.base) continue
      if (entry.control && entry.control.readyState === WebSocket.OPEN) {
        entry.control.send(JSON.stringify({ t: 'room', r: name }))
      }
      this.ensureRoom(entry, name)
    }
  }

  announce(ws) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'rooms', rs: [...this.star.rooms.keys()], b: this.ownBase || undefined, ps: this.knownBases() }))
  }

  onControl(ws, ip) {
    ws._meshServer = true
    ws._meshJoined = false
    if (this._pendingJoins.size >= this.star.cfg.maxPendingJoins) {
      try { ws.close(4405, 'join limit') } catch { }
      return
    }
    this._pendingJoins.add(ws)
    ws.send(JSON.stringify({ t: 'hi', id: this.star.id.fp }))
    const joinTimer = setTimeout(() => { try { ws.close(4405, 'join timeout') } catch { } }, this.star.cfg.joinTimeoutMs)
    const finish = (ok) => { clearTimeout(joinTimer); this._pendingJoins.delete(ws) }
    ws.on('message', (data) => {
      if (data.length > this.star.cfg.maxPayload) {
        try { ws.close(1009) } catch { }
        this.star.rejectWriter(ws, ip, 'message too large', 'parse')
        return
      }
      let msg
      try { msg = JSON.parse(data.toString()) } catch { return }
      if (msg.t === 'join') {
        const jid = (msg.cert && typeof msg.cert.fp === 'string') ? msg.cert.fp : ''
        const floor = jid ? this.star.joinFloorFor(jid) : this.star.cfg.joinBits
        const why = verifyJoinCert(msg, this.star.id.fp, floor)
        if (why && why.powOnly && !ws._reminted) {
          ws._reminted = true
          ws.send(JSON.stringify({ t: 'join-err', r: `join cert needs >= ${floor} proof-of-work bits`, pow: floor }))
          return
        }
        if (why) {
          const reason = (typeof why === 'string') ? why : `join cert needs >= ${floor} proof-of-work bits`
          console.log(`[mesh] join refused (${ip || 'unknown'}): ${reason}`)
          finish(false)
          try { ws.close(4404, reason) } catch { }
          return
        }
        finish(true)
        ws._meshJoined = true
        if (ip && jid) this.star.ipToIdentity.set(ip, jid)
        this.announce(ws)
        return
      }
      if (!ws._meshJoined) return
      if (msg.t === 'rooms' && Array.isArray(msg.rs)) {
        this.handleRooms(ws, null, msg)
        const entry = this.controlEntries.get(ws)
        if (entry && ip) {
          entry.ip = ip
          entry.jid = this.star.ipToIdentity.get(ip) || entry.jid
          this.entryByIp.set(ip, entry)
        }
        this.announce(ws)
      } else if (msg.t === 'room' && typeof msg.r === 'string') {
        const entry = this.controlEntries.get(ws)
        if (entry && entry.base && parseRoomName(msg.r)) this.ensureRoom(entry, msg.r)
      }
    })
    ws.on('close', () => {
      clearTimeout(joinTimer)
      this._pendingJoins.delete(ws)
      if (ip && this.star.ipToIdentity.get(ip)) {
        const entry = this.entryByIp.get(ip)
        if (entry && entry.control === ws) this.entryByIp.delete(ip)
        this.star.ipToIdentity.delete(ip)
      }
    })
  }

  meshReject(entry, reason, ws, noViolation = false) {
    if (noViolation) {
      console.log(`[mesh] refuse (no violation) from peer ${entry.base}: ${reason}`)
      return
    }
    const jid = entry.jid
    console.log(`[mesh] reject from peer ${entry.base}${jid ? ` (id ${jid.slice(0, 8)}…)` : ''}: ${reason}`)
    if (jid) {
      const standing = this.star.recordIdentityViolation(jid)
      if (standing >= this.star.cfg.powRaiseCap) this.sever(entry, Date.now() + this.star.violCfg.windowMs)
    } else {
      const ip = (ws && ws._socket && ws._socket.remoteAddress) || entry.ip
      if (ip && this.star.recordViolation(ip)) this.sever(entry)
    }
  }

  sever(entry, untilMs = 0) {
    entry.severedUntil = untilMs || Infinity
    if (entry.control) { try { entry.control.close(4403, 'blocked') } catch { } }
    for (const mr of entry.rooms.values()) { try { if (mr.ws) mr.ws.close() } catch { } }
    if (untilMs && untilMs > Date.now() && !this._stopped) {
      setTimeout(() => {
        if (entry.severedUntil <= Date.now() && !this._stopped) this.dial(entry.base, 0)
      }, untilMs - Date.now() + 100).unref()
    }
  }

  severAll() {
    for (const entry of this.entries.values()) this.sever(entry)
    this.entries.clear()
  }

  stop() {
    this._stopped = true
    this.severAll()
  }
}

export function startRelay(opts = {}) {
  const star = new Star(opts)
  return star.start(opts).then((wss) => { wss.star = star; return { wss, star } })
}

const isMain = (() => {
  if (!process.argv[1]) return false
  if (import.meta.url === pathToFileURL(process.argv[1]).href) return true
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href }
  catch { return false }
})()
if (isMain) {
  const port = Number(process.env.KEYSLOTS_RELAY_PORT || 4500)
  const host = process.env.KEYSLOTS_RELAY_HOST || '0.0.0.0'
  const dataDir = process.env.KEYSLOTS_RELAY_DATA || join(process.cwd(), 'data')
  const peers = (process.env.KEYSLOTS_RELAY_PEERS || '').split(',').map((s) => s.trim()).filter(Boolean)
  const meshBase = process.env.KEYSLOTS_RELAY_MESH_BASE || null
  const discover = process.env.KEYSLOTS_RELAY_MESH_DISCOVER === '1'
  const maxPeers = Number(process.env.KEYSLOTS_RELAY_MESH_MAX_PEERS || 8)
  const trustedCidrs = (process.env.KEYSLOTS_RELAY_MESH_TRUSTED_CIDRS || '')
    .split(',').map((s) => s.trim()).filter(Boolean).map(parseCidr).filter(Boolean)
  const star = new Star({
    dataDir,
    powBits: Number(process.env.KEYSLOTS_RELAY_POW_BITS || 12),
    powRaiseCap: Number(process.env.KEYSLOTS_RELAY_POW_RAISE_CAP || 16),
    maxViolations: Number(process.env.KEYSLOTS_RELAY_MAX_VIOLATIONS || 20),
    maxConnsPerIp: Number(process.env.KEYSLOTS_RELAY_MAX_CONNS_PER_IP || 64),
    windowMs: Number(process.env.KEYSLOTS_RELAY_WINDOW_MS || 600000),
    banMs: Number(process.env.KEYSLOTS_RELAY_BAN_MS || 86400000),
    joinBits: Number(process.env.KEYSLOTS_RELAY_JOIN_BITS || 22),
    joinLeaseMs: Number(process.env.KEYSLOTS_RELAY_JOIN_LEASE_MS || 3600000),
    joinTimeoutMs: Number(process.env.KEYSLOTS_RELAY_JOIN_TIMEOUT_MS || 120000),
    maxPendingJoins: Number(process.env.KEYSLOTS_RELAY_JOIN_MAX_PENDING || 8),
  })
  star.start({ port, host, peers, meshBase, discover, maxPeers, trustedCidrs,
    maxPayload: Number(process.env.KEYSLOTS_RELAY_MAX_PAYLOAD || 262144),
    trustProxy: process.env.KEYSLOTS_RELAY_TRUST_PROXY === '1' }).then(() => {
    console.log(`[relay] validating star listening on ws://${host}:${port} (data: ${dataDir}, pow: ${star.cfg.powBits} bits${process.env.KEYSLOTS_RELAY_TRUST_PROXY === '1' ? ', trust-proxy' : ''}${peers.length ? `, mesh: ${peers.length} peer(s)${discover ? ', discovery on' : ''}` : ''})`)
  })
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0))
}
