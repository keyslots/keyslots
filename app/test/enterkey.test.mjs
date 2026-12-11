
import { chromium } from 'playwright-core'
import { randomPhrase, deriveIdentity } from '../src/identity.js'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const APP_DIR = join(here, '..')
const PORT_HTTP = 4895
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : `  [${extra}]`}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function eventually(fn, what, ms = 20000) {
  const t0 = Date.now()
  for (;;) {
    try { const v = await fn(); if (v) return v } catch { }
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for: ' + what)
    await sleep(150)
  }
}
const idbAll = (page, store) => page.evaluate(async (s) => {
  return new Promise((res) => {
    const req = indexedDB.open('keyslots')
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction(s, 'readonly')
      const rq = tx.objectStore(s).getAll()
      rq.onsuccess = () => res(rq.result)
      rq.onerror = () => res([])
    }
    req.onerror = () => res([])
  })
}, store)
const chipFp = (page) => page.evaluate(() => document.querySelector('#keychip code').textContent.trim())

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

const profile = mkdtempSync(join(tmpdir(), 'ks-enterkey-profile-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
})
const p = await ctx.newPage()
p.on('dialog', (d) => d.accept())

async function enterKey(phrase) {
  await p.locator('#keychip').click()
  await p.locator('#dd-enterkey').click()
  await p.locator('#enterkey-modal').waitFor({ state: 'visible' })
  await p.locator('#enterkey-phrase').fill(phrase)
  await p.locator('#enterkey-use').click()
}

try {
  await p.goto(`http://127.0.0.1:${PORT_HTTP}/`)
  await p.locator('#ob-create').click()
  await p.locator('#ob-phrase').waitFor()
  const phraseA = await p.locator('#ob-phrase').textContent()
  await p.locator('#ob-continue').click()
  await p.locator('#keychip code').waitFor()
  const fpA = (await deriveIdentity(phraseA)).fingerprint
  check('onboarded under key A', (await chipFp(p)) === fpA)

  const vseg = () => p.locator('.video-block').nth(0).locator('.seg-list .list-group-item')
  await p.locator('#btn-add-story').first().click()
  await p.locator('#video-ui').waitFor({ state: 'visible' })
  await p.locator('.video-block').nth(0).locator('.vid-in').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  await p.locator('#seg-title').fill('Mine Under A')
  await vseg().nth(0).locator('input').nth(0).fill('0')
  await vseg().nth(0).locator('input').nth(1).fill('15')
  await p.locator('#btn-save').click()
  await eventually(async () => {
    const s = await p.locator('#save-status').textContent()
    return /Saved (privately|on this device)/.test(s) ? s : null
  }, 'the private save')
  const recA = (await idbAll(p, 'records')).find((x) => x.title === 'Mine Under A')
  check('key A has a saved record', !!recA && recA.author === fpA)

  await p.locator('#keychip').click()
  const enterItem = p.locator('#dd-enterkey')
  check('the key menu offers “Enter my seed”',
    (await enterItem.count()) === 1 && (await enterItem.textContent()).includes('Enter my seed'))

  await enterItem.click()
  await p.locator('#enterkey-modal').waitFor({ state: 'visible' })
  await p.locator('#enterkey-phrase').fill('this is not a valid twelve word phrase at all ok')
  await p.locator('#enterkey-use').click()
  await eventually(async () => {
    const e = await p.locator('#enterkey-error').textContent()
    return e && /not a valid 12-word phrase/.test(e) ? e : null
  }, 'the invalid-phrase error')
  check('an invalid phrase shows an error and keeps the current key', (await chipFp(p)) === fpA)
  await p.locator('#enterkey-modal [data-bs-dismiss="modal"]').click()
  await p.locator('#enterkey-modal').waitFor({ state: 'hidden' })

  const phraseB = randomPhrase()
  const fpB = (await deriveIdentity(phraseB)).fingerprint
  await enterKey(phraseB)
  await eventually(async () => (await chipFp(p)) === fpB ? true : null, 'the switch to key B')
  check('entering another phrase switches this device’s identity', (await chipFp(p)) === fpB)
  check('…and local records STAY on the device (they keep their original author)',
    ((await idbAll(p, 'records')).find((x) => x.title === 'Mine Under A'))?.author === fpA)
  check('…but they are NOT visible under the new seed (the library is per-seed)',
    (await p.locator('li.link-item', { hasText: 'Mine Under A' }).count()) === 0)

  await enterKey(phraseA)
  await eventually(async () => (await chipFp(p)) === fpA ? true : null, 'the switch back to key A')
  check('entering the old phrase brings the old identity back', (await chipFp(p)) === fpA, `chip=${await chipFp(p)}`)
  check('…and the library is back under it (the record is mine again)',
    ((await idbAll(p, 'records')).find((x) => x.title === 'Mine Under A'))?.author === fpA &&
    (await p.locator('li.link-item', { hasText: 'Mine Under A' }).count()) === 1)
  check('the library is NOT empty after switching back',
    (await p.locator('li.link-item').count()) >= 1)

  await enterKey(phraseA)
  await eventually(async () => {
    const s = await p.locator('#net-status-text').textContent()
    return s && /already this device/.test(s) ? s : null
  }, 'the already-this-key notice')
  check('entering the current phrase is a calm no-op', (await chipFp(p)) === fpA)
} finally {
  await ctx.close()
  srv.close()
  try { rmSync(profile, { recursive: true, force: true }) } catch { }
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
