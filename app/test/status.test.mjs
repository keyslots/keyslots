
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const APP_DIR = join(here, '..')
const PORT_HTTP = 4896
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : `  [${extra}]`}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const srv = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  let file = join(APP_DIR, p === '/' ? 'index.html' : p)
  if (p === '/app.js') file = join(APP_DIR, 'dist', 'app.js')
  try {
    const data = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(data)
  } catch { res.writeHead(404); res.end() }
})
await new Promise((r) => srv.listen(PORT_HTTP, '127.0.0.1', r))

const profile = mkdtempSync(join(tmpdir(), 'ks-status-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: '/usr/bin/chromium',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
})
const p = await ctx.newPage()
p.on('dialog', (d) => d.accept())

try {
  await p.goto(`http://127.0.0.1:${PORT_HTTP}/`)
  await p.locator('#ob-create').click()
  await p.locator('#ob-continue').click()
  await p.locator('#keychip code').waitFor()

  await p.locator('#open-link').fill('deadbeefdeadbeefdeadbeefdeadbeef')
  await p.locator('#open-link-btn').click()
  await p.waitForFunction(() => /Set at least one relay first/.test(document.getElementById('net-status-text').textContent),
    null, { timeout: 10000 })
  check('a status message is shown',
    (await p.locator('#net-status-text').textContent()).includes('Set at least one relay first'))
  check('the status message offers a closing ×', (await p.locator('#net-status-close').isVisible()) === true)
  await p.locator('#net-status-close').click()
  check('closing the × clears the status bar',
    (await p.locator('#net-status-text').textContent()).trim() === '' &&
    (await p.locator('#net-status-close').isVisible()) === false)

  await p.locator('#open-link').fill('deadbeefdeadbeefdeadbeefdeadbeef')
  await p.locator('#open-link-btn').click()
  await p.waitForFunction(() => /Set at least one relay first/.test(document.getElementById('net-status-text').textContent),
    null, { timeout: 10000 })
  await sleep(16000)
  check('an un-closed status disappears on its own after ~15 s',
    (await p.locator('#net-status-text').textContent()).trim() === '')

  await p.locator('#btn-add-story').first().click()
  await p.locator('#video-ui').waitFor({ state: 'visible' })
  await p.locator('#seg-title').fill('Status Test')
  const r1 = p.locator('.video-block').nth(0).locator('.seg-list .list-group-item').nth(0)
  await p.locator('.video-block').nth(0).locator('.vid-in').fill('https://youtu.be/dQw4w9WgXcQ')
  await r1.locator('input[type=number]').nth(0).fill('0')
  await r1.locator('input[type=number]').nth(1).fill('10')
  await r1.locator('input[type=text]').fill('x')
  await p.locator('#btn-save').click()
  await p.waitForFunction(() => /Saved/.test(document.getElementById('save-status-text').textContent),
    null, { timeout: 10000 })
  check('the save info panel is shown with a closing ×',
    (await p.locator('#save-status-close').isVisible()) === true)
  await p.locator('#save-status-close').click()
  check('closing the × hides the save info panel',
    (await p.locator('#save-status').isVisible()) === false)
} finally {
  await ctx.close().catch(() => {})
  srv.close()
  try { rmSync(profile, { recursive: true, force: true }) } catch { }
}

if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1) }
console.log('\nall status-panel checks passed')
process.exit(0)
