import { chromium } from 'playwright-core'
import { startRelay } from '../../relay/src/relay.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { tmpdir } from 'node:os'
import { randomPhrase, deriveIdentity } from '../src/identity.js'

const APP_DIR = new URL('..', import.meta.url).pathname
const PORT_HTTP = 4896
const PORT_RELAY = 4897
const URL_A = `http://127.0.0.1:${PORT_HTTP}/`
const POW = 8
const CHROME = '/usr/bin/chromium'
const RELAY_LIST_FILE = join(tmpdir(), `ks-import-list-${Date.now()}.json`)
writeFileSync(RELAY_LIST_FILE, '[]')

let failures = 0
const T0 = Date.now()
const check = (name, cond, extra = '') => {
  const line = `${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !extra ? '' : `  [${extra}]`}`
  appendFileSync('/tmp/importtest.log', line + '\n'); console.log(line)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function eventually(fn, what, ms = 15000) {
  const t0 = Date.now()
  for (;;) {
    try { const v = await fn(); if (v) return v } catch { }
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for: ${what}`)
    await sleep(150)
  }
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const srv = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  if (p === '/relays.json') {
    try {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(readFileSync(RELAY_LIST_FILE))
    } catch { res.writeHead(404); res.end() }
    return
  }
  let file = join(APP_DIR, p === '/' ? 'index.html' : p)
  if (p === '/app.js') file = join(APP_DIR, 'dist', 'app.js')
  try {
    const d = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(d)
  } catch { res.writeHead(404); res.end() }
})
await new Promise((r) => srv.listen(PORT_HTTP, '127.0.0.1', r))
const RELAY_DATA = mkdtempSync(join(tmpdir(), 'ks-import-data-'))
let relay = await startRelay({ port: PORT_RELAY, dataDir: RELAY_DATA, powBits: POW })
const RELAY_WS = `ws://127.0.0.1:${PORT_RELAY}`
const stopRelay = async () => { await new Promise((r) => relay.wss.close(r)); relay = null }
const startRelayAgain = async () => { relay = await startRelay({ port: PORT_RELAY, dataDir: RELAY_DATA, powBits: POW }) }

const profileDirs = []
async function newBrowser() {
  const d = mkdtempSync(join(tmpdir(), 'ks-import-profile-'))
  profileDirs.push(d)
  return chromium.launchPersistentContext(d, {
    executablePath: CHROME,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    colorScheme: 'dark',
  })
}
const fingerprintOf = (page) => page.locator('#keychip code').first().textContent()
async function idbAll(page, store) {
  return page.evaluate(async (store) => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('keyslots'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error)
    })
    return new Promise((res, rej) => {
      const q = db.transaction(store).objectStore(store).getAll()
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error)
    })
  }, store)
}
async function newDevice(context, phrase) {
  const page = await context.newPage()
  page.on('dialog', (d) => d.accept())
  page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 300)))
  await page.goto(URL_A)
  await page.locator('#ob-have').click()
  await page.locator('#ob-phrase-input').fill(phrase)
  await page.locator('#ob-use').click()
  await page.locator('#keychip code').first().waitFor()
  return { page, fingerprint: await fingerprintOf(page) }
}
async function toLibrary(page) {
  if (await page.locator('#view-library').isHidden()) {
    await page.locator('#nav a', { hasText: 'My Slots' }).click()
    await page.locator('#view-library').waitFor({ state: 'visible' })
  }
}
async function setRelay(page) {
  await toLibrary(page)
  await page.locator('#keychip').click()
  await page.locator('#dd-relays').click()
  await page.locator('#net-relays').waitFor({ state: 'visible' })
  await page.locator('#net-relays').fill(RELAY_WS)
  await eventually(async () => /synced|Set at least/.test(await page.locator('#net-status-text').textContent()),
    'the relay change sync to settle', 30000).catch(() => {})
  await page.locator('#relays-done').click()
  await page.waitForTimeout(400)
}
async function openHash(page, hash) {
  await toLibrary(page)
  await page.locator('#open-link').fill(hash)
  await page.locator('#open-link-btn').click()
  await eventually(async () => {
    const s = await page.locator('#net-status-text').textContent()
    return /verified|hijacked|deleted|No link|damaged|Could not open|no usable/.test(s)
  }, 'open verdict', 45000)
  return page.locator('#net-status-text').textContent()
}

