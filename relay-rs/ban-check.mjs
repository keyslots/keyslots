
import { startRelay } from '../relay/src/relay.mjs'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'

const MAX_VIOLATIONS = 20

let failures = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !extra ? '' : `  [${extra}]`}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const rustBin = process.argv[2] || process.env.RUST_BIN
let cleanup = async () => {}
let WS

if (rustBin && existsSync(rustBin)) {
  const port = 4720 + Math.floor(Math.random() * 100)
  const dataDir = mkdtempSync(join(tmpdir(), 'ks-ban-'))
  const child = spawn(rustBin, [], {
    env: {
      ...process.env,
      KEYSLOTS_RELAY_PORT: String(port),
      KEYSLOTS_RELAY_DATA: dataDir,
      KEYSLOTS_RELAY_MAX_VIOLATIONS: String(MAX_VIOLATIONS),
      KEYSLOTS_RELAY_WINDOW_MS: '3000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stderr.on('data', (d) => (log += d))
  child.stdout.on('data', (d) => (log += d))
  const up = await new Promise((res) => {
    const t = setInterval(() => {
      if (/listening/.test(log)) { clearInterval(t); res(true) }
    }, 100)
    setTimeout(() => { clearInterval(t); res(false) }, 5000)
  })
  if (!up) {
    console.log('FAIL  rust relay did not start:', log.slice(-300))
    child.kill('SIGTERM')
    process.exit(1)
  }
  WS = `ws://127.0.0.1:${port}`
  cleanup = async () => {
    child.kill('SIGTERM')
    await sleep(150)
    rmSync(dataDir, { recursive: true, force: true })
  }
  console.log(`(rust relay at ${WS})`)
} else {
  const dataDir = mkdtempSync(join(tmpdir(), 'ks-ban-'))
  const rel = await startRelay({ port: 0, dataDir, powBits: 12, maxViolations: MAX_VIOLATIONS, windowMs: 3000 })
  WS = `ws://127.0.0.1:${rel.wss.address().port}`
  cleanup = async () => { rel.wss.close(); await sleep(100); rmSync(dataDir, { recursive: true, force: true }) }
  console.log(`(in-process Node relay at ${WS})`)
}

try {
  {
    const { Room } = await import('../app/src/net.js')
    const M = await import('../app/src/model.js')
    const I = await import('../app/src/identity.js')
    const ident = await I.deriveIdentity(I.randomPhrase())
    const rec = M.newGroup({ title: 're-seal', videoId: 'x', author: ident.fingerprint })
    M.addSegment(rec, { start: 0, end: 10, name: 'a' })
    M.mineRecord(rec, 12)
    ident.signRecord(rec)
    const r1 = new Room(WS, `/keyslots-${rec.hash}`)
    await r1.connect()
    await r1.put(rec, rec)
    const rev1 = JSON.parse(JSON.stringify(rec))
    rev1.updatedTs = rec.updatedTs + 1
    M.mineRevision(rev1, 12)
    ident.signRecord(rev1)
    await r1.put(rec, rev1)
    const stored = (await r1.get(rec.hash)).revisions[0].record
    r1.close()
    const res = JSON.parse(JSON.stringify(rev1))
    let found = null
    for (let n = rev1.nonce + 1; n < rev1.nonce + 200000 && !found; n++) {
      res.nonce = n
      if (M.leadingZeroBits(M.deriveHash(res)) >= 12) found = n
    }
    check('a second valid nonce exists for the re-seal scenario', found !== null)
    ident.signRecord(res)
    let refused = 0
    const attempts = MAX_VIOLATIONS + 5
    for (let i = 0; i < attempts; i++) {
      const r2 = new Room(WS, `/keyslots-${rec.hash}`)
      await r2.connect()
      const link = await r2.get(rec.hash)
      let outcome = null
      try { await r2.put(link.init, res); outcome = 'ack' } catch (e) { outcome = e.message }
      r2.close()
      if (/immutable/.test(outcome || '')) refused++
    }
    check(`owner re-seals are refused politely (${refused}/${attempts} refused)`, refused === attempts)
    const r3 = new Room(WS, `/keyslots-${rec.hash}`)
    await r3.connect()
    const after = (await r3.get(rec.hash)).revisions[0].record
    r3.close()
    check('the stored revision was NOT replaced by the re-seals', after.nonce === stored.nonce)
    const stillOk = await new Promise((resolve) => {
      const ws = new WebSocket(`${WS}/keyslots-${rec.hash}`)
      ws.onmessage = () => { ws.close(); resolve(true) }
      ws.onclose = () => resolve(false)
      setTimeout(() => resolve(false), 2000)
    })
    check(`IP NOT banned after ${attempts} polite refuses`, !!stillOk)
    const r4 = new Room(WS, `/keyslots-${rec.hash}`)
    await r4.connect()
    await r4.waitForState()
    check('polite refuses do not raise the floor (state.pow stays base)', r4.powFloor === 12, `pow=${r4.powFloor}`)
    r4.close()
  }

  {
    const { Room } = await import('../app/src/net.js')
    const M = await import('../app/src/model.js')
    const I = await import('../app/src/identity.js')
    const BASE = 12
    const ident = await I.deriveIdentity(I.randomPhrase())
    const rec = M.newGroup({ title: 'floor', videoId: 'x', author: ident.fingerprint })
    M.addSegment(rec, { start: 0, end: 9, name: 'a' })
    M.mineRecord(rec, BASE - 4)
    ident.signRecord(rec)
    const room = new Room(WS, `/keyslots-${rec.hash}`)
    await room.connect()
    await room.waitForState()
    check('a fresh connection is told the base floor (state.pow)', room.powFloor === BASE, `pow=${room.powFloor}`)
    for (const want of [BASE + 1, BASE + 2, BASE + 3]) {
      let err = null
      try { await room.put(rec, rec) } catch (e) { err = e }
      check(`an under-floored write is refused and the floor rises to ${want}`,
        !!err && /proof of work/.test(err.message) && room.powFloor === want,
        `pow=${room.powFloor} err=${err && err.message}`)
    }
    const room2 = new Room(WS, `/keyslots-${rec.hash}`)
    await room2.connect()
    await room2.waitForState()
    check('the raised floor is announced on the next connection (state.pow)',
      room2.powFloor === BASE + 3, `pow=${room2.powFloor}`)
    check('…and the IP is NOT banned for content offences', room2.connected)
    const hi = M.newGroup({ title: 'raised', videoId: 'x', author: ident.fingerprint })
    M.addSegment(hi, { start: 0, end: 9, name: 'a' })
    M.mineRecord(hi, BASE + 3)
    ident.signRecord(hi)
    const room3 = new Room(WS, `/keyslots-${hi.hash}`)
    await room3.connect()
    await room3.put(hi, hi)
    check('a link mined to the raised floor is accepted', true)
    await sleep(3500)
    const room4 = new Room(WS, `/keyslots-${rec.hash}`)
    await room4.connect()
    await room4.waitForState()
    check('the floor decays back to base after the window', room4.powFloor === BASE, `pow=${room4.powFloor}`)
    room.close(); room2.close(); room3.close(); room4.close()
  }

  const closeCode = await new Promise((resolve) => {
    const ws = new WebSocket(`${WS}/keyslots-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`)
    let n = 0
    ws.onclose = (e) => resolve({ code: e.code, sent: n })
    ws.onopen = () => {
      const iv = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) { clearInterval(iv); return }
        ws.send('this is not json')
        n++
        if (n > 40) { clearInterval(iv); ws.close() }
      }, 20)
    }
  })
  check(
    `IP banned after ${MAX_VIOLATIONS} violations (close 4403)`,
    closeCode.code === 4403 && closeCode.sent >= MAX_VIOLATIONS,
    `close=${closeCode.code} after ${closeCode.sent} violations`,
  )

  await sleep(200)
  const refused = await new Promise((resolve) => {
    const ws = new WebSocket(`${WS}/keyslots-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`)
    let gotState = false
    ws.onmessage = () => { gotState = true }
    ws.onclose = (e) => resolve({ code: e.code, gotState })
    ws.onopen = () => {}
    setTimeout(() => { if (!ws.closed) ws.close(); }, 2000)
  })
  check('banned IP refused at connect time (4403, no state)',
    refused.code === 4403 && !refused.gotState,
    `close=${refused.code} state=${refused.gotState}`,
)
} finally {
  await cleanup()
}

if (failures) {
  console.log(`\n${failures} BAN-CHECK(S) FAILED against ${WS}`)
  process.exit(1)
}
console.log('\nIP defence works as specified')
