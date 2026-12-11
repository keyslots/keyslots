
import { startRelay } from '../relay/src/relay.mjs'
import {
  publishRecord, fetchLink, deleteLink, Room, roomName,
} from '../app/src/net.js'
import { deriveIdentity, randomPhrase } from '../app/src/identity.js'
import * as M from '../app/src/model.js'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const POW = 8

let failures = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !extra ? '' : `  [${extra}]`}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const dataDir = mkdtempSync(join(tmpdir(), 'ks-datadir-'))
let port
const rel = await startRelay({ port: 0, dataDir, powBits: POW })
port = rel.wss.address().port
const WS = `ws://127.0.0.1:${port}`

const seed = await deriveIdentity(randomPhrase())
const rec = {
  type: 'group', title: 'Compat Video', videoId: 'dQw4w9WgXcQ',
  segments: [{ start: 0, end: 30, name: 'intro' }],
  author: seed.fingerprint, createdTs: 1000, updatedTs: 1000,
}
M.mineRecord(rec, POW)
seed.signRecord(rec)
await publishRecord(WS, rec, rec)

const edit = JSON.parse(JSON.stringify(rec))
edit.segments.push({ start: 30, end: 60, name: 'outro' })
edit.updatedTs = 2000
M.mineRevision(edit, POW)
seed.signRecord(edit)
await publishRecord(WS, rec, edit)

let v = await fetchLink(WS, rec.hash)
check('node relay: revision served before deletion',
  v.state === 'verified' && v.record && v.record.segments.length === 2, v.state)

await deleteLink(WS, rec.hash, seed)

v = await fetchLink(WS, rec.hash)
check('node relay: link ends deleted', v.state === 'deleted', v.state)

const logs = readFileSync(join(dataDir, `_keyslots-${rec.hash}.ylog`), 'utf8').trim().split('\n')
check('node relay: .ylog written (append-only client updates)', logs.length >= 3, `${logs.length} lines`)

rel.wss.close()
await sleep(200)

const rustBin = process.argv[2]
  || process.env.RUST_BIN
  || join(here, 'target/release/keyslots-relay')
if (!existsSync(rustBin)) {
  console.log(`SKIP  rust binary not found at ${rustBin}`)
  console.log('      (build it: cargo build --release; this half runs automatically then)')
  rmSync(dataDir, { recursive: true, force: true })
  process.exit(failures ? 1 : 0)
}

const rustPortNum = 4640 + Math.floor(Math.random() * 100)
const child = spawn(rustBin, [], {
  env: {
    ...process.env,
    KEYSLOTS_RELAY_PORT: String(rustPortNum),
    KEYSLOTS_RELAY_DATA: dataDir,
    KEYSLOTS_RELAY_POW_BITS: String(POW),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let rustLog = ''
child.stdout.on('data', (d) => (rustLog += d))
child.stderr.on('data', (d) => (rustLog += d))
const rustWS = `ws://127.0.0.1:${rustPortNum}`
const up = await new Promise((res) => {
  const t = setInterval(() => {
    if (/listening/.test(rustLog)) { clearInterval(t); res(true) }
  }, 100)
  setTimeout(() => { clearInterval(t); res(false) }, 5000)
})
try {
  check('rust relay: started on the node-written data directory', up, rustLog.slice(-200))
  if (up) {
    const rustPub = readFileSync(join(dataDir, 'identity.pub'), 'utf8').trim().split('\n')
    check('identity file: rust loaded the node-minted hybrid identity',
      rustPub[0] === rel.star.id.fp && rustPub[1] === rel.star.id.edPub && rustPub[2] === rel.star.id.pqPub,
      `${rustPub[0]} vs ${rel.star.id.fp}`)
    v = await fetchLink(rustWS, rec.hash)
    check('rust relay: replays the node .ylog (tombstone verdict + author)',
      v.state === 'deleted' && v.author === seed.fingerprint && !!v.tombstone, v.state)
    const room = new Room(rustWS, roomName(rec.hash))
    await room.connect()
    const cell = await room.get(rec.hash)
    room.close()
    check('rust relay: replayed cell holds init + edit revision + tombstone',
      !!cell && !!cell.init && cell.init.segments.length === 1
      && cell.revisions.length === 1
      && cell.revisions[0].record.segments.length === 2
      && cell.deleted,
      cell ? `init=${!!cell.init} revs=${cell.revisions.length} del=${cell.deleted}` : 'no cell')
    const logsAfter = readFileSync(join(dataDir, `_keyslots-${rec.hash}.ylog`), 'utf8').trim().split('\n')
    check('rust relay: .ylog still append-only (no rewrite)', logsAfter.length >= logs.length, `${logsAfter.length} lines`)
  }
} finally {
  child.kill('SIGTERM')
  await sleep(100)
  rmSync(dataDir, { recursive: true, force: true })
}

if (failures) {
  console.log(`\n${failures} DATADIR-COMPAT CHECK(S) FAILED`)
  process.exit(1)
}
console.log('\ndata directory round-tripped across implementations')
