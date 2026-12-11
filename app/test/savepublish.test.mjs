
import { chromium } from 'playwright-core'
import { startRelay } from '../../relay/src/relay.mjs'
import { fetchLink, fetchPrivate } from '../src/net.js'
import { deriveIdentity } from '../src/identity.js'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const APP_DIR = join(here, '..')
const PORT_HTTP = 4893
const POW = 8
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

const relay = await startRelay({ port: 0, dataDir: mkdtempSync(join(tmpdir(), 'ks-sp-relay-')), powBits: POW })
const RELAY_WS = `ws://127.0.0.1:${relay.wss.address().port}`
const URL_A = `http://127.0.0.1:${PORT_HTTP}/`

const profile = mkdtempSync(join(tmpdir(), 'ks-sp-profile-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
})
const p = await ctx.newPage()
p.on('dialog', (d) => d.accept())

try {
  await p.goto(URL_A)
  await p.locator('#ob-create').click()
  await p.locator('#ob-phrase').waitFor()
  await p.locator('#ob-continue').click()
  await p.locator('#keychip code').waitFor()

  await p.locator('#keychip').click()
  await p.locator('#dd-relays').click()
  await p.locator('#net-relays').waitFor({ state: 'visible' })
  await p.locator('#net-relays').fill(RELAY_WS)
  await p.locator('#relays-done').click()
  await p.locator('#relays-modal').waitFor({ state: 'hidden' })
  await p.waitForTimeout(2500)

  const vseg = () => p.locator('.video-block').nth(0).locator('.seg-list .list-group-item')
  await p.locator('#btn-add-story').first().click()
  await p.locator('#video-ui').waitFor({ state: 'visible' })
  await p.locator('.video-block').nth(0).locator('.vid-in').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  await p.locator('#seg-title').fill('Private First Video')
  const r1 = vseg().nth(0)
  await r1.locator('input').nth(0).fill('0')
  await r1.locator('input').nth(1).fill('20')
  await r1.locator('input').nth(2).fill('only segment')

  check('a fresh record offers the explicit Publish button (not a Share one)',
    (await p.locator('#btn-publish').isVisible()) === true &&
    (await p.locator('#btn-unpublish').isVisible()) === false &&
    (await p.locator('#link-box').isVisible()) === false)

  await p.locator('#seg-note').fill('watch for the cut at 0:14')
  check('the publish-note checkbox is unchecked by default (the note is private)',
    (await p.locator('#seg-note-public').isChecked()) === false)
  await p.locator('#seg-note-public').check()
  await p.locator('#btn-save').click()
  await eventually(async () => {
    const s = await p.locator('#save-status').textContent()
    return /Saved privately/.test(s) ? s : null
  }, 'the private save')
  const saveMsg = await p.locator('#save-status').textContent()
  check('Save with relays configured does NOT publish (it saves privately)',
    /Saved privately \(not public\)/.test(saveMsg), saveMsg)
  check('the link box does NOT appear on a private save',
    (await p.locator('#link-box').isVisible()) === false)

  const rec0 = await eventually(async () => {
    const all = await idbAll(p, 'records')
    return all.find((x) => x.title === 'Private First Video') || null
  }, 'the saved record in IndexedDB')
  const hash1 = rec0.hash
  check('the saved record has a stable mined id (16 hex) before any publish',
    /^[0-9a-f]{32}$/.test(hash1), hash1)
  check('the note is stored on the record as PUBLIC (the checkbox was checked)',
    rec0.note === 'watch for the cut at 0:14' && !('privateNote' in rec0),
    JSON.stringify(rec0.note))

  const pubAfterSave = await fetchLink(RELAY_WS, hash1)
  check('after a private Save the PUBLIC room on the relay is EMPTY (no public link exists)',
    pubAfterSave.state === 'missing', pubAfterSave.state)
  const phrase = await p.evaluate(() => localStorage.getItem('keyslots.phrase'))
  const ident = await deriveIdentity(phrase)
  const vaultAfterSave = await fetchPrivate(RELAY_WS, ident)
  const vidOf = (v) => (v.record && v.record.hash) || v.hash
  check('after a private Save the VAULT holds a copy (recovery works without publishing)',
    vaultAfterSave.some((v) => vidOf(v) === hash1 && v.record),
    JSON.stringify(vaultAfterSave.map(vidOf)))

  await p.locator('#btn-publish').click()
  const pubMsg = await eventually(async () => {
    const s = await p.locator('#net-status-text').textContent()
    return /Published ✓/.test(s) ? s : null
  }, 'the publish to complete')
  check('Publish says who can view: "everybody with this link can view these slots"',
    /Published ✓ to all 1 relay/.test(pubMsg) && /everybody with this link can view these slots/.test(pubMsg),
    pubMsg)
  check('the link box appears with the link and its copy button after publishing',
    (await p.locator('#link-box').isVisible()) &&
    (await p.locator('#btn-copy-link').isVisible()) &&
    (await p.locator('#link-anchor').textContent()).includes('l='))
  const pubHash = await p.evaluate(() =>
    document.getElementById('link-anchor').textContent.match(/l=([0-9a-f]{32})/)[1])
  check('publishing did not re-key: the link uses the id mined at save time', pubHash === hash1,
    `${pubHash} vs ${hash1}`)
  const pubVerdict = await fetchLink(RELAY_WS, hash1)
  check('the relay now serves the link as verified', pubVerdict.state === 'verified', pubVerdict.state)
  check('the relay serves the note with the record',
    pubVerdict.record && pubVerdict.record.note === 'watch for the cut at 0:14',
    JSON.stringify(pubVerdict.record && pubVerdict.record.note))
  check('after Publish the staged buttons swap: no Publish, Delete public link instead',
    (await p.locator('#btn-publish').isVisible()) === false &&
    (await p.locator('#btn-unpublish').isVisible()) === true)

  await p.locator('#nav a', { hasText: 'My Slots' }).click()
  check('the library shows the note under the title',
    (await p.locator('li.link-item', { hasText: 'Private First Video' })
      .locator('.link-note').textContent()) === 'watch for the cut at 0:14')
  await p.locator('li.link-item', { hasText: 'Private First Video' }).first()
    .locator('a', { hasText: 'Edit' }).click()
  await p.locator('#video-ui').waitFor({ state: 'visible' })
  check('entering edit mode locks the old slots (the update default)',
    (await vseg().nth(0).locator('button', { hasText: '🔒' }).count()) === 1)
  check('…from a fresh copy of the record (the values are there)',
    (await vseg().nth(0).locator('input').nth(1).inputValue()) === '20')
  await p.locator('#seg-title').fill('Private First Video (v2)')
  await p.locator('#btn-save').click()
  const revMsg = await eventually(async () => {
    const s = await p.locator('#net-status-text').textContent()
    return /revision is published/.test(s) ? s : null
  }, 'the revision to publish')
  check('Save on a published record publishes a revision (the live link is updated)',
    /revision is published/.test(revMsg), revMsg)
  check('Save does not reset the editor: the lock survives and the fields keep their values',
    (await vseg().nth(0).locator('button', { hasText: '🔒' }).count()) === 1 &&
    (await p.locator('#seg-title').inputValue()) === 'Private First Video (v2)' &&
    (await vseg().nth(0).locator('input').nth(1).inputValue()) === '20')
  const hash2 = await p.evaluate(() =>
    document.getElementById('link-anchor').textContent.match(/l=([0-9a-f]{32})/)[1])
  check('the save kept the SAME hash (the public link did not re-key)', hash1 === hash2,
    `${hash1} vs ${hash2}`)
  const recs = await eventually(async () => {
    const all = await idbAll(p, 'records')
    return all.filter((x) => x.title && x.title.startsWith('Private First Video'))
  }, 'records after the revision')
  check('IndexedDB holds exactly ONE record for it (no orphaned draft)',
    recs.length === 1 && recs[0].hash === hash1,
    JSON.stringify(recs.map((r) => r.hash)))
  check('the revision kept the note (the editor field survived the save)',
    recs.length === 1 && recs[0].note === 'watch for the cut at 0:14',
    JSON.stringify(recs[0] && recs[0].note))

  await p.goto(URL_A)
  await p.locator('#keychip code').waitFor()
  await eventually(async () =>
    (await p.locator('li.link-item', { hasText: 'Private First Video (v2)' }).count()) === 1,
    'the library after reload')
  const afterReload = await idbAll(p, 'records')
  check('after reload: still one record, same hash',
    afterReload.length === 1 && afterReload[0].hash === hash1,
    JSON.stringify(afterReload.map((r) => [r.title, r.hash])))

  await p.locator('li.link-item', { hasText: 'Private First Video (v2)' }).first()
    .locator('a', { hasText: 'Edit' }).click()
  await p.locator('#video-ui').waitFor({ state: 'visible' })
  check('an open published record offers Delete public link (and no Publish)',
    (await p.locator('#btn-unpublish').isVisible()) === true &&
    (await p.locator('#btn-publish').isVisible()) === false)
  await p.locator('#btn-unpublish').click()
  const unpMsg = await eventually(async () => {
    const s = await p.locator('#net-status-text').textContent()
    return /Public link removed ✓/.test(s) ? s : null
  }, 'the unpublish to complete')
  check('Delete public link reports the takedown (and that the local copy is kept)',
    /Public link removed ✓ \(1\/1 relays\)/.test(unpMsg) && /kept/.test(unpMsg), unpMsg)
  check('the link box hides after the takedown', (await p.locator('#link-box').isVisible()) === false)
  const deadVerdict = await fetchLink(RELAY_WS, hash1)
  check('the relay now serves the link as deleted (tombstone — final)',
    deadVerdict.state === 'deleted', deadVerdict.state)
  await p.locator('#nav a', { hasText: 'My Slots' }).click()
  await eventually(async () =>
    (await p.locator('li.link-item', { hasText: 'Private First Video (v2)' }).count()) === 1,
    'the local copy after unpublish')
  check('the local copy stays in the library after Delete public link', true)
  check('an unpublished record offers Publish again (its id is dead, a new link can be minted)',
    (await p.locator('li.link-item', { hasText: 'Private First Video (v2)' }).first()
      .locator('button', { hasText: '🌐 Publish' }).count()) === 1)

  await p.locator('#keychip').click()
  await p.locator('#dd-relays').click()
  await p.locator('#btn-sync').click()
  await p.locator('#relays-done').click()
  const syncMsg = await eventually(async () => {
    const s = await p.locator('#net-status-text').textContent()
    return /^Library synced/.test(s) ? s : null
  }, 'the post-unpublish sync')
  check('a sync after the takedown is clean (no relay refused a write)',
    !/did not confirm/.test(syncMsg), syncMsg)
  check('…and the kept local copy survived the sync (the tombstone did not prune it)',
    (await p.locator('li.link-item', { hasText: 'Private First Video (v2)' }).count()) === 1)

  await p.locator('li.link-item', { hasText: 'Private First Video (v2)' }).first()
    .locator('button', { hasText: '🌐 Publish' }).click()
  const repubMsg = await eventually(async () => {
    const s = await p.locator('#net-status-text').textContent()
    return /Published ✓/.test(s) ? s : null
  }, 'the re-publish to complete')
  check('re-publishing a deleted link mints a NEW link (the old id is final-dead)',
    /Published ✓ to all 1 relay \(new link — the previous one was deleted\)/.test(repubMsg), repubMsg)
  check('the list item drops its Publish button right after publishing (no reload needed)',
    (await p.locator('li.link-item', { hasText: 'Private First Video (v2)' }).first()
      .locator('button', { hasText: '🌐 Publish' }).count()) === 0)
  const hash3 = await p.evaluate(() =>
    document.getElementById('link-anchor').textContent.match(/l=([0-9a-f]{32})/)[1])
  check('the new link has a different id than the dead one', hash3 !== hash1 && /^[0-9a-f]{32}$/.test(hash3),
    `${hash3} vs ${hash1}`)
  const [oldNow, newNow] = await Promise.all([fetchLink(RELAY_WS, hash1), fetchLink(RELAY_WS, hash3)])
  check('the old id stays dead while the new one is verified',
    oldNow.state === 'deleted' && newNow.state === 'verified',
    `${oldNow.state} / ${newNow.state}`)
  const finalRecs = await idbAll(p, 'records')
  check('IndexedDB holds the re-keyed record once (the dead local copy was replaced)',
    finalRecs.length === 1 && finalRecs[0].hash === hash3,
    JSON.stringify(finalRecs.map((r) => r.hash)))

  await p.evaluate(() => localStorage.removeItem('keyslots.relays'))
  await p.goto(URL_A)
  await p.locator('#keychip code').waitFor()
  await p.locator('#btn-add-story').first().click()
  await p.locator('#video-ui').waitFor({ state: 'visible' })
  await p.locator('#seg-title').fill('Local Only Slot')
  await p.locator('.video-block').nth(0).locator('.vid-in').fill('https://youtu.be/dQw4w9WgXcQ')
  const c1 = p.locator('.video-block').nth(0).locator('.seg-list .list-group-item').nth(0)
  await c1.locator('input[type=number]').nth(0).fill('0')
  await c1.locator('input[type=number]').nth(1).fill('10')
  await c1.locator('input[type=text]').fill('local')
  await p.locator('#btn-save').click()
  await p.waitForTimeout(500)
  const localStatus = await p.locator('#save-status').textContent()
  check('without relays, Save stays local and says a relay is needed to publish',
    /no relays configured/.test(localStatus), localStatus)
  check('…and the Publish button is still offered (explicit, never automatic)',
    (await p.locator('#btn-publish').isVisible()) === true)
} finally {
  await ctx.close().catch(() => {})
  srv.close()
  relay.star.close(); relay.wss.close()
  await sleep(150)
  try { rmSync(profile, { recursive: true, force: true }) } catch { }
}

if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1) }
console.log('\nall save-publish checks passed')
process.exit(0)
