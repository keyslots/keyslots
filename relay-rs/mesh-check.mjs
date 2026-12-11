
import { spawn } from 'node:child_process'
import { startRelay, parseCidr } from '../relay/src/relay.mjs'
import { publishRecord, fetchLink, deleteLink, Room, roomName } from '../app/src/net.js'
import { deriveIdentity, randomPhrase } from '../app/src/identity.js'
import * as M from '../app/src/model.js'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = join(HERE, 'target', 'release', 'keyslots-relay')
const POW = 8
const PORTS = { rust1: 4801, node: 4802, rust2: 4803, rust3: 4804, rust4: 4805 }
const WS = (p) => `ws://127.0.0.1:${p}`

let failures = 0
const consoleLines = []
const origLog = console.log
console.log = (...a) => { consoleLines.push(a.join(' ')); origLog(...a) }
const check = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function startRust(port, dataDir, peers, { discover = false, trusted = false, meshBase = false } = {}) {
  const env = {
    ...process.env,
    KEYSLOTS_RELAY_PORT: String(port),
    KEYSLOTS_RELAY_DATA: dataDir,
    KEYSLOTS_RELAY_POW_BITS: String(POW),
    KEYSLOTS_RELAY_JOIN_BITS: '6',
    KEYSLOTS_RELAY_MAX_VIOLATIONS: '20',
    KEYSLOTS_RELAY_WINDOW_MS: '600000',
    KEYSLOTS_RELAY_BAN_MS: '86400000',
  }
  if (peers) env.KEYSLOTS_RELAY_PEERS = peers
  if (discover) env.KEYSLOTS_RELAY_MESH_DISCOVER = '1'
  if (trusted) env.KEYSLOTS_RELAY_MESH_TRUSTED_CIDRS = '127.0.0.0/8'
  if (meshBase) env.KEYSLOTS_RELAY_MESH_BASE = WS(meshBase)
  const p = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  p.stdout.on('data', (d) => { log += d })
  p.stderr.on('data', (d) => { log += d })
  return { p, get log() { return log } }
}

async function until(fn, ms = 20000) {
  const t0 = Date.now()
  for (;;) {
    let v
    try { v = await fn() } catch { v = null }
    if (v) return v
    if (Date.now() - t0 > ms) return null
    await sleep(250)
  }
}

const logLines = (d) =>
  readdirSync(d).filter((f) => f.endsWith('.ylog'))
    .map((f) => readFileSync(join(d, f), 'utf8').split('\n').filter(Boolean).length)
    .reduce((a, b) => a + b, 0)

const seedA = await deriveIdentity(randomPhrase())
const mk = (title, vid, ts, type = 'group') => {
  const r = type === 'story'
    ? { type, title, items: [{ videoId: vid, start: 0, end: 5, label: 'x' }], author: seedA.fingerprint, createdTs: ts, updatedTs: ts }
    : { type, title, videoId: vid, segments: [{ start: 0, end: 30, name: 'a' }], author: seedA.fingerprint, createdTs: ts, updatedTs: ts }
  M.mineRecord(r, POW)
  seedA.signRecord(r)
  return r
}
const rec1 = mk('Mesh One', 'm001', 100)
const rec2 = mk('Mesh Two', 'm002', 200)
const rec3 = mk('Mesh Three', 'm003', 300)
const rec5 = mk('Mesh Five', 'm005', 500)
const rec6 = mk('Mesh Six', 'm006', 600)

const rust1Dir = mkdtempSync(join(tmpdir(), 'ks-mesh-rs-'))
const nodeDir = mkdtempSync(join(tmpdir(), 'ks-mesh-node-'))
const rust2Dir = mkdtempSync(join(tmpdir(), 'ks-mesh-rs2-'))
const rust3Dir = mkdtempSync(join(tmpdir(), 'ks-mesh-rs3-'))
const rust4Dir = mkdtempSync(join(tmpdir(), 'ks-mesh-rs4-'))
const rust1 = startRust(PORTS.rust1, rust1Dir, null, { meshBase: PORTS.rust1 })
const nodeRelay = await startRelay({ port: PORTS.node, dataDir: nodeDir, powBits: POW, joinBits: 6, maxViolations: 20, windowMs: 600000, banMs: 86400000, peers: [WS(PORTS.rust1)], discover: true, maxPeers: 8, trustedCidrs: [parseCidr('127.0.0.0/8')], meshBase: WS(PORTS.node) })
const rust3 = startRust(PORTS.rust3, rust3Dir, WS(PORTS.node), { discover: true, trusted: true, meshBase: PORTS.rust3 })
const rust4 = startRust(PORTS.rust4, rust4Dir, WS(PORTS.node), { discover: true, meshBase: PORTS.rust4 })

