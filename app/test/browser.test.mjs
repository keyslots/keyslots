import { chromium } from 'playwright-core'
import { startRelay } from '../../relay/src/relay.mjs'
import { fetchLink } from '../src/net.js'
import qrcode from 'qrcode-generator'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { tmpdir } from 'node:os'

const APP_DIR = new URL('..', import.meta.url).pathname
const PORT_HTTP = 4891
const PORT_RELAY = 4892
const URL_A = `http://127.0.0.1:${PORT_HTTP}/`
const FILE_URL = `file://${join(APP_DIR, 'index.html')}`
const POW = 8
const CHROME = '/usr/bin/chromium'
const RELAY_LIST_FILE = join(tmpdir(), `ks-relay-list-${Date.now()}.json`)
const profileDirs = []
async function newBrowser() {
  const d = mkdtempSync(join(tmpdir(), 'ks-profile-'))
  profileDirs.push(d)
  return chromium.launchPersistentContext(d, {
    executablePath: CHROME,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    colorScheme: 'dark',
  })
}

let failures = 0
const T0 = Date.now()
const tl = (m) => { const T = ((Date.now() - T0) / 1000).toFixed(1); const line = `[${T}s] ${m}\n`; appendFileSync('/tmp/closewatch.log', line); console.log(line) }
const check = (name, cond, extra = '') => {
  const T = ((Date.now() - T0) / 1000).toFixed(1); const line = `[${T}s] ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? '' : `  [${extra}]`}`
  appendFileSync('/tmp/closewatch.log', line + '\n'); console.log(line)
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
      const body = readFileSync(RELAY_LIST_FILE)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(body)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
    return
  }
  let file = join(APP_DIR, p === '/' ? 'index.html' : p)
  if (p === '/app.js') file = join(APP_DIR, 'dist', 'app.js')
  try {
    const data = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(data)
  } catch { res.writeHead(404); res.end('not found') }
})
await new Promise((r) => srv.listen(PORT_HTTP, '127.0.0.1', r))
const EXTERNAL_RELAY = process.env.BROWSER_TEST_RELAY || null
const relay = EXTERNAL_RELAY ? null : await startRelay({ port: PORT_RELAY, dataDir: mkdtempSync(join(tmpdir(), 'ks-browser-')), powBits: POW })
const RELAY_WS = EXTERNAL_RELAY || `ws://127.0.0.1:${PORT_RELAY}`
let relay2 = null
let RELAY2_WS = ''

const fingerprintOf = (page) => page.locator('#keychip code').first().textContent()

async function idbAll(page, store) {
  return page.evaluate(async (store) => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('keyslots'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error)
    })
    return new Promise((res, rej) => {
      const q = db.transaction(store).objectStore(store).getAll()
      q.onsuccess = () => res(q.result); q.onserror = () => rej(q.error)
    })
  }, store)
}

async function newDevice(context, phrase, { via = 'storage' } = {}) {
  const page = await context.newPage()
  page.on('dialog', (d) => d.accept())
  const ts = () => `[${((Date.now() - T0) / 1000).toFixed(1)}s]`
  page.on('pageerror', (e) => console.log(ts(), 'PAGEERROR', e.message.slice(0, 300)))
  page.on('console', (m) => { if (m.type() === 'error') console.log(ts(), 'PAGECONSOLE-ERR', m.text().slice(0, 200)) })
  await page.goto(URL_A)
  if (via === 'enter' && phrase) {
    await page.locator('#ob-have').click()
    await page.locator('#ob-phrase-input').fill(phrase)
    await page.locator('#ob-use').click()
  } else if (via === 'create') {
    await page.locator('#ob-create').click()
    await page.locator('#ob-phrase').waitFor()
    await page.locator('#ob-continue').click()
  } else {
    if (phrase) await page.evaluate((p) => localStorage.setItem('keyslots.phrase', p), phrase)
    await page.reload()
  }
  await page.locator('#keychip code').first().waitFor()
  return { context, page, fingerprint: await fingerprintOf(page) }
}

