
import { chromium } from 'playwright-core'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const APP = 'file://' + join(here, '..', 'index.html')
const d = mkdtempSync(join(tmpdir(), 'ks-scrubber-'))

let passed = 0
const check = (name, ok) => {
  if (!ok) { console.error(`FAIL  ${name}`); process.exit(1) }
  passed++
  console.log(`PASS  ${name}`)
}

const FAKE = `
window.__fake = { players: [], loads: [] }
const STATES = { UNSTARTED: -1, ENDED: 0, PLAYING: 3, PAUSED: 2, CUED: 5 }
class FakePlayer {
  constructor(mount, cfg) {
    this.cfg = cfg
    this.videoId = cfg.videoId
    this.time = 0
    this.playing = false
    this.destroyed = false
    this.timer = null
    this.volume = 100
    this.volumeLog = []
    window.__fake.players.push(this)
    this.idx = window.__fake.players.length - 1
    const frame = document.createElement('div')
    frame.className = 'fake-yt-frame'
    if (mount.parentNode) mount.parentNode.replaceChild(frame, mount)
    else document.body.appendChild(frame)
    setTimeout(() => {
      if (!this.destroyed && this.cfg.events && this.cfg.events.onReady)
        this.cfg.events.onReady()
    }, 5)
  }
  loadVideoById(opts) {
    if (this.destroyed) return
    this.videoId = opts.videoId
    this.time = Math.max(0, Number(opts.startSeconds) || 0)
    window.__fake.loads.push({ p: this.idx, videoId: opts.videoId, start: this.time, at: Date.now() })
  }
  playVideo() {
    if (this.destroyed || this.playing) return
    this.playing = true
    this.timer = setInterval(() => { if (this.destroyed) return; this.time += 0.25 }, 250)
  }
  pauseVideo() { this.playing = false; if (this.timer) { clearInterval(this.timer); this.timer = null } }
  setVolume(v) { if (this.destroyed) return; this.volume = v; this.volumeLog.push(v) }
  getVolume() { return this.volume }
  isMuted() { return false }
  getCurrentTime() { return this.time }
  getPlayerState() { return this.destroyed ? -1 : (this.playing ? STATES.PLAYING : STATES.PAUSED) }
  seekTo(t) { if (!this.destroyed) this.time = Number(t) || 0 }
  getVideoData() { return { title: 'FAKE ' + this.videoId } }
  destroy() { this.destroyed = true; this.playing = false; if (this.timer) { clearInterval(this.timer); this.timer = null } }
}
window.YT = { Player: FakePlayer, PlayerState: STATES }
`

const ctx = await chromium.launchPersistentContext(d, {
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  colorScheme: 'dark',
  headless: true,
})
await ctx.addInitScript(FAKE)
const p = await ctx.newPage()

await p.goto(APP)
await p.locator('#ob-create').click()
await p.locator('#ob-phrase').waitFor()
await p.locator('#ob-continue').click()
await p.locator('#keychip code').waitFor()

const vseg = () => p.locator('.video-block').nth(0).locator('.seg-list .list-group-item')
await p.locator('#btn-add-story').first().click()
await p.locator('#video-ui').waitFor({ state: 'visible' })
await p.locator('.video-block').nth(0).locator('.vid-in').fill('https://www.youtube.com/watch?v=aaaaaaaaaaa')
await p.locator('#seg-title').fill('Scrub video')
const r1 = vseg().nth(0)
await r1.locator('input').nth(0).fill('0')
await r1.locator('input').nth(1).fill('10')
await r1.locator('input').nth(2).fill('seg')
await p.waitForFunction(() => {
  const pl = window.__fake.players
  return pl.length > 0 && !pl[pl.length - 1].destroyed
}, null, { timeout: 5000 })
await r1.locator('input').nth(0).click()
await p.waitForFunction(() => !document.getElementById('seg-scrubber').hidden, null, { timeout: 5000 })

const bounds = await p.evaluate(() => {
  const r = document.getElementById('seg-scrub-range')
  return {
    min: r.min, max: r.max,
    label: document.getElementById('seg-scrub-label').textContent,
    start: document.getElementById('seg-scrub-start').textContent,
    end: document.getElementById('seg-scrub-end').textContent,
  }
})
check('the scrubber track is the segment [0, 10], not the whole video', bounds.min === '0' && bounds.max === '10')
check('the scrubber labels the segment and its bounds (name + 0s / 10s)',
  /seg/.test(bounds.label) && bounds.start === '0s' && bounds.end === '10s')