try {
  const ctl = await until(() => {
    const e = nodeRelay.star.mesh.entries.values().next().value
    return e && e.control && e.control.readyState === e.control.OPEN
  })
  check('node has an open control connection to the rust relay', !!ctl)

  await publishRecord(WS(PORTS.node), rec1, rec1)
  const v1rs = await until(async () => {
    const v = await fetchLink(WS(PORTS.rust1), rec1.hash)
    return v && v.state === 'verified' ? v : null
  })
  check('a link published on Node is verified on Rust', !!v1rs && v1rs.record.title === 'Mesh One')

  await publishRecord(WS(PORTS.rust1), rec2, rec2)
  const v2node = await until(async () => {
    const v = await fetchLink(WS(PORTS.node), rec2.hash)
    return v && v.state === 'verified' ? v : null
  })
  check('a link published on Rust is verified on Node', !!v2node && v2node.record.title === 'Mesh Two')

  const cN = new Room(WS(PORTS.node), roomName(rec1.hash))
  await cN.connect(); await cN.waitForState()
  const rev = JSON.parse(JSON.stringify(rec1))
  rev.segments.push({ start: 30, end: 60, name: 'c' })
  rev.updatedTs = 900
  M.mineRevision(rev, POW)
  seedA.signRecord(rev)
  await cN.put(rec1, rev)
  cN.close()
  const revRs = await until(async () => {
    const v = await fetchLink(WS(PORTS.rust1), rec1.hash)
    return v && v.state === 'verified' && v.record.updatedTs === 900 ? v : null
  })
  check('a revision on Node is served by Rust', !!revRs && revRs.record.segments.length === 2)

  const delRes = await deleteLink(WS(PORTS.node), rec2.hash, seedA)
  const delRs = await until(async () => {
    const v = await fetchLink(WS(PORTS.rust1), rec2.hash)
    return v && v.state === 'deleted' ? v : null
  })
  check('a deletion on Node is final on Rust', delRes === 'deleted' && !!delRs && !delRs.record)

  await sleep(1000)
  const n1 = logLines(nodeDir) + logLines(rust1Dir)
  await sleep(3000)
  const n2 = logLines(nodeDir) + logLines(rust1Dir)
  check(`logs stable on both relays while idling (${n1} -> ${n2} lines)`, n2 === n1 && n1 > 0)

  const rust2 = startRust(PORTS.rust2, rust2Dir, WS(PORTS.node))
  const fresh = await until(async () => {
    const v = await fetchLink(WS(PORTS.rust2), rec1.hash)
    return v && v.state === 'verified' && v.record.updatedTs === 900 ? v : null
  })
  check('a fresh Rust relay restores the full history from Node', !!fresh && fresh.record.segments.length === 2)
  const freshDel = await until(async () => {
    const v = await fetchLink(WS(PORTS.rust2), rec2.hash)
    return v && v.state === 'deleted' ? v : null
  })
  check('a fresh Rust relay restores the tombstone', !!freshDel)
  rust2.p.kill()

  await publishRecord(WS(PORTS.node), rec3, rec3)
  const v3rs = await until(async () => {
    const v = await fetchLink(WS(PORTS.rust1), rec3.hash)
    return v && v.state === 'verified' ? v : null
  })
  check('the mesh keeps replicating new rooms', !!v3rs)

  const r3boot = await until(async () => {
    const v = await fetchLink(WS(PORTS.rust3), rec3.hash)
    return v && v.state === 'verified' ? v : null
  })
  check('Rust3 (which knows only the Node relay) is bootstrapped through it', !!r3boot)
  nodeRelay.star.mesh.stop()
  nodeRelay.wss.close()
  await publishRecord(WS(PORTS.rust1), rec5, rec5)
  const v5r3 = await until(async () => {
    const v = await fetchLink(WS(PORTS.rust3), rec5.hash)
    return v && v.state === 'verified' ? v : null
  }, 30000)
  check('discovery (Rust parses Node gossip): with the Node relay DEAD, a link published on the Rust relay reaches Rust3 over the discovered direct link', !!v5r3)
  await publishRecord(WS(PORTS.rust3), rec6, rec6)
  const v6rs1 = await until(async () => {
    const v = await fetchLink(WS(PORTS.rust1), rec6.hash)
    return v && v.state === 'verified' ? v : null
  }, 30000)
  check('the discovered link is bidirectional: a link published on Rust3 reaches the Rust relay', !!v6rs1)

  const guard = await until(() =>
    rust4.log.includes('not dialing gossiped base ws://127.0.0.1:4801') &&
    rust4.log.includes('private ip') ? true : null, 20000)
  check('the Rust SSRF guard refuses gossiped private bases without a trusted CIDR', !!guard)

  const nodeRejects = consoleLines.filter((l) => l.includes('rejected our update') || l.includes('reject from peer'))
  const rustRejects = [rust1, rust3, rust4].filter((r) => r.log.includes('reject from'))
  check(`no relay rejected a peer's update (duplicates are no-ops): node=${nodeRejects.length}, rust=${rustRejects.length} rejection(s)`, nodeRejects.length === 0 && rustRejects.length === 0)
} finally {
  rust1.p.kill()
  rust3.p.kill()
  rust4.p.kill()
  nodeRelay.wss.close()
  await sleep(300)
  for (const d of [rust1Dir, nodeDir, rust2Dir, rust3Dir, rust4Dir]) rmSync(d, { recursive: true, force: true })
}

if (failures) { console.log(`${failures} FAILURES`); process.exit(1) }
console.log('ALL PASS (cross-language mesh)')
process.exit(0)