async function openRelays(page) {
  await toLibrary(page)
  if (await page.locator('#net-relays').isHidden()) {
    await page.locator('#keychip').click()
    await page.locator('#dd-relays').click()
  }
  await page.locator('#net-relays').waitFor({ state: 'visible' })
}

async function closeRelays(page) {
  if (!(await page.locator('#net-relays').isHidden())) {
    await page.locator('#relays-done').click()
    await page.waitForTimeout(400)
  }
}

async function clickSync(page) {
  await openRelays(page)
  await page.locator('#btn-sync').click()
  await closeRelays(page)
}

async function setRelay(page, ws = RELAY_WS) {
  await openRelays(page)
  await page.locator('#net-relays').fill(ws)
  await eventually(async () => /synced|Set at least/.test(await netStatus(page)), 'the relay change sync to settle', 30000).catch(() => {})
  await closeRelays(page)
}

async function publishFromList(page, recordTitle) {
  const li = page.locator('li.link-item', { hasText: recordTitle }).first()
  await li.locator('button', { hasText: '🌐 Publish' }).click()
  await eventually(async () => {
    const s = await page.locator('#net-status-text').textContent()
    return /Published ✓|Publish failed/.test(s)
  }, 'publish to complete', 45000)
  return page.locator('#net-status-text').textContent()
}

