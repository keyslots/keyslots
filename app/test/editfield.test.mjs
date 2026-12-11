import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const APP_DIR = new URL('..', import.meta.url).pathname
const PORT = 4895
let failures = 0
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !extra ? '' : `  [${extra}]`}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const srv = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  if (p === '/relays.json') { res.writeHead(404); res.end(); return }
  let file = join(APP_DIR, p === '/' ? 'index.html' : p)
  if (p === '/app.js') file = join(APP_DIR, 'dist', 'app.js')
  try {
    const d = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(d)
  } catch { res.writeHead(404); res.end() }
})
await new Promise((r) => srv.listen(PORT, '127.0.0.1', r))

const FAKE_PLAYER = `
window.__t = 0
window.__state = 2
window.__setT = (t) => { window.__t = t }
window.__setState = (s) => { window.__state = s }
window.YT = { Player: class {
  constructor(mount, opts) {
    this.videoId = opts.videoId
    setTimeout(() => opts.events.onReady(this), 10)
  }
  getCurrentTime() { return window.__t }
  getPlayerState() { return window.__state }
  seekTo(t) { window.__t = t }
  playVideo() { window.__state = 1 }
  pauseVideo() { window.__state = 2 }
  loadVideoById(id) { this.videoId = id }
  destroy() {}
  getVideoData() { return { title: 'Stub Video' } }
}}`

const profile = mkdtempSync(join(tmpdir(), 'ks-editfield-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
})
await ctx.addInitScript(FAKE_PLAYER)
const p = await ctx.newPage()
p.on('dialog', (d) => d.accept())
const numIn = (row, which) => p.locator('.seg-list .list-group-item').nth(row).locator('input[type=number]').nth(which)
const lockBtn = (row) => p.locator('.seg-list .list-group-item').nth(row).locator('button', { hasText: /🔒|🔓/ })

try {
  await p.goto(`http://127.0.0.1:${PORT}/`)
  await p.locator('#ob-create').click()
  await p.locator('#ob-phrase').waitFor()
  await p.locator('#ob-continue').click()
  await p.locator('#keychip code').waitFor()

  await p.locator('#btn-add-story').first().click()
  await p.locator('#video-ui').waitFor({ state: 'visible' })
  await p.locator('#seg-title').fill('Edit Repro')
  await p.locator('.video-block').nth(0).locator('.vid-in').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  await numIn(0, 0).fill('5')
  await numIn(0, 1).fill('10')
  await p.locator('#btn-save').click()
  await p.waitForFunction(() => /Saved/.test(document.querySelector('#save-status-text')?.textContent || ''))

  await p.locator('a', { hasText: 'My Slots' }).first().click()
  await p.locator('#view-library').waitFor({ state: 'visible' })
  await p.locator('li.link-item a.btn-outline-secondary', { hasText: 'Edit' }).click()
  await p.locator('#video-ui').waitFor({ state: 'visible' })
  await sleep(300)
  check('editing an existing record locks the old slots (start input disabled)',
    await numIn(0, 0).isDisabled())
  check('…and the end input too', await numIn(0, 1).isDisabled())

  await lockBtn(0).click()
  check('unlocking re-enables the inputs', await numIn(0, 0).isEnabled())
  check('the editor shows the stored value', (await numIn(0, 0).inputValue()) === '5')

  await p.evaluate(() => { window.__setT(0); window.__setState(-1) })
  await numIn(0, 0).click()
  check('clicking a filled field never overwrites it with 0',
    (await numIn(0, 0).inputValue()) === '5',
    await numIn(0, 0).inputValue())

  await p.evaluate(() => { window.__setT(3.21); window.__setState(2) })
  await numIn(0, 0).click()
  check('clicking a filled field while paused still preserves its existing value',
    (await numIn(0, 0).inputValue()) === '5',
    await numIn(0, 0).inputValue())

  await numIn(0, 0).fill('')
  await numIn(0, 0).click()
  check('clicking an empty field while paused fills the exact player time',
    (await numIn(0, 0).inputValue()) === '3.21',
    await numIn(0, 0).inputValue())

  await p.evaluate(() => { window.__setState(1) })
  await p.evaluate(() => { window.__setT(9.99) })
  await numIn(0, 0).click()
  check('…a click while RUNNING never touches the value',
    (await numIn(0, 0).inputValue()) === '3.21',
    await numIn(0, 0).inputValue())

  await numIn(0, 0).fill('7')
  check('the field shows the typed value', (await numIn(0, 0).inputValue()) === '7')
  await p.locator('#btn-save').click()
  const stored = () => p.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('keyslots'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error)
    })
    return new Promise((res, rej) => {
      const q = db.transaction('records').objectStore('records').getAll()
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error)
    })
  })
  const t0 = Date.now()
  let r0 = null
  for (;;) {
    r0 = (await stored()).find((r) => r.title === 'Edit Repro')
    if (r0?.segments?.[0]?.start === 7) break
    if (Date.now() - t0 > 15000) break
    await sleep(150)
  }
  check('the edited start (7) is what got saved', r0?.segments?.[0]?.start === 7, JSON.stringify(r0?.segments))

  await p.reload()
  await p.locator('#keychip code').waitFor()
  await p.locator('a', { hasText: 'My Slots' }).first().click()
  await p.locator('#view-library').waitFor({ state: 'visible' })
  await p.locator('li.link-item a.btn-outline-secondary', { hasText: 'Edit' }).click()
  await p.locator('#video-ui').waitFor({ state: 'visible' })
  await sleep(300)
  check('after a reload the editor shows the saved value (7)', (await numIn(0, 0).inputValue()) === '7',
    await numIn(0, 0).inputValue())

  await p.locator('.video-block').nth(0).locator('button', { hasText: '+ Add segment' }).click()
  check('+ Add segment locks the row above', await numIn(0, 0).isDisabled())
  check('…and the new row is the only unlocked one', await numIn(1, 0).isEnabled())

  await p.evaluate(() => { window.__setT(8.5); window.__setState(2) })
  check('the new segment row starts empty', (await numIn(1, 0).inputValue()) === '')
  await numIn(1, 0).click()
  check('paused + click on the empty start field grabs the player time (8.5)',
    (await numIn(1, 0).inputValue()) === '8.5',
    await numIn(1, 0).inputValue())
} finally {
  await ctx.close()
  srv.close()
  try { rmSync(profile, { recursive: true, force: true }) } catch { }
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
