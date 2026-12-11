
import { sha256 } from '@noble/hashes/sha2.js'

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
  return toHex(sha256(new TextEncoder().encode(canonicalize(rest)))).slice(0, 32)
}

export function verifyHash(record) {
  return !!record && typeof record.hash === 'string' && record.hash === deriveHash(record)
}

export function finalizeRecord(record) {
  if (record.v == null) record.v = 1
  record.hash = deriveHash(record)
  return record
}

export function recordVersion(r) {
  const v = Number(r && r.v)
  return Number.isInteger(v) && v >= 1 ? v : 1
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

export const POW_BITS = 12


export function leadingZeroBits(hex) {
  let n = 0
  for (const c of String(hex)) {
    const v = parseInt(c, 16)
    if (v === 0) { n += 4; continue }
    n += (v & 8) ? 0 : 1
    n += (v & 4) ? 0 : 1
    n += (v & 2) ? 0 : 1
    n += (v & 1) ? 0 : 1
    break
  }
  return n
}

export function newTombstone(hash, author) {
  const now = Date.now()
  return { hash, type: 'tombstone', author, createdTs: now, updatedTs: now }
}

export function mineRecord(record, bits) {
  const cap = Math.pow(2, bits) * 16
  for (let n = 0; n < cap; n++) {
    record.nonce = n
    record.hash = deriveHash(record)
    if (leadingZeroBits(record.hash) >= bits) return record
  }
  throw new Error(`mining failed after ${cap} tries`)
}

export function mineRevision(record, bits) {
  const cap = Math.pow(2, bits) * 16
  for (let n = 0; n < cap; n++) {
    record.nonce = n
    if (leadingZeroBits(deriveHash(record)) >= bits) return record
  }
  throw new Error(`mining failed after ${cap} tries`)
}

export function verifyRevisionPoW(record, bits) {
  return !!record && typeof record.nonce === 'number' &&
    leadingZeroBits(deriveHash(record)) >= bits
}

export function digestOf(record) {
  const { sig, ...rest } = record
  return sha256(new TextEncoder().encode(canonicalize(rest)))
}
export const digestHex = (record) => toHex(digestOf(record))

export function prefixOfHash(hash, depth) {
  if (depth <= 0) return 0
  const hexDigits = Math.ceil(depth / 4)
  const value = parseInt(hash.slice(0, hexDigits), 16)
  return value >> (4 * hexDigits - depth)
}


export function newGroup({ title = '', videoId = '', author = '' } = {}) {
  const now = Date.now()
  const r = { type: 'group', title, videoId, segments: [], author, createdTs: now, updatedTs: now }
  return finalizeRecord(r)
}

export function addSegment(group, seg) {
  group.segments.push({
    start: Number(seg.start) || 0,
    end: Number(seg.end) || 0,
    name: seg.name || `segment ${group.segments.length + 1}`,
  })
  group.updatedTs = Date.now()
  return group
}

export function removeSegment(group, index) {
  group.segments.splice(index, 1)
  group.updatedTs = Date.now()
  return group
}


export function newStory({ title = '', author = '' } = {}) {
  const now = Date.now()
  const r = { type: 'story', title, items: [], author, createdTs: now, updatedTs: now }
  return finalizeRecord(r)
}

export function clipItem({ videoId, start, end, label }) {
  return {
    videoId,
    start: Number(start) || 0,
    end: Number(end) || 0,
    label: label || `clip ${fmtTime(Number(start) || 0)}–${fmtTime(Number(end) || 0)}`,
  }
}

export function segmentItem(group, index) {
  const s = group.segments[index]
  if (!s) throw new Error(`segment ${index} not found in group ${group.hash}`)
  return {
    videoId: group.videoId,
    start: s.start,
    end: s.end,
    label: s.name,
    from: { group: group.hash, segment: index },
  }
}

export function addItem(story, item) {
  story.items.push(item)
  story.updatedTs = Date.now()
  return story
}

export function removeItem(story, index) {
  story.items.splice(index, 1)
  story.updatedTs = Date.now()
  return story
}

export function moveItem(story, from, to) {
  if (to < 0 || to >= story.items.length) return story
  const [it] = story.items.splice(from, 1)
  story.items.splice(to, 0, it)
  story.updatedTs = Date.now()
  return story
}

export function toVideoLayers(record) {
  if (!record) return { title: '', videos: [] }
  const title = record.title || ''
  if (record.type === 'group') {
    return { title, videos: [{ videoId: record.videoId || '', title,
      segments: (record.segments || []).map((s) => ({ start: s.start, end: s.end, label: s.name || '', locked: !!s.locked })) }] }
  }
  if (record.type === 'story') {
    const byId = {}, order = []
    for (const it of record.items || []) {
      const vid = it.videoId || ''
      if (!byId[vid]) { byId[vid] = { videoId: vid, title: '', segments: [] }; order.push(vid) }
      byId[vid].segments.push({ start: it.start, end: it.end, label: it.label || '', locked: !!it.locked })
    }
    return { title, videos: order.map((vid) => byId[vid]) }
  }
  return { title, videos: [] }
}

const _num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)

export function applyDraftToRecord(record, draft) {
  const vids = (draft.videos || [])
    .map((v) => ({ videoId: videoIdFromInput(v.videoId),
      segments: (v.segments || []).map((s) => ({ start: _num(s.start), end: _num(s.end), label: s.label || '' })) }))
    .filter((v) => v.videoId && v.segments.length)
  record.title = (draft.title || '').trim()
  if (vids.length === 1) {
    record.type = 'group'
    record.videoId = vids[0].videoId
    record.segments = vids[0].segments.map((s) => ({ start: s.start, end: s.end, name: s.label }))
    delete record.items
  } else {
    record.type = 'story'
    record.items = []
    for (const v of vids) for (const s of v.segments) record.items.push({ videoId: v.videoId, start: s.start, end: s.end, label: s.label })
    delete record.videoId
    delete record.segments
  }
  record.updatedTs = Date.now()
  if (!record.hash) finalizeRecord(record)
  return vids.length
}


export function resolvePlayList(record) {
  if (!record) return []
  if (record.type === 'group') {
    return record.segments.map((s) => ({ videoId: record.videoId, start: s.start, end: s.end, label: s.name }))
  }
  if (record.type === 'story') {
    return record.items.map((it) => ({ videoId: it.videoId, start: it.start, end: it.end, label: it.label }))
  }
  return []
}

export function totalDuration(record) {
  return resolvePlayList(record).reduce((n, c) => n + Math.max(0, c.end - c.start), 0)
}

export const isGroup = (r) => r?.type === 'group'
export const isStory = (r) => r?.type === 'story'


export function fmtTime(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function videoIdFromInput(input) {
  if (!input) return ''
  const s = String(input).trim()
  if (/^[A-Za-z0-9_-]{6,20}$/.test(s)) return s
  try {
    const u = new URL(s.startsWith('http') ? s : `https://${s}`)
    if (u.hostname.includes('youtu.be')) return u.pathname.slice(1).split('/')[0]
    if (u.searchParams.get('v')) return u.searchParams.get('v')
    const m = u.pathname.match(/\/(embed|shorts|v)\/([A-Za-z0-9_-]{6,20})/)
    if (m) return m[2]
  } catch { }
  return ''
}
