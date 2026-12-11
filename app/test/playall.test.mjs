
import { chromium } from 'playwright-core'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const APP = 'file://' + join(here, '..', 'index.html')
const d = mkdtempSync(join(tmpdir(), 'ks-playall-'))

let passed = 0
const check = (name, ok) => {
  if (!ok) { console.error(`FAIL  ${name}`); process.exit(1) }
  passed++
  console.log(`PASS  ${name}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
    this.muted = false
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
    this.time = Math.max(0, Math.floor(Number(opts.startSeconds) || 0))
    // record the overlay state AT the moment of the switch: the app sets
    // it back to 0 only after loadVideoById returns, so '1' here proves the
    // switch happened under the black
    const ov = document.querySelector('.ks-transition')
    window.__fake.loads.push({
      p: this.idx, videoId: opts.videoId, start: this.time, at: Date.now(),
      overlayOpacity: ov ? ov.style.opacity : null,
    })
  }
  playVideo() {
    if (this.destroyed || this.playing) return
    this.playing = true
    this.timer = setInterval(() => {
      if (this.destroyed) return
      this.time += 0.25
    }, 250)
  }
  pauseVideo() {
    this.playing = false
    if (this.timer) { clearInterval(this.timer); this.timer = null }
  }
  setVolume(v) { if (this.destroyed) return; this.volume = v; this.volumeLog.push(v) }
  getVolume() { return this.volume }
  isMuted() { return this.muted }
  getCurrentTime() { return this.time }
  getPlayerState() { return this.destroyed ? -1 : (this.playing ? STATES.PLAYING : STATES.PAUSED) }
  seekTo(t) { if (!this.destroyed) this.time = Number(t) || 0 }
  getVideoData() { return { title: 'FAKE ' + this.videoId } }
  destroy() {
    this.destroyed = true
    this.playing = false
    if (this.timer) { clearInterval(this.timer); this.timer = null }
  }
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
await p.locator('#seg-title').fill('Test video')
const r1 = vseg().nth(0)
await r1.locator('input').nth(0).fill('0')
await r1.locator('input').nth(1).fill('3')
await r1.locator('input').nth(2).fill('a')
await p.locator('.video-block').nth(0).locator('button', { hasText: '+ Add segment' }).click()
const r2 = vseg().nth(1)
await r2.locator('input').nth(0).fill('3')
await r2.locator('input').nth(1).fill('6')
await r2.locator('input').nth(2).fill('b')
check('video editor: a single video is ONE block ("+ Add video" is how you make it a story)',
  (await p.locator('.video-block').count()) === 1 && (await p.locator('#btn-add-video-layer').isVisible()))

const theme = await p.evaluate(() => ({
  bg: getComputedStyle(document.body).backgroundColor,
  label: getComputedStyle(document.querySelector('#video-layers .video-idx')).color,
}))
check('the editor page is dark like the player (black background, light text)',
  theme.bg === 'rgb(0, 0, 0)' && theme.label === 'rgb(207, 214, 228)')

await p.waitForFunction(() => {
  const pl = window.__fake.players
  return pl.length > 0 && pl[pl.length - 1] && !pl[pl.length - 1].destroyed
}, null, { timeout: 5000 })
await p.evaluate(() => {
  const pl = window.__fake.players
  const pr = pl[pl.length - 1]
  pr.pauseVideo()
  pr.time = 12.5
})
await p.waitForFunction(() => document.getElementById('player-time').textContent === '12.5s',
  null, { timeout: 3000 })
const tb = await p.evaluate(() => ({
  time: document.getElementById('player-time').textContent,
  copyVisible: document.getElementById('player-time-copy').offsetParent !== null,
  stateGone: !document.getElementById('player-time-state'),
}))
check('the time bar shows the player’s paused time (12.5s — the number with its unit)', tb.time === '12.5s')
check('the copy button sits next to the time (intuitive — no status sentence needed)', tb.copyVisible)
check('the old “paused — copy the time” status text is gone', tb.stateGone)

await vseg().nth(0)
  .locator('button', { hasText: /^▶1$/ }).click()
await p.waitForFunction(() => {
  const pl = window.__fake.players
  const pr = pl[pl.length - 1]
  return !pr.destroyed && !pr.playing && pr.time >= 2.9 && pr.time <= 3.6
}, null, { timeout: 10000 })
check('▶1: played just that clip (0–3 s) and paused at its end', true)

await vseg().nth(1).locator('input').nth(0).fill('')
await vseg().nth(1)
  .locator('button', { hasText: /^-5$/ }).click()
await p.waitForFunction(() => document.getElementById('net-status').className.includes('alert-danger'),
  null, { timeout: 3000 })
check('an error status renders as a Bootstrap alert (the app’s style, not a bare sentence)', true)
await vseg().nth(1).locator('input').nth(0).fill('3')

await p.locator('#nav a', { hasText: 'My Slots' }).click()
await p.locator('#view-library').waitFor({ state: 'visible' })
check('switching tabs clears the previous view’s status (the old error no longer hangs)',
  (await p.locator('#net-status-text').textContent()).trim() === '')
const lib = await p.evaluate(() => ({
  bg: getComputedStyle(document.body).backgroundColor,
  h1: getComputedStyle(document.querySelector('#view-library h1')).color,
  input: getComputedStyle(document.getElementById('open-link')).backgroundColor,
}))
check('the library (My Slots) is dark like the rest of the app (black page, white title, dark inputs)',
  lib.bg === 'rgb(0, 0, 0)' && lib.h1 === 'rgb(255, 255, 255)' && lib.input === 'rgb(20, 23, 31)')
await p.evaluate(() => { location.hash = '#/video/new' })
await p.locator('#video-ui').waitFor({ state: 'visible' })
check('coming back to the editor keeps the draft (the rows survived the tab switch)',
  (await vseg().count()) === 2)

check('each editor row offers ▶1 (just this clip), -5 (opening 5 s), +5 (closing 5 s), ⇄ (transition), ▶ (from here)',
  (await p.locator('.video-block .seg-list button', { hasText: /^▶1$/ }).count()) === 2 &&
  (await p.locator('.video-block .seg-list button', { hasText: /^-5$/ }).count()) === 2 &&
  (await p.locator('.video-block .seg-list button', { hasText: /^\+5$/ }).count()) === 2 &&
  (await p.locator('.video-block .seg-list button', { hasText: /^⇄$/ }).count()) === 2 &&
  (await p.locator('.video-block .seg-list button', { hasText: /^▶$/ }).count()) === 2)

{
  const before = await p.evaluate(() => window.__fake.players.length)
  await vseg().nth(1).locator('button', { hasText: /^-5$/ }).click()
  await p.waitForFunction(() => /Opening preview finished\./.test(document.getElementById('net-status-text').textContent),
    null, { timeout: 25000 })
  await p.waitForFunction(() => {
    const pl = window.__fake.players
    const last = pl[pl.length - 1]
    return last && !last.destroyed && last.videoId === 'aaaaaaaaaaa' && last.time >= 5.5
  }, null, { timeout: 5000 })
  const o5 = await p.evaluate((b) => {
    const pl = window.__fake.players
    const preview = pl.slice(b)[0]
    const loads = window.__fake.loads.filter((l) => l.p === pl.indexOf(preview))
    return {
      startedAt: loads.length ? loads[0].start : null,
      videoId: loads.length ? loads[0].videoId : null,
      endedAt: preview ? preview.time : null,
      reused: preview ? !preview.destroyed : false,
      noNewPlayer: pl.length === b + 1,
    }
  }, before)
  check('-5: the opening preview starts AT the clip start (3 s), not in the previous clip', o5.startedAt === 3 && o5.videoId === 'aaaaaaaaaaa')
  check('-5: it plays to the clip end (6 s) — a 3 s clip is under the 5 s cap, so it plays whole', o5.endedAt >= 5.5)
  check('-5: the SAME player is reused as the editor — it pauses at ~6 s with no restart and no reset to 0', o5.reused && o5.noNewPlayer && o5.endedAt >= 5.5)
}

{
  const before = await p.evaluate(() => window.__fake.players.length)
  await vseg().nth(1).locator('button', { hasText: /^\+5$/ }).click()
  await p.waitForFunction(() => /Closing preview finished\./.test(document.getElementById('net-status-text').textContent),
    null, { timeout: 25000 })
  await p.waitForFunction(() => {
    const pl = window.__fake.players
    const last = pl[pl.length - 1]
    return last && !last.destroyed && last.videoId === 'aaaaaaaaaaa'
  }, null, { timeout: 5000 })
  const c5 = await p.evaluate((b) => {
    const pl = window.__fake.players
    const preview = pl.slice(b)[0]
    const loads = window.__fake.loads.filter((l) => l.p === pl.indexOf(preview))
    return {
      startedAt: loads.length ? loads[0].start : null,
      endedAt: preview ? preview.time : null,
      reused: preview ? !preview.destroyed : false,
      noNewPlayer: pl.length === b + 1,
    }
  }, before)
  check('+5: the closing preview of a short (3 s) clip is the whole clip, ending at 6 s', c5.startedAt === 3 && c5.endedAt >= 5.5)
  check('+5: the SAME player is reused as the editor — it pauses at ~6 s with no restart', c5.reused && c5.noNewPlayer && c5.endedAt >= 5.5)
}

{
  const before = await p.evaluate(() => window.__fake.players.length)
  await vseg().nth(0).locator('button', { hasText: /^⇄$/ }).click()
  await p.waitForFunction(() => /Transition preview finished\./.test(document.getElementById('net-status-text').textContent),
    null, { timeout: 25000 })
  await p.waitForFunction(() => {
    const pl = window.__fake.players
    const last = pl[pl.length - 1]
    return last && !last.destroyed && last.videoId === 'aaaaaaaaaaa'
  }, null, { timeout: 5000 })
  const tr = await p.evaluate((b) => {
    const pl = window.__fake.players
    const preview = pl.slice(b)[0]
    const loads = window.__fake.loads.filter((l) => l.p === pl.indexOf(preview))
    return {
      crossed: loads.some((l) => l.start === 3 && l.videoId === 'aaaaaaaaaaa'),
      faded: preview ? Math.min(...preview.volumeLog) === 0 : false,
      reused: preview ? !preview.destroyed : false,
    }
  }, before)
  check('⇄: the transition preview crossed into the next clip (a load at 3 s)', tr.crossed)
  check('⇄: the sound faded with the picture at the switch (volume ramped to 0)', tr.faded)
  check('⇄: the SAME player is reused as the editor (no restart)', tr.reused)
}

await vseg().nth(1)
  .locator('button', { hasText: /^▶$/ }).click()
await p.waitForFunction(() => /Preview 1\/1: b/.test(document.getElementById('net-status-text').textContent),
  null, { timeout: 5000 })
await p.waitForFunction(() => /All 1 clip played\./.test(document.getElementById('net-status-text').textContent),
  null, { timeout: 15000 })
await p.waitForFunction(() => {
  const pl = window.__fake.players
  const last = pl[pl.length - 1]
  return last && !last.destroyed && last.videoId === 'aaaaaaaaaaa'
}, null, { timeout: 5000 })
const pv2 = await p.evaluate(() => {
  const pl = window.__fake.players
  const preview = pl[pl.length - 1]
  const pi = pl.indexOf(preview)
  const firstLoad = window.__fake.loads.filter((l) => l.p === pi)[0]
  return {
    startedAtTwo: firstLoad && firstLoad.start === 3,
    ranThreeSeconds: preview && preview.time >= 5.5 && preview.time <= 7.5,
    reused: preview && !preview.destroyed,
  }
})
check('▶: it started at the chosen clip (first load = clip 2 at 3 s, not clip 1)', pv2.startedAtTwo)
check('▶: it played the clip to its end (~3 s of playback) and stopped', pv2.ranThreeSeconds)
check('▶: the SAME player is reused as the editor (no restart)', pv2.reused)

await p.locator('#btn-save').click()
await p.locator('#save-status').waitFor({ state: 'visible' })
await p.locator('#nav a', { hasText: 'My Slots' }).click()
await p.locator('#view-library').waitFor({ state: 'visible' })

await p.locator('li.link-item').first().locator('a', { hasText: 'Play' }).click()
await p.locator('#view-play').waitFor({ state: 'visible' })
await p.waitForFunction(() => window.__fake && window.__fake.players.length >= 1, null, { timeout: 8000 })
await sleep(400)
const pre = await p.evaluate(() => {
  const pl = window.__fake.players
  const last = pl[pl.length - 1]
  return { n: pl.length, playing: last.playing, time: last.time, destroyed: last.destroyed }
})
check('play page preloads the first segment PAUSED (web2 behavior)',
  pre.playing === false && pre.time <= 0.01 && pre.destroyed === false)

const style = await p.evaluate(() => {
  const all = document.getElementById('play-all-btn')
  const clipBtn = document.querySelector('#clip-list .segment-item button')
  return {
    allText: all.textContent.trim(),
    allBg: getComputedStyle(all).backgroundColor,
    clipBtnText: clipBtn.textContent.trim(),
    clipBtnCls: clipBtn.className,
  }
})
check('"Play all" is now just a play symbol, in the app accent purple',
  style.allText === '▶' && style.allBg === 'rgb(124, 58, 237)')
check('the per-clip play button uses the editor outline style (no orange emoji)',
  style.clipBtnText === '▶' && style.clipBtnCls.includes('btn-outline-primary'))

await p.waitForFunction(() => !document.getElementById('play-scrubber').hidden, null, { timeout: 5000 })
const scr1 = await p.evaluate(() => {
  const r = document.getElementById('play-scrub-range')
  return {
    min: r.min, max: r.max,
    label: document.getElementById('play-scrub-label').textContent,
    start: document.getElementById('play-scrub-start').textContent,
    end: document.getElementById('play-scrub-end').textContent,
  }
})
check('the play page shows the scrubber bound to the preloaded clip ("a", 0–3 s, 1/2)',
  scr1.min === '0' && scr1.max === '3' && scr1.label.includes('a') && scr1.label.includes('1/2'))
check('the scrubber bounds show the clip start/end', scr1.start === '0s' && scr1.end === '3s')

await p.evaluate(() => {
  const r = document.getElementById('play-scrub-range')
  r.value = '2'
  r.dispatchEvent(new Event('input', { bubbles: true }))
  r.dispatchEvent(new Event('change', { bubbles: true }))
  r.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
})
await p.waitForFunction(() => {
  const pl = window.__fake.players
  const last = pl[pl.length - 1]
  return last && !last.destroyed && last.time >= 1.9 && last.time <= 2.2
}, null, { timeout: 5000 })
check('scrubbing jumps within the playing clip (the player seeked to ~2 s, same player)', true)

await p.locator('#play-nudge-fwd').click()
await p.waitForFunction(() => {
  const pl = window.__fake.players
  const last = pl[pl.length - 1]
  return last && !last.destroyed && last.time >= 2.4 && last.time <= 2.6
}, null, { timeout: 5000 })
check('the +0.5 s nudge jumps the player forward (~2 → ~2.5 s)', true)
await p.locator('#play-nudge-back').click()
await p.waitForFunction(() => {
  const pl = window.__fake.players
  const last = pl[pl.length - 1]
  return last && !last.destroyed && last.time >= 1.9 && last.time <= 2.1
}, null, { timeout: 5000 })
check('the −0.5 s nudge jumps the player back (~2.5 → ~2 s)', true)

await p.locator('#play-all-btn').click()
await p.waitForTimeout(400)
check('the FIRST segment\'s title shows immediately (not stale from a previous run)',
  (await p.locator('#play-title').textContent()) === 'a')
await p.waitForFunction(() => {
  const loads = window.__fake.loads
  const pl = window.__fake.players
  const last = pl[pl.length - 1]
  return !!last && !last.destroyed &&
    loads.some((l) => l.p === pl.length - 1 && l.start === 3)
}, null, { timeout: 15000 })
const mid = await p.evaluate(() => {
  const pl = window.__fake.players
  const last = pl[pl.length - 1]
  const switchLoad = [...window.__fake.loads].reverse().find(
    (l) => l.p === pl.length - 1 && l.start === 3)
  return {
    n: pl.length, playing: last.playing, destroyed: last.destroyed,
    title: document.getElementById('play-title').textContent,
    overlayOpacity: switchLoad ? switchLoad.overlayOpacity : null,
    minVolume: last.volumeLog.length ? Math.min(...last.volumeLog) : 100,
    scrubMax: document.getElementById('play-scrub-range').max,
    scrubHidden: document.getElementById('play-scrubber').hidden,
  }
})
check('Play all! starts the fresh player (the stale-reference bug: it used to be destroyed here)',
  mid.n >= 2 && mid.destroyed === false && mid.playing === true)
check('the watchdog advanced to the second clip at the first clip\'s end (a load with start=3 happened)', true)
check('the current segment\'s title follows playback ("b" after the advance)', mid.title === 'b')
check('the transition faded to black at the switch (overlay opaque when clip 2 loaded)',
  mid.overlayOpacity === '1')
check('the sound faded with the picture (volume ramped to 0 during the transition)',
  mid.minVolume === 0)
check('the scrubber re-bound to the advanced clip (now 3–6 s) and stayed visible',
  mid.scrubMax === '6' && mid.scrubHidden === false)

await p.waitForFunction(() =>
  document.getElementById('play-status').textContent.includes('All segments played'),
  null, { timeout: 15000 })
const fin = await p.evaluate(() => {
  const pl = window.__fake.players
  const last = pl[pl.length - 1]
  return { time: last.time, playing: last.playing, status: document.getElementById('play-status').textContent }
})
check('the list ends with "All segments played" and the player paused at the end',
  fin.playing === false && fin.time >= 5.9)
check('the scrubber hides when the list is done',
  (await p.locator('#play-scrubber').isHidden()) === true)

await p.locator('#play-all-btn').click()
await p.waitForTimeout(400)
check('re-hitting Play all shows the first segment\'s title again (not the last)',
  (await p.locator('#play-title').textContent()) === 'a')

await p.locator('#nav a', { hasText: 'My Slots' }).click()
await p.locator('#btn-add-story').first().click()
await p.locator('#video-ui').waitFor({ state: 'visible' })
check('story editor: the two-layer list offers "+ Add video" (a new video block)',
  (await p.locator('#btn-add-video-layer').isVisible()))
await p.locator('#seg-title').fill('Cross-video story')
await p.locator('.video-block').nth(0).locator('.vid-in').fill('https://youtu.be/aaaaaaaaaaa')
const c1 = p.locator('.video-block').nth(0).locator('.seg-list .list-group-item').nth(0)
await c1.locator('input[type=number]').nth(0).fill('0')
await c1.locator('input[type=number]').nth(1).fill('3')
await c1.locator('input[type=text]').fill('c1')
await p.locator('#btn-add-video-layer').click()
const c2 = p.locator('.video-block').nth(1).locator('.seg-list .list-group-item').nth(0)
await p.locator('.video-block').nth(1).locator('.vid-in').fill('https://youtu.be/bbbbbbbbbbb')
await c2.locator('input[type=number]').nth(0).fill('0')
await c2.locator('input[type=number]').nth(1).fill('10')
await c2.locator('input[type=text]').fill('c2')
check('the editor now shows two video blocks (two videos)', (await p.locator('.video-block').count()) === 2)

{
  const before = await p.evaluate(() => window.__fake.players.length)
  await p.locator('.video-block').nth(1).locator('.seg-list .list-group-item').nth(0)
    .locator('button', { hasText: /^-5$/ }).click()
  await p.waitForFunction(() => /Opening preview finished\./.test(document.getElementById('net-status-text').textContent),
    null, { timeout: 25000 })
  await p.waitForFunction(() => {
    const pl = window.__fake.players
    const last = pl[pl.length - 1]
    return last && !last.destroyed
  }, null, { timeout: 5000 })
  const so5 = await p.evaluate((b) => {
    const pl = window.__fake.players
    const preview = pl.slice(b)[0]
    const loads = window.__fake.loads.filter((l) => l.p === pl.indexOf(preview))
    return {
      startedAt: loads.length ? loads[0].start : null,
      videoId: loads.length ? loads[0].videoId : null,
      endedAt: preview ? preview.time : null,
      reused: preview ? !preview.destroyed : false,
    }
  }, before)
  check('story -5: starts at the clip start (0 s) of the second video', so5.startedAt === 0 && so5.videoId === 'bbbbbbbbbbb')
  check('story -5: stops at 5 s — MID-CLIP (the 5 s cap), not at the 10 s clip end', so5.endedAt >= 4.5 && so5.endedAt < 6)
  check('story -5: the SAME player is reused as the editor (no restart)', so5.reused)
}

{
  const before = await p.evaluate(() => window.__fake.players.length)
  await p.locator('.video-block').nth(1).locator('.seg-list .list-group-item').nth(0)
    .locator('button', { hasText: /^\+5$/ }).click()
  await p.waitForFunction(() => /Closing preview finished\./.test(document.getElementById('net-status-text').textContent),
    null, { timeout: 25000 })
  await p.waitForFunction(() => {
    const pl = window.__fake.players
    const last = pl[pl.length - 1]
    return last && !last.destroyed
  }, null, { timeout: 5000 })
  const sc5 = await p.evaluate((b) => {
    const pl = window.__fake.players
    const preview = pl.slice(b)[0]
    const loads = window.__fake.loads.filter((l) => l.p === pl.indexOf(preview))
    return {
      startedAt: loads.length ? loads[0].start : null,
      videoId: loads.length ? loads[0].videoId : null,
      endedAt: preview ? preview.time : null,
      reused: preview ? !preview.destroyed : false,
    }
  }, before)
  check('story +5: starts at 5 s (10 − 5) of the second video', sc5.startedAt === 5 && sc5.videoId === 'bbbbbbbbbbb')
  check('story +5: stops at the clip end (10 s)', sc5.endedAt >= 9.5)
  check('story +5: the SAME player is reused as the editor (no restart)', sc5.reused)
}

await p.locator('#btn-save').click()
await p.locator('#save-status').waitFor({ state: 'visible' })
await p.locator('#nav a', { hasText: 'My Slots' }).click()
await p.locator('#view-library').waitFor({ state: 'visible' })
await p.locator('li.link-item').first().locator('a', { hasText: 'Play' }).click()
await p.locator('#view-play').waitFor({ state: 'visible' })
await sleep(400)
await p.locator('#play-all-btn').click()
await p.waitForFunction(() =>
  window.__fake.loads.some((l) => l.videoId === 'bbbbbbbbbbb'),
  null, { timeout: 15000 })
check('a story plays ACROSS videos: the second clip (video bbbbbbbbbbb) was loaded', true)
await p.waitForFunction(() =>
  document.getElementById('play-status').textContent.includes('All segments played'),
  null, { timeout: 30000 })
check('the story ends with "All segments played"', true)

await ctx.close()
rmSync(d, { recursive: true, force: true })
console.log(`\nall ${passed} play-all checks passed`)
process.exit(0)