const ctxA = await newBrowser()
const ctxB = await newBrowser()
try {
  const phraseA = randomPhrase()
  const phraseB = randomPhrase()
  const fpA = (await deriveIdentity(phraseA)).fingerprint
  const fpB = (await deriveIdentity(phraseB)).fingerprint

  const devA = await newDevice(ctxA, phraseA)
  check('device A onboards', devA.fingerprint === fpA)
  await setRelay(devA.page)
  await devA.page.locator('#btn-add-story').first().click()
  await devA.page.locator('#video-ui').waitFor({ state: 'visible' })
  await devA.page.locator('.video-block').nth(0).locator('.vid-in').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  await devA.page.locator('#seg-title').fill('Importable Slots')
  await devA.page.locator('.seg-list .list-group-item').nth(0).locator('input[type=number]').nth(0).fill('5')
  await devA.page.locator('.seg-list .list-group-item').nth(0).locator('input[type=number]').nth(1).fill('10')
  await devA.page.locator('#btn-save').click()
  await eventually(async () => {
    const s = await devA.page.locator('#save-status-text').textContent()
    return /Saved/.test(s) ? s : null
  }, 'A save')
  await toLibrary(devA.page)
  await devA.page.locator('li.link-item', { hasText: 'Importable Slots' }).locator('button', { hasText: '🌐 Publish' }).click()
  await eventually(async () => /Published ✓/.test(await devA.page.locator('#net-status-text').textContent()),
    'A publish', 45000)
  const origRec = (await idbAll(devA.page, 'records')).find((r) => r.title === 'Importable Slots')
  const origHash = origRec.hash
  const link = `l=${origHash}`

  const devB = await newDevice(ctxB, phraseB)
  check('device B onboards under a different seed', devB.fingerprint === fpB)
  await setRelay(devB.page)
  const openMsg = await openHash(devB.page, origHash)
  check('B opens A\'s link and it verifies', /verified/.test(openMsg), openMsg)
  await eventually(async () => (await devB.page.locator('#clip-list .segment-item').count()) === 1,
    'B play page renders')
  check('someone else\'s slots do NOT appear in B\'s library (per-seed view)',
    (await devB.page.locator('li.link-item', { hasText: 'Importable Slots' }).count()) === 0)
  check('…and the play page offers the import', await devB.page.locator('#play-import-btn').isVisible())

  await devB.page.locator('#play-import-btn').click()
  await devB.page.waitForFunction(
    () => document.getElementById('play-import-btn').classList.contains('imported'),
    null, { timeout: 5000 })
  const impBtnText = await devB.page.locator('#play-import-btn').textContent()
  check('the import button stays in the imported state ("✓ In my slots")',
    /In my slots/.test(impBtnText), impBtnText)
  const impMsg = await eventually(async () => {
    const s = await devB.page.locator('#net-status-text').textContent()
    return /Imported|Import failed/.test(s) ? s : null
  }, 'the import to complete', 30000)
  check('B imports the slots', /^Imported/.test(impMsg), impMsg)
  await toLibrary(devB.page)
  check('the copy appears in B\'s library',
    (await devB.page.locator('li.link-item', { hasText: 'Importable Slots' }).count()) === 1)
  const copyRec = (await idbAll(devB.page, 'records')).find((r) => r.title === 'Importable Slots' && r.author === fpB)
  check('the copy records importedFrom = the original hash', copyRec?.importedFrom === origHash,
    `${copyRec?.importedFrom} vs ${origHash}`)
  check('the copy is B\'s (author = B\'s fingerprint)', copyRec?.author === fpB,
    copyRec?.author)
  check('…under a FRESH address (different hash from the original)',
    copyRec?.hash && copyRec.hash !== origHash, `${copyRec?.hash} vs ${origHash}`)
  check('…with the same content (5–10)',
    copyRec?.segments?.[0]?.start === 5 && copyRec?.segments?.[0]?.end === 10,
    JSON.stringify(copyRec?.segments))

  await devA.page.locator('li.link-item', { hasText: 'Importable Slots' }).locator('a', { hasText: 'Edit' }).click()
  await devA.page.locator('#video-ui').waitFor({ state: 'visible' })
  await devA.page.locator('#seg-title').fill('Importable Slots (v2)')
  await devA.page.locator('#btn-save').click()
  await eventually(async () => /revision is published/.test(await devA.page.locator('#net-status-text').textContent()),
    'A revision', 60000)
  check('A\'s original is still A\'s (author unchanged)',
    (await idbAll(devA.page, 'records')).find((r) => r.title === 'Importable Slots (v2)')?.author === fpA)

  const reopenMsg = await openHash(devB.page, origHash)
  check('re-opening A\'s link still shows "✓ In my slots" (no duplicate import)',
    /In my slots/.test(await devB.page.locator('#play-import-btn').textContent()))
  check('B re-opens the ORIGINAL: verified, and the stale local copy is refreshed',
    /verified/.test(reopenMsg) && /now up to date/.test(reopenMsg), reopenMsg)
  check('…and B\'s play page shows A\'s revision (v2)',
    (await devB.page.locator('#play-title').textContent()) === 'Importable Slots (v2)',
    await devB.page.locator('#play-title').textContent())
  check('…and B\'s local copy of the original is now v2',
    (await idbAll(devB.page, 'records')).find((r) => r.hash === origHash)?.title === 'Importable Slots (v2)')
  check('B\'s import stayed a snapshot of what it imported (5–10)',
    (await idbAll(devB.page, 'records')).find((r) => r.title === 'Importable Slots')?.segments?.[0]?.start === 5)

  await stopRelay()
  await devA.page.locator('#seg-title').fill('Importable Slots (v3)')
  await devA.page.locator('#btn-save').click()
  const offlineMsg = await eventually(async () => {
    const s = await devA.page.locator('#save-status-text').textContent()
    return /could not be updated/.test(s) ? s : null
  }, 'the offline save to report the failed publish', 30000)
  check('with the relay down, the save is local and reports the failed publish',
    /Saved on this device/.test(offlineMsg), offlineMsg)
  check('…and the local record IS the newer revision (v3)',
    (await idbAll(devA.page, 'records')).find((r) => r.hash === origHash)?.title === 'Importable Slots (v3)')
  await startRelayAgain()
  await sleep(500)
  const reopenMsgA = await openHash(devA.page, origHash)
  check('owner re-opening: verified, and NO "up to date" (the local copy is newer)',
    /verified/.test(reopenMsgA) && !/now up to date/.test(reopenMsgA), reopenMsgA)
  check('…and the play page keeps the LOCAL v3 (not regressed to the relay\'s v2)',
    (await devA.page.locator('#play-title').textContent()) === 'Importable Slots (v3)',
    await devA.page.locator('#play-title').textContent())

  await toLibrary(devB.page)
  await devB.page.locator('li.link-item', { hasText: 'Importable Slots' }).locator('a', { hasText: 'Edit' }).click()
  await devB.page.locator('#video-ui').waitFor({ state: 'visible' })
  check('B can edit the copy (the editor opens, not a redirect to play)',
    await devB.page.locator('#video-ui').isVisible())
  await devB.page.locator('#seg-title').fill('Importable Slots (mine)')
  await devB.page.locator('#btn-save').click()
  await eventually(async () => /Saved/.test(await devB.page.locator('#save-status-text').textContent()),
    'B edit-save')
  check('B\'s copy keeps B\'s authorship after the edit',
    (await idbAll(devB.page, 'records')).find((r) => r.title === 'Importable Slots (mine)')?.author === fpB)
} finally {
  for (const c of [ctxA, ctxB]) await c.close().catch(() => {})
  srv.close()
  try { relay?.wss?.close() } catch { }
  for (const d of profileDirs) { try { rmSync(d, { recursive: true, force: true }) } catch { } }
  try { rmSync(RELAY_LIST_FILE, { force: true }) } catch { }
  try { rmSync(RELAY_DATA, { recursive: true, force: true }) } catch { }
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
