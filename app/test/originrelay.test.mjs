
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const APP_DIR = join(here, '..')
const PORT_HTTP = 4897
const HASH = '0123456789abcdef0123456789abcdef01234567'
const ORIGIN_WS = `ws://127.0.0.1:${PORT_HTTP}/${HASH}`
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : `  [${extra}]`}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const srv = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  let file
  if (p === `/${HASH}` || p === `/${HASH}/`) file = join(APP_DIR, 'index.html')
  else if (p.startsWith(`/${HASH}/`)) file = join(APP_DIR, p.slice(HASH.length + 1))
  else { file = join(APP_DIR, p === '/' ? 'index.html' : p); if (p === '/app.js') file = join(APP_DIR, 'dist', 'app.js') }
  try {
    const data = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(data)
  } catch { res.writeHead(404); res.end() }
})
await new Promise((r) => srv.listen(PORT_HTTP, '127.0.0.1', r))

const LAUNCH = { executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'], colorScheme: 'dark' }
const profiles = []
const ctxs = []
const newDevice = async (url, phrase) => {
  const profile = mkdtempSync(join(tmpdir(), 'ks-originrelay-'))
  profiles.push(profile)
  const ctx = await chromium.launchPersistentContext(profile, LAUNCH)
  ctxs.push(ctx)
  const p = await ctx.newPage()
  p.on('dialog', (d) => d.accept())
  await p.goto(url)
  if (phrase === 'create') {
    await p.locator('#ob-create').click()
    await p.locator('#ob-continue').click()
  }
  await p.locator('#keychip code').waitFor()
  return p
}
const openRelays = async (p) => {
  if (await p.locator('#net-relays').isHidden()) {
    await p.locator('#keychip').click()
    await p.locator('#dd-relays').click()
  }
  await p.locator('#net-relays').waitFor({ state: 'visible' })
}
const closeRelays = async (p) => {
  if (!(await p.locator('#net-relays').isHidden())) {
    await p.locator('#relays-done').click()
    await p.waitForTimeout(400)
  }
}

try {
  const p = await newDevice(`http://127.0.0.1:${PORT_HTTP}/${HASH}/`, 'create')
  await sleep(1500)

  check('no "No relays configured" hint when deployed (the origin relay counts)',
    !/No relays configured/.test(await p.locator('#net-status-text').textContent()),
    await p.locator('#net-status-text').textContent())
  check('the empty library points at the seed (Enter my seed in key menu) and + Add slots',
    /No live slots on this device/.test(await p.locator('#lib-empty').textContent()) &&
    /Enter my seed in key menu/.test(await p.locator('#lib-empty').textContent()),
    await p.locator('#lib-empty').textContent())

  await openRelays(p)
  check('the ⚙ dialog shows the pinned origin relay (read-only row)',
    (await p.locator('#net-origin').textContent()).includes(ORIGIN_WS),
    await p.locator('#net-origin').textContent())
  check('the editable list (index 1+) does NOT contain the origin relay',
    !(await p.locator('#net-relays').inputValue()).includes(HASH),
    await p.locator('#net-relays').inputValue())
  check('the auto line says the deployment relay is always on',
    /deployment relay: same origin/.test(await p.locator('#net-auto').textContent()),
    await p.locator('#net-auto').textContent())

  await p.locator('#net-relays').fill('ws://127.0.0.1:1')
  await sleep(900)
  await closeRelays(p)
  await openRelays(p)
  check('editing from index 1 persists (and the origin relay is still pinned)',
    (await p.locator('#net-relays').inputValue()) === 'ws://127.0.0.1:1'
    && (await p.locator('#net-origin').textContent()).includes(ORIGIN_WS),
    `textarea=${await p.locator('#net-relays').inputValue()} origin=${await p.locator('#net-origin').textContent()}`)
  const stored = await p.evaluate(() => localStorage.getItem('keyslots.relays'))
  check('localStorage: the origin relay first, then the editable list',
    stored === `${ORIGIN_WS}\nws://127.0.0.1:1`, stored)
  await p.locator('#net-relays').fill(`${ORIGIN_WS}\nws://127.0.0.1:1`)
  await sleep(900)
  const stored2 = await p.evaluate(() => localStorage.getItem('keyslots.relays'))
  check('the origin relay cannot be duplicated into the editable list',
    stored2 === `${ORIGIN_WS}\nws://127.0.0.1:1`, stored2)
  await closeRelays(p)

  const p2 = await newDevice(`http://127.0.0.1:${PORT_HTTP}/`, 'create')
  await sleep(1500)
  check('a non-deployed page (/) still shows the "no relays" hint',
    /No relays configured/.test(await p2.locator('#net-status-text').textContent()),
    await p2.locator('#net-status-text').textContent())
  await openRelays(p2)
  check('…and the pinned relay row is hidden there',
    (await p2.locator('#net-origin').isVisible()) === false)
  check('…and its auto line is the no-origin one',
    /no relays\.json on this origin/.test(await p2.locator('#net-auto').textContent()),
    await p2.locator('#net-auto').textContent())
} finally {
  for (const c of ctxs) await c.close().catch(() => {})
  srv.close()
  for (const dir of profiles) { try { rmSync(dir, { recursive: true, force: true }) } catch { } }
}

if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1) }
console.log('\nall origin-relay checks passed')
process.exit(0)