const releaseAt = (val) => p.evaluate((v) => {
  const r = document.getElementById('seg-scrub-range')
  r.value = String(v)
  r.dispatchEvent(new Event('change'))
}, val)
const ptime = () => p.evaluate(() => {
  const pl = window.__fake.players
  const pr = pl[pl.length - 1]
  return pr && !pr.destroyed ? pr.time : null
})

await releaseAt(5)
await p.waitForFunction(() => {
  const pl = window.__fake.players
  const pr = pl[pl.length - 1]
  return !pr.destroyed && Math.abs(pr.time - 5) < 0.3
}, null, { timeout: 5000 })
check('dragging the slider to 5 s and releasing seeks the player there (readout 5s)',
  (await ptime()) >= 4.7 && (await p.locator('#player-time').textContent()) === '5s')

await p.locator('#seg-nudge-fwd').click()
await p.waitForFunction(() => {
  const pl = window.__fake.players
  const pr = pl[pl.length - 1]
  return !pr.destroyed && Math.abs(pr.time - 5.5) < 0.2
}, null, { timeout: 5000 })
check('+0.5 s nudge steps the player forward (5 -> ~5.5 s)', (await ptime()) >= 5.3)

await p.locator('#seg-nudge-back').click()
await p.waitForFunction(() => {
  const pl = window.__fake.players
  const pr = pl[pl.length - 1]
  return !pr.destroyed && Math.abs(pr.time - 5) < 0.2
}, null, { timeout: 5000 })
check('-0.5 s nudge steps the player back (~5.5 -> 5 s)', (await ptime()) <= 5.2)

await r1.locator('input').nth(1).fill('8')
await p.waitForFunction(() => document.getElementById('seg-scrub-range').max === '8', null, { timeout: 5000 })
check('tightening the segment end (10 -> 8 s) re-fits the scrubber (max = 8)',
  (await p.evaluate(() => document.getElementById('seg-scrub-range').max)) === '8')

await r1.locator('input').nth(0).fill('9')
await p.waitForFunction(() => document.getElementById('seg-scrubber').hidden, null, { timeout: 5000 })
check('an invalid segment (start >= end) hides the scrubber', true)

await r1.locator('input').nth(0).fill('0')
await r1.locator('input').nth(1).fill('10')
await r1.locator('input').nth(0).click()
await p.waitForFunction(() => !document.getElementById('seg-scrubber').hidden, null, { timeout: 5000 })
await p.evaluate(() => {
  const pl = window.__fake.players
  pl[pl.length - 1].pauseVideo()
  pl[pl.length - 1].time = 7
})
await p.locator('#player-time-set').click()
await p.waitForFunction(() => /Set field to 7/.test(document.getElementById('net-status-text').textContent), null, { timeout: 5000 })
check('↙ set drops the paused player time (7 s) into the focused start field',
  (await r1.locator('input').nth(0).inputValue()) === '7')

await p.locator('.video-block').nth(0).locator('button', { hasText: '+ Add segment' }).click()
const r2 = vseg().nth(1)
await r2.locator('input').nth(0).fill('20')
await r2.locator('input').nth(1).fill('30')
await r2.locator('input').nth(2).fill('seg2')
await r2.locator('button', { hasText: /^🔓$/ }).click()
await p.waitForFunction(() => document.getElementById('seg-scrub-range').max === '10', null, { timeout: 5000 })
check('locking a segment does not move the scrubber (still on the first, 7–10)',
  (await p.evaluate(() => document.getElementById('seg-scrub-range').max)) === '10')
await r2.locator('button', { hasText: /^🔒$/ }).click()
await p.waitForFunction(() => {
  const r = document.getElementById('seg-scrub-range')
  return r.min === '20' && r.max === '30'
}, null, { timeout: 5000 })
check('unlocking a segment switches the scrubber to it (20–30)', true)

console.log(`\n${passed} checks passed — the shared segment scrubber works.`)
await ctx.close()
