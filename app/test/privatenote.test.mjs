import { chromium } from 'playwright-core'
import { startRelay } from '../../relay/src/relay.mjs'
import { fetchLink } from '../src/net.js'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'

const APP_DIR = new URL('..', import.meta.url).pathname
const PORT_HTTP = 4895
const PORT_RELAY = 4896
const URL_A = `http://127.0.0.1:${PORT_HTTP}/`
const POW = 8
const NOTE = 'ZZTOPSECRET-PRIVATE-NOTE-9X7Q'
const PUBNOTE = 'ZZPUBLIC-NOTE-42-AB'

const EXTERNAL_RELAY = process.env.BROWSER_TEST_RELAY || null
const relay = EXTERNAL_RELAY ? null : await startRelay({ port: PORT_RELAY, dataDir: mkdtempSync(join(tmpdir(), 'ks-privnote-')), powBits: POW })
const RELAY_WS = EXTERNAL_RELAY || `ws://127.0.0.1:${PORT_RELAY}`

let failures = 0
const T0 = Date.now()
const tl = (m) => { const T = ((Date.now() - T0) / 1000).toFixed(1); console.log(`[${T}s] ${m}`) }
const check = (name, cond, extra = '') => {
  const T = ((Date.now() - T0) / 1000).toFixed(1)
  console.log(`[${T}s] ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? '' : `  [${extra}]`}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function eventually(fn, what, ms = 45000) {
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
  let file = join(APP_DIR, p === '/' ? 'index.html' : p)
  if (p === '/app.js') file = join(APP_DIR, 'dist', 'app.js')
  try {
    const data = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(data)
  } catch { res.writeHead(404); res.end('not found') }
})
await new Promise((r) => srv.listen(PORT_HTTP, '127.0.0.1', r))

const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'ks-privnote-prof-')), {
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
})

const page = await ctx.newPage()
page.on('dialog', (d) => d.accept())
await page.goto(URL_A)
await page.locator('#ob-create').click()
await page.locator('#ob-phrase').waitFor()
await page.locator('#ob-continue').click()
await page.locator('#keychip code').first().waitFor()
tl('onboarded (new seed)')

await page.locator('#keychip').click()
await page.locator('#dd-relays').click()
await page.locator('#net-relays').waitFor({ state: 'visible' })
await page.locator('#net-relays').fill(RELAY_WS)
await eventually(async () => /synced|Set at least/.test(await page.locator('#net-status-text').textContent()), 'relay sync to settle', 30000).catch(() => {})
await page.locator('#relays-done').click()
await page.waitForTimeout(400)

await page.locator('#btn-add-story').first().click()
await page.locator('.video-block').nth(0).locator('.vid-in').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
await page.locator('#seg-title').fill('Private Note Video')
const row = page.locator('.video-block').nth(0).locator('.seg-list .list-group-item').nth(0)
await row.locator('input').nth(0).fill('0')
await row.locator('input').nth(1).fill('30')
await page.locator('#seg-note').fill(NOTE)
check('the publish-note checkbox is unchecked by default (the note is private)',
  (await page.locator('#seg-note-public').isChecked()) === false)
tl('entered note (private by default — no checkbox to check)')
await page.locator('#btn-save').click()
await eventually(async () => (await page.locator('li.link-item', { hasText: 'Private Note Video' }).count()) === 1, 'video saved to the list')

if (await page.locator('#view-library').isHidden()) {
  await page.locator('#nav a', { hasText: 'My Slots' }).click()
  await page.locator('#view-library').waitFor({ state: 'visible' })
}

const libNote = await page.locator('li.link-item', { hasText: 'Private Note Video' }).locator('.link-note').textContent()
check("the author's library shows the private note with a 🔒", libNote.includes('🔒') && libNote.includes(NOTE), libNote.trim())

const li = page.locator('li.link-item', { hasText: 'Private Note Video' }).first()
await li.locator('button', { hasText: '🌐 Publish' }).click()
await eventually(async () => /Published ✓|Publish failed/.test(await page.locator('#net-status-text').textContent()), 'publish to complete')
tl('published to the public rooms')
const pubStatus = await page.locator('#net-status-text').textContent()
check('publish succeeded (no failure reported)', /Published ✓/.test(pubStatus), pubStatus.trim())

const recHash = await page.locator('li.link-item', { hasText: 'Private Note Video' }).first().evaluate((el) => el.dataset.hash)
check('got the public record hash', /^[0-9a-f]{32}$/.test(recHash), recHash)

const pubRec = await fetchLink(RELAY_WS, recHash)
const pubJson = JSON.stringify(pubRec || {})
check('the public revision (fetchLink) contains ZERO bytes of the private note', !pubJson.includes(NOTE))
check('the public revision has no privateNote field at all', pubRec && !('privateNote' in pubRec) && !(pubRec.content && JSON.stringify(pubRec.content).includes(NOTE)))

const inits = await page.evaluate(async () => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('keyslots'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
  return new Promise((res, rej) => { const q = db.transaction('inits').objectStore('inits').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error) })
})
const initJson = JSON.stringify(inits.filter((x) => x && x.hash === recHash))
check('the stored init (sent to the public room) contains ZERO bytes of the private note', initJson.length > 2 && !initJson.includes(NOTE), initJson.slice(0, 60))
check('the stored init has no privateNote field', !initJson.includes('privateNote'))

await page.locator('#nav a', { hasText: 'My Slots' }).click()
await page.locator('#view-library').waitFor({ state: 'visible' })
await page.locator('li.link-item', { hasText: 'Private Note Video' }).first().locator('a', { hasText: 'Play' }).click()
await eventually(async () => (await page.locator('#view-play').isVisible()), 'play view to show')
const playNote = await page.locator('#play-note').textContent()
const playHidden = await page.locator('#play-note').isHidden()
check("the author's play view shows the private note with a 🔒", !playHidden && playNote.includes('🔒') && playNote.includes(NOTE), playNote.trim())

await page.locator('#nav a', { hasText: 'My Slots' }).click()
await page.locator('#view-library').waitFor({ state: 'visible' })
await page.locator('#btn-add-story').first().click()
await page.locator('.video-block').nth(0).locator('.vid-in').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
await page.locator('#seg-title').fill('Public Note Video')
const row2 = page.locator('.video-block').nth(0).locator('.seg-list .list-group-item').nth(0)
await row2.locator('input').nth(0).fill('0')
await row2.locator('input').nth(1).fill('30')
await page.locator('#seg-note').fill(PUBNOTE)
await page.locator('#seg-note-public').check()
await page.locator('#btn-save').click()
await eventually(async () => (await page.locator('li.link-item', { hasText: 'Public Note Video' }).count()) === 1, 'second video saved to the list')
if (await page.locator('#view-library').isHidden()) {
  await page.locator('#nav a', { hasText: 'My Slots' }).click()
  await page.locator('#view-library').waitFor({ state: 'visible' })
}
const li2 = page.locator('li.link-item', { hasText: 'Public Note Video' }).first()
await li2.locator('button', { hasText: '🌐 Publish' }).click()
await eventually(async () => /Published ✓|Publish failed/.test(await page.locator('#net-status-text').textContent()), 'second publish to complete')
const recHash2 = await li2.evaluate((el) => el.dataset.hash)
const pubRec2 = await fetchLink(RELAY_WS, recHash2)
check('an explicitly published note (🌐 checked) IS in the public revision (the opt-in works)',
  pubRec2 && pubRec2.record && pubRec2.record.note === PUBNOTE, JSON.stringify(pubRec2 && pubRec2.record))
check('…and the explicitly-published record has no privateNote field',
  pubRec2 && pubRec2.record && !('privateNote' in pubRec2))

const ctxR = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'ks-privnote-reader-')), {
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
})
const reader = await ctxR.newPage()
reader.on('dialog', (d) => d.accept())
await reader.goto(URL_A)
await reader.locator('#ob-create').click()
await reader.locator('#ob-phrase').waitFor()
await reader.locator('#ob-continue').click()
await reader.locator('#keychip code').first().waitFor()
await reader.locator('#keychip').click()
await reader.locator('#dd-relays').click()
await reader.locator('#net-relays').waitFor({ state: 'visible' })
await reader.locator('#net-relays').fill(RELAY_WS)
await eventually(async () => /synced|Set at least/.test(await reader.locator('#net-status-text').textContent()), 'reader relay sync', 30000).catch(() => {})
await reader.locator('#relays-done').click()
await reader.waitForTimeout(400)
if (await reader.locator('#view-library').isHidden()) {
  await reader.locator('#nav a', { hasText: 'My Slots' }).click()
  await reader.locator('#view-library').waitFor({ state: 'visible' })
}
await reader.locator('#open-link').fill(recHash)
await reader.locator('#open-link-btn').click()
await eventually(async () => {
  const s = await reader.locator('#net-status-text').textContent()
  return /verified|hijacked|deleted|No link|damaged|Could not open|no usable/.test(s)
}, 'reader open verdict')
await reader.locator('#view-play').waitFor({ state: 'visible' }).catch(() => {})
const readerNoteVisible = await reader.locator('#play-note').isVisible().catch(() => false)
const readerNote = readerNoteVisible ? await reader.locator('#play-note').textContent() : ''
check('a public reader (different seed) sees NO private note on the play page', !(readerNoteVisible && readerNote.includes(NOTE)), readerNote.trim())
check('a public reader cannot even fetch the note from the public room', !(await (async () => { const r = await fetchLink(RELAY_WS, recHash); return JSON.stringify(r || {}).includes(NOTE) })()))

try { await ctx.close() } catch { }
try { await ctxR.close() } catch { }
try { if (relay) await relay.close() } catch { }
srv.close()
process.exit(failures ? 1 : 0)
