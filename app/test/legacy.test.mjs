
import { chromium } from 'playwright-core'
import { randomPhrase, deriveIdentity, verifyRecord } from '../src/identity.js'
import { addSegment, mineRecord, verifyHash, POW_BITS } from '../src/model.js'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const APP_DIR = join(here, '..')
const PORT_HTTP = 4894
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : `  [${extra}]`}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const eventually = async (fn, what, ms = 20000) => {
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

const phrase = randomPhrase()
const ident = await deriveIdentity(phrase)
const legacy = {
  type: 'group', title: 'Legacy Link', videoId: 'dQw4w9WgXcQ', segments: [],
  author: ident.fingerprint, createdTs: 1700000000000, updatedTs: 1700000000000,
}
addSegment(legacy, { start: 0, end: 20, name: 'old segment' })
mineRecord(legacy, POW_BITS)
ident.signRecord(legacy)
check('seeded record is genuinely old-format (no v) yet valid (hash + signature)',
  !('v' in legacy) && verifyHash(legacy) && verifyRecord(legacy))
const legacyHash = legacy.hash

const profile = mkdtempSync(join(tmpdir(), 'ks-legacy-profile-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
})
const p = await ctx.newPage()
p.on('dialog', (d) => d.accept())

try {
  await p.goto(`http://127.0.0.1:${PORT_HTTP}/`)
  await p.locator('#ob-create').click()
  await p.locator('#ob-phrase').waitFor()
  await p.evaluate(async ({ phrase, rec }) => {
    localStorage.setItem('keyslots.phrase', phrase)
    return new Promise((res) => {
      const req = indexedDB.open('keyslots', 2)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'hash' })
        if (!db.objectStoreNames.contains('inits')) db.createObjectStore('inits', { keyPath: 'hash' })
      }
      req.onsuccess = () => {
        const tx = req.result.transaction('records', 'readwrite')
        tx.objectStore('records').put(rec)
        tx.oncomplete = () => res(true)
        tx.onerror = () => res(false)
      }
      req.onerror = () => res(false)
    })
  }, { phrase, rec: legacy })
  await p.reload()
  await p.locator('#keychip code').waitFor()
  const li = p.locator('li.link-item', { hasText: 'Legacy Link' })
  await li.waitFor({ state: 'visible' })

  check('the library is NOT empty: the old-format record shows after versioning',
    (await li.count()) === 1)
  check('…under the SAME hash (its address did not move)',
    (await li.first().getAttribute('data-hash')) === legacyHash,
    `${await li.first().getAttribute('data-hash')} vs ${legacyHash}`)
  const afterLoad = (await idbAll(p, 'records')).find((x) => x.hash === legacyHash)
  check('…is NOT retrofitted with v on load (still old-format, reads as v1)',
    afterLoad && !('v' in afterLoad))
  check('…is fully operable: it offers Publish exactly like before',
    (await li.first().locator('button', { hasText: '🌐 Publish' }).count()) === 1)
} finally {
  await ctx.close()
  srv.close()
  try { rmSync(profile, { recursive: true, force: true }) } catch { }
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