async function toLibrary(page) {
  if (await page.locator('#view-library').isHidden()) {
    await page.locator('#nav a', { hasText: 'My Slots' }).click()
    await page.locator('#view-library').waitFor({ state: 'visible' })
  }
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

const netStatus = (page) => page.locator('#net-status-text').textContent()

const ctxA = await newBrowser()
const ctxs = [ctxA]
try {
  const fb = await newBrowser()
  ctxs.push(fb)
  let fpFile = null, phraseWords = 0
  try {
    const p = await fb.newPage()
    p.on('dialog', (d) => d.accept())
    await p.goto(FILE_URL)
    await p.locator('#view-onboarding').waitFor()
    check('file:// boot shows seed onboarding (no account, no login)', true)
    await p.locator('#ob-create').click()
    const phrase = await p.locator('#ob-phrase').textContent()
    phraseWords = phrase.trim().split(/\s+/).length
    await p.locator('#ob-continue').click()
    fpFile = await p.locator('#keychip code').first().textContent()
  } finally {
    await fb.close().catch(() => {})
  }
  check('onboarding generates a 12-word phrase from file://', phraseWords === 12, String(phraseWords) + ' words')
  check('onboarding continues into the app and derives an identity from file://',
    /^[0-9a-f]{16}$/.test(fpFile || ''), String(fpFile))

  const devA = await newDevice(ctxA, null, { via: 'create' })
  const fpA = devA.fingerprint
  check('device A boots over http with a derived identity', /^[0-9a-f]{16}$/.test(fpA), fpA)
  const phraseA = await devA.page.evaluate(() => localStorage.getItem('keyslots.phrase'))
  check('the phrase is 12 words and stored locally only', (phraseA || '').trim().split(/\s+/).length === 12, phraseA && phraseA.split(/\s+/).length)

  const pageA = devA.page

  await pageA.locator('#btn-add-story').first().click()
  await pageA.locator('#video-ui').waitFor({ state: 'visible' })
  await pageA.locator('.video-block').nth(0).locator('.vid-in').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  await pageA.locator('#seg-title').fill('Browser Test Video')
  const row1 = pageA.locator('.video-block').nth(0).locator('.seg-list .list-group-item').nth(0)
  await row1.locator('input').nth(0).fill('0')
  await row1.locator('input').nth(1).fill('30')
  await row1.locator('input').nth(2).fill('intro')
  await pageA.locator('.video-block').nth(0).locator('button', { hasText: '+ Add segment' }).click()
  const row2 = pageA.locator('.video-block').nth(0).locator('.seg-list .list-group-item').nth(1)
  await row2.locator('input').nth(0).fill('30')
  await row2.locator('input').nth(1).fill('90')
  await row2.locator('input').nth(2).fill('main')
  await pageA.locator('#btn-save').click()
  await eventually(async () =>
    (await pageA.locator('li.link-item', { hasText: 'Browser Test Video' }).count()) === 1, 'video saved to the list')
  check('a video is created through the UI (one video: url + 2 segments → Save)', true)

  check('an unpublished link offers no QR button',
    (await pageA.locator('li.link-item', { hasText: 'Browser Test Video' })
      .locator('button', { hasText: 'QR' }).count()) === 0)

  let videoRec = await eventually(async () => {
    const all = await idbAll(pageA, 'records')
    return all.find((r) => r.title === 'Browser Test Video') || null
  }, 'video in IndexedDB')
  check('the video is persisted in IndexedDB (videoId parsed from the URL)',
    videoRec.videoId === 'dQw4w9WgXcQ' && videoRec.segments.length === 2,
    JSON.stringify({ videoId: videoRec.videoId, segs: videoRec.segments.length }))

  await pageA.locator('#btn-add-story').first().click()
  await pageA.locator('#video-ui').waitFor({ state: 'visible' })
  check('the editor is the unified two-layer list (video blocks)',
    (await pageA.locator('.video-block').count()) === 1)
  await pageA.locator('#seg-title').fill('Browser Test Story')
  await pageA.locator('.video-block').nth(0).locator('.vid-in').fill('https://youtu.be/9bZkp7q19f0')
  const c1 = pageA.locator('.video-block').nth(0).locator('.seg-list .list-group-item').nth(0)
  await c1.locator('input[type=number]').nth(0).fill('10')
  await c1.locator('input[type=number]').nth(1).fill('40')
  await c1.locator('input[type=text]').fill('hook')
  await pageA.locator('#btn-add-video-layer').click()
  await pageA.locator('.video-block').nth(1).locator('.vid-in').fill('dQw4w9WgXcQ')
  const c2 = pageA.locator('.video-block').nth(1).locator('.seg-list .list-group-item').nth(0)
  await c2.locator('input[type=number]').nth(0).fill('0')
  await c2.locator('input[type=number]').nth(1).fill('15')
  await c2.locator('input[type=text]').fill('tag')
  await pageA.locator('#btn-save').click()
  await eventually(async () =>
    (await pageA.locator('li.link-item', { hasText: 'Browser Test Story' }).count()) === 1, 'story saved to the list')
  let storyRec = await eventually(async () => {
    const all = await idbAll(pageA, 'records')
    return all.find((r) => r.title === 'Browser Test Story') || null
  }, 'story in IndexedDB')
  check('a story with 2 clips from 2 videos is persisted',
    storyRec && storyRec.items.length === 2 && storyRec.items[0].videoId === '9bZkp7q19f0' && storyRec.items[1].videoId === 'dQw4w9WgXcQ',
    JSON.stringify(storyRec && storyRec.items && storyRec.items.map((i) => i.videoId)))

  await setRelay(pageA)
  const shareMsg = await publishFromList(pageA, 'Browser Test Video')
  check('publish from the UI publishes to the relay (and drops a vault copy)',
    /Published ✓ to all 1 relay/.test(shareMsg) && /everybody with this link can view these slots/.test(shareMsg),
    shareMsg)
  check('the share link is in the status (and copied)', /l=[0-9a-f]{32}/.test(shareMsg), shareMsg)

  const liVid = pageA.locator('li.link-item', { hasText: 'Browser Test Video' }).first()
  await liVid.locator('button', { hasText: 'QR' }).click()
  await pageA.locator('#link-qr-modal').waitFor({ state: 'visible' })
  const qrDom = await pageA.evaluate(() => {
    const svg = document.querySelector('#link-qr svg')
    return { svg: svg ? svg.innerHTML : null, url: document.getElementById('link-qr-url').textContent }
  })
  check('the QR modal shows the share link (same URL the copy button copies)',
    /^https?:\/\/.*\?l=[0-9a-f]{32}$/.test(qrDom.url), qrDom.url)
  const qrn = qrcode(0, 'M'); qrn.addData(qrDom.url); qrn.make()
  const expectedSvg = qrn.createSvgTag({ cellSize: 4, scalable: true })
  const dOf = (s) => {
    const m = String(s).match(/<path[^>]*\sd="([^"]*)"/)
    return m ? m[1].replace(/\s+/g, ' ') : null
  }
  check('the QR in the modal is the QR of that exact share link (module-identical)',
    qrDom.svg !== null && qrDom.svg.includes('<rect') &&
    dOf(qrDom.svg) !== null && dOf(qrDom.svg) === dOf(expectedSvg),
    `page=${qrDom.svg && qrDom.svg.length}B expected=${expectedSvg.length}B`)
  await pageA.locator('#link-qr-copy').click()
  await pageA.waitForFunction(() => document.getElementById('link-qr-copy').textContent === '✓',
    null, { timeout: 5000 })
  check('the QR modal copy button reports the copy (✓ flash)', true)
  await pageA.keyboard.press('Escape')

  await publishFromList(pageA, 'Browser Test Story')

  const ctxB = await newBrowser()
  ctxs.push(ctxB)
  const devB = await newDevice(ctxB, phraseA, { via: 'enter' })
  check('entering the phrase on device B yields the same identity (onboarding enter path)',
    devB.fingerprint === fpA, `${fpA} vs ${devB.fingerprint}`)
  await setRelay(devB.page)
  await clickSync(devB.page)
  await eventually(async () => /synced/.test(await netStatus(devB.page)), 'device B sync', 30000)
  check('device B (same seed) pulled the video from the vault in a real browser',
    (await devB.page.locator('li.link-item', { hasText: 'Browser Test Video' }).count()) === 1)

  const openMsgB = await openHash(devB.page, videoRec.hash)
  check('device B opens the link and reports it verified', /verified/.test(openMsgB), openMsgB)
  await eventually(async () => (await devB.page.locator('#clip-list .segment-item').count()) === 2,
    'the play page renders the 2 segments')
  check('the dark play page renders the clip list (web2 play_segments)',
    (await devB.page.locator('#clip-list .segment-item').count()) === 2 &&
    (await devB.page.locator('#play-all-btn').isVisible()))

  const tabB = await ctxA.newPage()
  tabB.on('dialog', (d) => d.accept())
  tabB.on('console', (m) => { if (m.type() === 'error') tl('tabB-console ' + m.text().slice(0, 200)) })
  tabB.on('pageerror', (e) => tl('tabB-PAGEERROR ' + e.message.slice(0, 300)))
  await tabB.goto(URL_A)
  await tabB.locator('#keychip code').first().waitFor()
  await setRelay(tabB)
  await openHash(tabB, videoRec.hash)
  await openHash(pageA, videoRec.hash)
  await toLibrary(pageA)
  await pageA.locator('li.link-item', { hasText: 'Browser Test Video' }).first().locator('a', { hasText: 'Edit' }).click()
  await pageA.locator('#video-ui').waitFor({ state: 'visible' })
  await pageA.locator('#seg-title').fill('Browser Test Video (revised)')
  await pageA.locator('#btn-save').click()
  await eventually(async () => /revision is published/.test(await netStatus(pageA)),
    'tab A to publish the revision', 60000)
  const liveMsg = await eventually(async () => {
    const s = await netStatus(tabB)
    return /updated live/.test(s) ? s : null
  }, 'tab B to notice the live update', 60000)
  check('tab B received the revision LIVE in real tabs', /updated live/.test(liveMsg), liveMsg)

  await openRelays(pageA)
  await pageA.locator('#btn-sync').click()
  await closeRelays(pageA)
  const syncAfterRev = await eventually(async () => {
    const s = (await netStatus(pageA)).trim()
    return /^Library synced/.test(s) ? s : null
  }, 'the post-revision sync to settle', 45000)
  check('a sync right after a revision is clean (the re-mined nonce is written back locally, so the re-publish is idempotent)',
    !/via \d+\/\d+ relays/.test(syncAfterRev) && !/did not confirm/.test(syncAfterRev),
    syncAfterRev)

  await toLibrary(pageA)
  await pageA.locator('li.link-item', { hasText: 'Browser Test Video (revised)' }).first().locator('button', { hasText: 'Delete' }).click()
  await pageA.locator('#delete-modal').waitFor({ state: 'visible' })
  await pageA.locator('#delete-confirm').click()
  const delMsg = await eventually(async () => {
    const s = await netStatus(pageA)
    return /Deleted/.test(s) ? s : null
  }, 'delete to complete', 45000)
  check('owner deletion from the UI publishes the tombstone', /tombstone published/.test(delMsg), delMsg)
  const deadMsg = await openHash(devB.page, videoRec.hash)
  check('device B sees the link as deleted by its author', /deleted by its author/.test(deadMsg), deadMsg)

  await toLibrary(pageA)
  await pageA.locator('li.link-item', { hasText: 'Browser Test Story' }).first().locator('a', { hasText: 'Play' }).click()
  await pageA.locator('#view-play').waitFor({ state: 'visible' })
  check('the status bar is clean on the new view (the delete message did not hang across tabs)',
    (await netStatus(pageA)).trim() === '')
  await eventually(async () => (await pageA.locator('#clip-list .segment-item').count()) === 2, 'story clips rendered')
  const playMsg = await eventually(async () => {
    const s = await pageA.locator('#play-status').textContent()
    return /Playback failed/.test(s) ? s : null
  }, 'the player to report the YouTube failure', 25000)
  check('with YouTube unreachable the player reports it (no hang, no crash)', /YouTube/.test(playMsg), playMsg)
  check('the app is still alive and interactive after the player failure',
    (await pageA.locator('li.link-item').count()) >= 1 && (await pageA.locator('#keychip code').first().count()) === 1)

  await pageA.locator('#nav').locator('a', { hasText: 'My Slots' }).click()
  await pageA.locator('#keychip').click()
  const [download] = await Promise.all([
    pageA.waitForEvent('download'),
    pageA.locator('#dd-backup-dl').click(),
  ])
  const backupPath = join(tmpdir(), `ks-backup-${Date.now()}.json`)
  await download.saveAs(backupPath)
  const backup = JSON.parse(await readFile(backupPath, 'utf8'))
  check('backup downloads (unencrypted JSON: phrase + records + inits)',
    backup.kind === 'keyslots-backup' && backup.version === 1 &&
    backup.phrase === phraseA && backup.fingerprint === fpA &&
    Array.isArray(backup.records) && backup.records.length === 1 &&
    Object.keys(backup.inits).length === 1,
    JSON.stringify({ kind: backup.kind, phrase: !!backup.phrase, records: backup.records.length, inits: Object.keys(backup.inits).length }))

  const ctxC = await newBrowser()
  ctxs.push(ctxC)
  const devC = await newDevice(ctxC, null, { via: 'create' })
  check('device C started with its own key', devC.fingerprint !== fpA, devC.fingerprint)
  await devC.page.locator('#keychip').click()
  await devC.page.locator('#dd-backup-restore').click()
  await devC.page.locator('#backup-file').setInputFiles(backupPath)
  await eventually(async () => (await fingerprintOf(devC.page)) === fpA, 'device C to switch identity', 20000)
  check('restoring the backup switched device C to the backup\'s identity',
    (await fingerprintOf(devC.page)) === fpA)
  check('the restored library contains the shared story',
    (await devC.page.locator('li.link-item', { hasText: 'Browser Test Story' }).count()) === 1)
  check('the deleted video did not come back (tombstone remembered)',
    (await devC.page.locator('li.link-item', { hasText: 'Browser Test Video' }).count()) === 0)

  const tabC2 = await ctxC.newPage()
  await tabC2.goto(`${URL_A}?l=${storyRec.hash}`)
  await eventually(async () => {
    const t = await tabC2.locator('#play-title').textContent()
    return t === 'Browser Test Story'
  }, 'the ?l= link to open the story')
  check('?l=<hash> auto-opens the story on the play page', true)

  const r2 = await startRelay({ port: 0, dataDir: mkdtempSync(join(tmpdir(), 'ks-relay2-')), powBits: POW })
  relay2 = r2
  RELAY2_WS = `ws://127.0.0.1:${relay2.wss.address().port}`
  writeFileSync(RELAY_LIST_FILE, JSON.stringify([RELAY2_WS]))

  await setRelay(pageA, RELAY2_WS)
  await clickSync(pageA)
  await eventually(async () => /synced/.test(await netStatus(pageA)),
    'device A to resync against the fresh relay', 30000)
  const v2 = await fetchLink(RELAY2_WS, storyRec.hash)
  check('one sync makes the fresh relay a full copy (re-published public room)',
    v2.state === 'verified' && v2.record.title === 'Browser Test Story', v2.state)

  const ctxD = await newBrowser()
  ctxs.push(ctxD)
  const devD = await newDevice(ctxD, phraseA)
  await openRelays(devD.page)
  check('a bare device auto-discovers the relays from relays.json on the app origin',
    /1 relay from relays\.json merged/.test(await devD.page.locator('#net-auto').textContent()),
    await devD.page.locator('#net-auto').textContent())
  await clickSync(devD.page)
  await eventually(async () => /synced/.test(await netStatus(devD.page)),
    'device D to pull its library', 30000)
  await eventually(async () => (await devD.page.locator('li.link-item', { hasText: 'Browser Test Story' }).count()) === 1,
    'device D library')
  check('recovery: the bare device restored the shared story from the vault on the fresh relay',
    (await devD.page.locator('li.link-item', { hasText: 'Browser Test Story' }).count()) === 1)
  check('recovery: the deleted video stays gone',
    (await devD.page.locator('li.link-item', { hasText: 'Browser Test Video' }).count()) === 0)

  writeFileSync(RELAY_LIST_FILE, '[]')
  const ctxE = await newBrowser()
  ctxs.push(ctxE)
  const devE = await newDevice(ctxE, phraseA, { via: 'enter' })
  const hintE = await eventually(async () => {
    const s = await netStatus(devE.page)
    return /No relays configured/.test(s) ? s : null
  }, 'the fresh-device hint', 15000).catch(() => '')
  check('a fresh device with no relays is TOLD what is missing (one quiet line, no bombardment)',
    /No relays configured/.test(hintE), hintE)
  check('…and the empty library points at the restore path',
    /No live slots on this device/.test(await devE.page.locator('#lib-empty').textContent()))
  await devE.page.locator('#keychip').click()
  check('…and the key menu offers ⚙ Relays (where the setup lives)',
    await devE.page.locator('#dd-relays').isVisible())
  await devE.page.locator('#dd-relays').click()
  await devE.page.locator('#net-relays').waitFor({ state: 'visible' })
  check('the modal says whether ws:// or wss:// belongs on this page',
    await devE.page.locator('#relay-protocol-hint').isVisible())
  await devE.page.locator('#net-relays').fill(RELAY2_WS)
  await eventually(async () => /synced/.test(await netStatus(devE.page)),
    'the manual relay to restore the library', 30000)
  check('a manually entered relay restores the library (the user\u2019s restart scenario)',
    (await devE.page.locator('li.link-item', { hasText: 'Browser Test Story' }).count()) === 1)
  check('…and the deleted video stays gone on the fresh device',
    (await devE.page.locator('li.link-item', { hasText: 'Browser Test Video' }).count()) === 0)
} finally {
  for (const c of ctxs) await c.close().catch(() => {})
  srv.close()
  if (relay) { relay.star.close(); relay.wss.close() }
  if (relay2) { relay2.star.close(); relay2.wss.close() }
  await sleep(150)
  try { rmSync(RELAY_LIST_FILE) } catch { }
  for (const d of profileDirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
}

if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1) }
console.log('\nall real-browser checks passed')
process.exit(0)
