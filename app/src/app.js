
window.__keyslotsBooted = true
if (window.__keyslotsWatchdog) clearTimeout(window.__keyslotsWatchdog)

import * as M from './model.js'
import { deriveIdentity, randomPhrase, isValidPhrase, verifyRecord } from './identity.js'
import { allRecords, saveRecord, deleteRecord, saveInit, getInit, allInits, loadPhrase, savePhrase } from './store.js'
import { loadYouTube, createPlayer, loadInto, playAll } from './youtube.js'
import { buildBackup, parseBackup, mergeBackup, encryptBackup, isEncryptedBackup, decryptBackup } from './backup.js'
import {
  parseShareLink, shareLink, Room, roomName, verifyLink,
  parseRelayList, fetchLinkAny, republishIfMissing, syncPrivateEverywhere, deleteEverywhere,
  putPrivateEverywhere,
} from './net.js'
import qrcode from 'qrcode-generator'

const POW_BITS = M.POW_BITS

const statePowFloor = { n: 0 }
const notePow = (n) => { if (typeof n === 'number' && n > statePowFloor.n) statePowFloor.n = n }
const mineBits = () => Math.max(POW_BITS, statePowFloor.n)

function originRelayBase() {
  if (location.protocol !== 'https:' && location.protocol !== 'http:') return ''
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const m = location.pathname.match(/^\/([0-9a-f]{40})(?:\/|$)/)
  if (m) return `${proto}://${location.host}/${m[1]}`
  if (location.protocol === 'https:') return `${proto}://${location.host}`
  return ''
}
const ORIGIN_RELAY = originRelayBase()

const state = {
  identity: null,
  records: [],
  editing: null,
  editPlayer: null,
  playCtl: null,
  playRecord: null,
  playScrub: null,
  _playScrubTick: null,
  _playScrubDragging: false,
  _playScrubSeekTimer: null,
  relays: loadRelays(),
  autoRelays: 0,
  liveRoom: null,
  liveRoomFor: '',
  published: loadPublished(),
  deleted: loadDeleted(),
  kept: loadKept(),
  deleteTarget: null,
}


function loadRelays() {
  let relays = []
  try {
    const v = localStorage.getItem('keyslots.relays')
    if (v) relays = v.split('\n').filter(Boolean)
    else {
      const legacy = localStorage.getItem('keyslots.relay')
      if (legacy) relays = [legacy]
    }
  } catch { }
  if (ORIGIN_RELAY) relays = [ORIGIN_RELAY, ...relays.filter(r => r !== ORIGIN_RELAY)]
  return relays
}
function saveRelays(relays) {
  state.relays = relays
  try { localStorage.setItem('keyslots.relays', relays.join('\n')) } catch { }
}
function loadPublished() {
  try { return new Set(JSON.parse(localStorage.getItem('keyslots.published') || '[]')) } catch { return new Set() }
}
function savePublished() {
  try { localStorage.setItem('keyslots.published', JSON.stringify([...state.published])) } catch { }
}
function loadDeleted() {
  try { return new Set(JSON.parse(localStorage.getItem('keyslots.deleted') || '[]')) } catch { return new Set() }
}
function saveDeleted() {
  try { localStorage.setItem('keyslots.deleted', JSON.stringify([...state.deleted])) } catch { }
}
function loadKept() {
  try { return new Set(JSON.parse(localStorage.getItem('keyslots.kept') || '[]')) } catch { return new Set() }
}
function saveKept() {
  try { localStorage.setItem('keyslots.kept', JSON.stringify([...state.kept])) } catch { }
}

function isLocked(rec) {
  return !!(rec && rec.hash && state.published.has(rec.hash))
}

function stripLocked(rec) {
  const c = JSON.parse(JSON.stringify(rec))
  if (c.type === 'story') c.items = c.items.map(({ locked, ...x }) => x)
  else if (c.type === 'group') c.segments = c.segments.map(({ locked, ...x }) => x)
  return c
}

function prepareForPublish(rec) {
  const r = stripLocked(rec)
  if (!r.sig) {
    M.mineRecord(r, mineBits())
    state.identity.signRecord(r)
  } else {
    M.mineRevision(r, mineBits())
    state.identity.signRecord(r)
  }
  return r
}

function hasPrivateFields(rec) {
  return !!(rec && (rec.privateNote || rec.importedFrom))
}

function stripPrivateFields(rec) {
  delete rec.privateNote
  delete rec.importedFrom
  return rec
}

function publicCopyForPublish(rec) {
  if (!hasPrivateFields(rec)) return rec
  const pub = stripPrivateFields(JSON.parse(JSON.stringify(rec)))
  M.mineRevision(pub, mineBits())
  state.identity.signRecord(pub)
  return pub
}

function reMineForRepublish(rec) {
  M.mineRevision(rec, mineBits())
}

const THEME_KEY = 'keyslots.theme'
const themeMql = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: light)')
  : null

function loadThemeMode() {
  try {
    const v = localStorage.getItem(THEME_KEY)
    if (v === 'light' || v === 'dark' || v === 'auto') return v
  } catch { }
  return 'auto'
}

function effectiveTheme(mode) {
  if (mode === 'light' || mode === 'dark') return mode
  return themeMql && themeMql.matches ? 'light' : 'dark'
}

function applyTheme(mode = loadThemeMode()) {
  const eff = effectiveTheme(mode)
  document.body.classList.toggle('theme-light', eff === 'light')
  const btn = document.getElementById('dd-theme')
  if (btn) {
    btn.textContent = mode === 'auto'
      ? `🌓 Theme: Auto (${eff === 'light' ? 'Light' : 'Dark'})`
      : mode === 'light' ? '☀️ Theme: Light' : '🌙 Theme: Dark'
  }
}

function cycleTheme() {
  const cur = loadThemeMode()
  const next = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto'
  try { localStorage.setItem(THEME_KEY, next) } catch { }
  applyTheme(next)
}

applyTheme()
if (themeMql && typeof themeMql.addEventListener === 'function') {
  themeMql.addEventListener('change', () => { if (loadThemeMode() === 'auto') applyTheme('auto') })
}


const $ = (id) => document.getElementById(id)
const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
async function copyText(t) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(t)
      return true
    }
  } catch { }
  try {
    const span = document.createElement('span')
    span.textContent = t
    span.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
    document.body.appendChild(span)
    const range = document.createRange()
    range.selectNodeContents(span)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    let ok = false
    try { ok = document.execCommand('copy') } finally {
      sel.removeAllRanges()
      span.remove()
    }
    return ok
  } catch { return false }
}

function renderPaypalDonateLink(cfg, container, note) {
  container.innerHTML = ''
  note.hidden = true
  const buttonId = String(cfg.hosted_button_id || cfg.hostedButtonId || '').trim()
  if (!buttonId) { container.hidden = true; return }
  const host = cfg.env === 'sandbox' ? 'https://www.sandbox.paypal.com' : 'https://www.paypal.com'
  const a = document.createElement('a')
  a.href = `${host}/donate/?hosted_button_id=${encodeURIComponent(buttonId)}`
  a.target = '_blank'
  a.rel = 'noopener noreferrer'
  const imgSrc = cfg.image && typeof cfg.image.src === 'string' ? cfg.image.src.trim() : ''
  if (/^https:\/\/www\.paypalobjects\.com\//i.test(imgSrc)) {
    const img = document.createElement('img')
    img.src = imgSrc
    img.alt = (cfg.image && cfg.image.alt) || 'Donate with PayPal'
    if (cfg.image && cfg.image.title) img.title = cfg.image.title
    img.referrerPolicy = 'no-referrer'
    img.style.border = '0'
    a.appendChild(img)
  } else {
    a.className = 'btn btn-primary btn-sm'
    a.textContent = 'Donate with PayPal ↗'
  }
  container.appendChild(a)
  container.hidden = false
}

function renderQrTo(uri, container, ariaLabel) {
  container.innerHTML = ''
  try {
    const qr = qrcode(0, 'M')
    qr.addData(uri)
    qr.make()
    container.innerHTML = qr.createSvgTag({ cellSize: 4, scalable: true })
    const svg = container.querySelector('svg')
    if (svg) {
      svg.setAttribute('width', '140')
      svg.setAttribute('height', '140')
      svg.setAttribute('role', 'img')
      svg.setAttribute('aria-label', ariaLabel)
    }
  } catch {
    container.innerHTML = ''
  }
}

function renderBtcQr(address, container) {
  const clean = String(address || '').trim()
  if (!/^(?:bitcoin:)?[a-zA-Z0-9]{20,100}$/i.test(clean)) return
  renderQrTo(/^bitcoin:/i.test(clean) ? clean : `bitcoin:${clean}`, container, `Bitcoin address ${clean}`)
}

function renderLinkQr(url, container) {
  const clean = String(url || '').trim()
  if (!/^https?:\/\/[\w.-]+(:\d+)?(\/|\?|$)/.test(clean) || /[\s'"<>]/.test(clean)) return
  renderQrTo(clean, container, `QR code for ${clean}`)
}

function openLinkQrModal(rec) {
  if (!rec) return
  const url = shareLink(rec.hash)
  $('link-qr-url').textContent = url
  renderLinkQr(url, $('link-qr'))
  bootstrap.Modal.getOrCreateInstance($('link-qr-modal')).show()
}

const fmtDate = (ts) => (ts ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') : '')
const isMine = (r) => !!r && r.author === state.identity.fingerprint


async function boot() {
  if (!globalThis.crypto?.subtle) {
    const b = document.body
    b.innerHTML = ''
    const box = el('div', 'error-box')
    box.style.padding = '24px'
    box.style.maxWidth = '640px'
    box.style.margin = '40px auto'
    box.style.whiteSpace = 'pre-wrap'
    box.textContent =
      'This app needs a secure context (https, http://localhost, or file://) for Web Crypto.\n' +
      'Serve it with any static server, e.g.:\n  python3 -m http.server\n' +
      '…or host the folder on any https host.'
    b.appendChild(box)
    return
  }
  const phrase = loadPhrase()
  if (phrase) {
    state.identity = await deriveIdentity(phrase)
    await enterApp()
  } else {
    renderOnboarding()
  }
  window.addEventListener('beforeunload', closeLiveRoom)
}

async function enterApp() {
  state.records = (await allRecords())
    .sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0))
  for (const rec of state.records) {
    if (!rec.author) {
      rec.author = state.identity.fingerprint
      M.finalizeRecord(rec)
      await saveRecord(rec)
    }
  }
  try {
    const res = await fetch('relays.json', { cache: 'no-store', signal: AbortSignal.timeout(4000) })
    if (res.ok) {
      const data = await res.json()
      const fetched = parseRelayList(Array.isArray(data) ? data.join('\n') : String(data))
      let added = 0
      for (const b of fetched) if (!state.relays.includes(b)) { state.relays.push(b); added++ }
      state.autoRelays = added
    }
  } catch { }
  document.body.classList.add('has-key')
  for (const id of ['nav', 'statusbar', 'footer', 'view-library']) $(id).hidden = false
  renderIdentity()
  renderNetwork()
  renderLibrary()
  route()
  if (state.relays.length) {
    queueSync()
  } else if (state.records.length === 0) {
    setStatus('No relays configured — open ⚙ Relays in the key menu (top right) to add one.', 'err')
  }
}


function renderOnboarding() {
  document.body.classList.add('onboarding')
  const view = $('view-onboarding')
  view.hidden = false
  const phraseBox = $('ob-phrase-box')
  const enterBox = $('ob-enter-box')
  const setMode = (create) => {
    phraseBox.hidden = create ? false : true
    enterBox.hidden = create ? true : false
    $('ob-error').textContent = ''
  }
  $('ob-create').onclick = () => {
    const p = randomPhrase()
    $('ob-phrase').textContent = p
    setMode(true)
  }
  $('ob-have').onclick = () => setMode(false)
  $('ob-copy').onclick = async () => {
    const ok = await copyText($('ob-phrase').textContent)
    if (ok) {
      $('ob-copy').textContent = 'copied ✓'
      setTimeout(() => ($('ob-copy').textContent = 'Copy'), 1200)
    } else { $('ob-error').textContent = 'Copy failed — select the words and copy manually.' }
  }
  $('ob-continue').onclick = async () => {
    savePhrase($('ob-phrase').textContent.trim())
    await afterPhrase()
  }
  $('ob-use').onclick = async () => {
    const p = $('ob-phrase-input').value.trim()
    if (!isValidPhrase(p)) {
      $('ob-error').textContent = 'That is not a valid 12-word phrase (check the spelling and the word order).'
      return
    }
    savePhrase(p)
    await afterPhrase()
  }
  setMode(true)
}

async function afterPhrase() {
  state.identity = await deriveIdentity(loadPhrase())
  document.body.classList.remove('onboarding')
  $('view-onboarding').hidden = true
  await enterApp()
}


function renderIdentity() {
  const chip = $('keychip')
  chip.innerHTML = ''
  chip.appendChild(el('span', 'dim', '🔑 '))
  chip.appendChild(el('code', 'fp', state.identity.fingerprint))
  chip.appendChild(el('span', 'dim', ' ▾'))

  $('dd-phrase').onclick = () => openModalFromMenu($('phrase-modal'),
    () => { $('phrase-text').textContent = state.identity.phrase })
  $('dd-enterkey').onclick = () => openModalFromMenu($('enterkey-modal'), () => {
    $('enterkey-phrase').value = ''
    $('enterkey-error').textContent = ''
    const focusField = () => {
      $('enterkey-phrase').focus()
      $('enterkey-modal').removeEventListener('shown.bs.modal', focusField)
    }
    $('enterkey-modal').addEventListener('shown.bs.modal', focusField)
  })
  $('enterkey-use').onclick = async () => {
    const p = $('enterkey-phrase').value.trim()
    if (!isValidPhrase(p)) {
      $('enterkey-error').textContent = 'That is not a valid 12-word phrase (check the spelling and the word order).'
      return
    }
    if (p === state.identity.phrase) {
      bootstrap.Modal.getInstance($('enterkey-modal')).hide()
      setStatus('That is already this device’s key.', 'ok')
      return
    }
    if (!confirm('Use this phrase as this device’s key? Your current phrase stops being this device’s identity — ' +
      'write it down first if you still need it. Local records stay on this device (they keep their original ' +
      'author); the library is re-synced under the entered key (your vault on the relays is keyed by it).')) return
    savePhrase(p)
    bootstrap.Modal.getInstance($('enterkey-modal')).hide()
    state.editing = null
    closeLiveRoom()
    if (location.hash !== '' && location.hash !== '#') go('/')
    await afterPhrase()
  }
  $('dd-phrase-copy').onclick = async () => {
    const ok = await copyText(state.identity.phrase)
    $('dd-phrase-copy').textContent = ok ? 'copied ✓' : 'copy failed — select it manually'
    setTimeout(() => ($('dd-phrase-copy').textContent = 'Copy phrase'), 1200)
  }
  $('dd-backup-dl').onclick = downloadBackup
  $('dd-backup-dl-enc').onclick = () => openModalFromMenu($('backup-enc-modal'), () => {
    $('backup-enc-pass').value = ''
    $('backup-enc-pass2').value = ''
    $('backup-enc-error').textContent = ''
    const focusField = () => {
      $('backup-enc-pass').focus()
      $('backup-enc-modal').removeEventListener('shown.bs.modal', focusField)
    }
    $('backup-enc-modal').addEventListener('shown.bs.modal', focusField)
  })
  $('dd-backup-restore').onclick = () => $('backup-file').click()
  $('dd-relays').onclick = () => openModalFromMenu($('relays-modal'), () => renderNetwork())
  $('dd-donate').onclick = async () => {
    let d = { paypal: '', btc: '' }
    try {
      const res = await fetch('donate.json', { cache: 'no-store', signal: AbortSignal.timeout(4000) })
      if (res.ok) d = { ...d, ...(await res.json()) }
    } catch { }
    const btc = String(d.btc || '').trim()
    const isObj = !!d.paypal && typeof d.paypal === 'object'
    const ppLink = isObj ? '' : String(d.paypal || '').trim()
    const ppDonation = (isObj && String(d.paypal.hosted_button_id || '').trim()) ? d.paypal : null
    const ppHosted = (isObj && String(d.paypal.clientId || '').trim() && String(d.paypal.hostedButtonId || '').trim()) ? d.paypal : null
    const ppBtn = ppDonation || ppHosted
    $('donate-empty').hidden = !!(btc || ppLink || ppBtn)
    $('donate-btc-row').hidden = !btc
    $('donate-paypal-row').hidden = !(ppLink || ppBtn)
    $('donate-paypal-link-wrap').hidden = !ppLink
    if (ppLink) { $('donate-paypal-link').textContent = ppLink; $('donate-paypal-link').href = /^https?:/i.test(ppLink) ? ppLink : `https://${ppLink}` }
    if (btc) { $('donate-btc-addr').textContent = btc; renderBtcQr(btc, $('donate-btc-qr')) }
    $('donate-paypal-btn').innerHTML = ''
    $('donate-paypal-btn').hidden = !ppBtn
    $('donate-paypal-note').hidden = true
    $('donate-paypal-copy').onclick = async () => {
      await copyText(ppLink)
      $('donate-paypal-copy').textContent = '✓'
      setTimeout(() => ($('donate-paypal-copy').textContent = '📋'), 1200)
    }
    $('donate-btc-copy').onclick = async () => {
      await copyText(btc)
      $('donate-btc-copy').textContent = '✓'
      setTimeout(() => ($('donate-btc-copy').textContent = '📋'), 1200)
    }
    if (ppBtn) renderPaypalDonateLink(ppBtn, $('donate-paypal-btn'), $('donate-paypal-note'))
    bootstrap.Modal.getOrCreateInstance($('donate-modal')).show()
  }
  $('dd-theme').onclick = cycleTheme
  applyTheme()
  $('dd-mission').onclick = () => openModalFromMenu($('mission-modal'))
  $('dd-newkey').onclick = async () => {
    if (!confirm('Create a NEW seed? FIRST write down your current phrase (key menu → Show my seed): after this ' +
      'switch the app only shows the new one, and only “Enter my seed” (key menu) can bring the old identity ' +
      'back. (Your local records stay on this device; shared links keep their original author.)')) return
    const p = randomPhrase()
    savePhrase(p)
    state.identity = await deriveIdentity(p)
    renderIdentity()
    renderLibrary()
    setStatus('New seed created — the app now acts under the new fingerprint.', 'ok')
  }
}

function openModalFromMenu(modalEl, before) {
  if (before) before()
  try { bootstrap.Dropdown.getOrCreateInstance($('keychip')).hide() } catch { }
  bootstrap.Modal.getOrCreateInstance(modalEl).show()
  const grabFocus = () => {
    modalEl.focus()
    modalEl.removeEventListener('shown.bs.modal', grabFocus)
  }
  modalEl.addEventListener('shown.bs.modal', grabFocus)
}


function currentRoute() {
  const h = location.hash.replace(/^#\/?/, '')
  const parts = h.split('/').filter(Boolean)
  if (parts[0] === 'video') return { view: 'video', hash: parts[1] || null }
  if (parts[0] === 'play') return { view: 'play', hash: parts[1] || null }
  return { view: 'library' }
}

function route() {
  if (!state.identity) return
  teardownViews()
  const r = currentRoute()
  const show = r.view === 'video' ? 'view-video' : r.view === 'play' ? 'view-play' : 'view-library'
  for (const id of ['view-library', 'view-video', 'view-play']) $(id).hidden = id !== show
  setStatus('')
  if (r.view === 'video') renderVideoPage(r.hash)
  else if (r.view === 'play') renderPlayPage(r.hash)
  else renderLibrary()
}

function teardownViews() {
  stopPlayerTimeDisplay()
  clearScrubber()
  clearPlayScrubber()
  if (state.editPlayer) { try { state.editPlayer.destroy() } catch { }; state.editPlayer = null }
  if (state.playCtl) { try { state.playCtl.stop() } catch { }; state.playCtl = null }
  if (state.previewCtl) { try { state.previewCtl.stop() } catch { }; state.previewCtl = null }
}

function go(hashPath) {
  if (location.hash === '#' + hashPath) route()
  else location.hash = hashPath
}

function handleSharedUrl() {
  try {
    const l = new URL(location.href).searchParams.get('l')
    if (l) {
      const h = parseShareLink(l)
      if (h) { location.hash = `#/play/${h}`; return true }
    }
  } catch { }
  return false
}


function renderLibrary() {
  renderLibraryList()
  renderNetwork()
  $('open-link').value = ''
}

function renderLibraryList() {
  const ul = $('lib-list')
  ul.innerHTML = ''
  const empty = $('lib-empty')
  const mine = state.records.filter((r) => r.author === state.identity.fingerprint)
  if (mine.length === 0) {
    empty.innerHTML = 'No live slots on this device! Use your old seed (🔁 Enter my seed in key menu) '
      + 'to bring your library here. Or use <strong>+ Add slots</strong>, paste a YouTube link and '
      + 'cut the good parts to create your first slots ;)'
    empty.hidden = false
    return
  }
  empty.hidden = true
  for (const r of mine) ul.appendChild(renderLibraryItem(r))
}

function renderLibraryItem(r) {
  const li = el('li', 'list-group-item link-item d-flex flex-wrap align-items-center gap-2')
  li.dataset.title = (r.title || '').toLowerCase()
  li.dataset.hash = r.hash

  const layers = M.toVideoLayers(r)
  const nVideos = layers.videos.length
  const nClips = layers.videos.reduce((n, v) => n + v.segments.length, 0)
  const main = el('div', 'flex-grow-1')
  const badge = el('span', 'badge ' + (nVideos <= 1 ? 'bg-primary' : 'bg-purple') + ' me-2',
    nVideos <= 1 ? 'video' : 'story')
  const title = el('strong', 'link-title', r.title || '(untitled)')
  const rawNote = r.privateNote ? `🔒 ${r.privateNote}` : (r.note || '')
  const note = el('div', 'small text-muted link-note',
    rawNote.length > 140 ? rawNote.slice(0, 140) + '…' : rawNote)
  note.hidden = !rawNote
  const meta = el('div', 'small text-muted',
    `${nClips} ${nClips === 1 ? 'clip' : 'clips'} · ` +
    `${M.fmtTime(M.totalDuration(r))} · ${fmtDate(r.createdTs)} · ${r.hash}`)
  main.append(badge, title, note, meta)
  li.appendChild(main)

  const acts = el('div', 'btn-group')
  const play = el('a', 'btn btn-primary btn-sm', 'Play')
  play.href = `#/play/${r.hash}`
  const edit = el('a', 'btn btn-outline-secondary btn-sm', 'Edit')
  edit.href = `#/video/${r.hash}`
  const del = el('button', 'btn btn-outline-danger btn-sm', 'Delete')
  del.onclick = () => askDelete(r)
  if (isLocked(r)) {
    const qr = el('button', 'btn btn-outline-secondary btn-sm', 'QR')
    qr.title = 'QR code for the link (scan it with a phone)'
    qr.onclick = () => openLinkQrModal(r)
    acts.append(play, edit, qr, del)
  } else {
    const pub = el('button', 'btn btn-outline-secondary btn-sm', '🌐 Publish')
    pub.onclick = () => publishRecord(r, pub)
    acts.append(play, edit, pub, del)
  }
  li.appendChild(acts)
  return li
}

function filterLibrary(q) {
  q = (q || '').toLowerCase().trim()
  for (const item of $('lib-list').querySelectorAll('.link-item')) {
    const hit = !q || (item.dataset.title || '').includes(q) || (item.dataset.hash || '').includes(q)
    item.classList.toggle('d-none', !hit)
  }
  $('lib-nomatch').hidden = [...$('lib-list').querySelectorAll('.link-item')].every((i) => i.classList.contains('d-none'))
}

function findImportedCopy(sourceHash) {
  if (!sourceHash || !state.identity) return null
  const fp = state.identity.fingerprint
  return state.records.find((r) => r.author === fp && r.importedFrom === sourceHash) || null
}

function syncImportButton(rec) {
  const btn = $('play-import-btn')
  if (!btn) return
  if (!rec || !state.identity || rec.author === state.identity.fingerprint) {
    btn.hidden = true
    return
  }
  btn.hidden = false
  const existing = findImportedCopy(rec.hash)
  if (existing) {
    btn.classList.add('imported')
    btn.textContent = '✓ In my slots'
    btn.title = 'Already imported to your library — click to open your copy'
    btn.onclick = () => { location.hash = `#/play/${existing.hash}` }
  } else {
    btn.classList.remove('imported')
    btn.textContent = '⬇ Import to my slots'
    btn.title = 'Save a private copy of these slots under your seed'
    btn.onclick = playImportOnclick
  }
}

async function importToMySlots(rec) {
  if (!rec || !state.identity) return
  if (rec.author === state.identity.fingerprint) {
    setStatus('These are already your slots — they are in your library.', 'ok')
    return
  }
  const existing = findImportedCopy(rec.hash)
  if (existing) {
    syncImportButton(rec)
    setStatus('Already in your slots — opening your copy.', 'ok')
    location.hash = `#/play/${existing.hash}`
    return
  }
  const now = Date.now()
  const copy = {
    type: rec.type,
    title: rec.title || '',
    author: state.identity.fingerprint,
    importedFrom: rec.hash,
    createdTs: now,
    updatedTs: now,
  }
  if (rec.note) copy.note = rec.note
  if (rec.type === 'group') {
    copy.videoId = rec.videoId || ''
    copy.segments = (rec.segments || []).map((s) => ({ start: s.start, end: s.end, name: s.name || '' }))
  } else if (rec.type === 'story') {
    copy.items = (rec.items || []).map((it) => ({ videoId: it.videoId, start: it.start, end: it.end, label: it.label || '' }))
  }
  try {
    await persistRecord(copy)
    setStatus(`Imported “${copy.title || 'these slots'}” to your slots — a copy under your seed. The original link is untouched; the copy is yours to edit and publish.`, 'ok')
    syncImportButton(rec)
  } catch (e) {
    setStatus(`Import failed: ${e.message}`, 'err')
  }
}

function playImportOnclick() { if (state.playRecord) importToMySlots(state.playRecord) }


function renderNetwork() {
  const auto = $('net-auto')
  const parts = []
  if (ORIGIN_RELAY) parts.push('deployment relay: same origin as this page (pinned, always on)')
  if (state.autoRelays) parts.push(`${state.autoRelays} ${state.autoRelays === 1 ? 'relay' : 'relays'} from relays.json merged`)
  if (auto) auto.textContent = parts.length ? parts.join(' · ') : 'no relays.json on this origin — the list below is used'
  const originRow = $('net-origin')
  if (originRow) {
    originRow.hidden = !ORIGIN_RELAY
    if (ORIGIN_RELAY) originRow.textContent = `${ORIGIN_RELAY} — this deployment's relay; always on (not editable)`
  }
  const hint = $('relay-protocol-hint')
  if (hint) hint.textContent = location.protocol === 'https:'
    ? 'This page is https — relays here must be wss:// (TLS); plain ws:// is blocked by the browser.'
    : 'Local or http page: plain ws:// is fine (e.g. ws://localhost:4500).'
  if ($('net-relays') && document.activeElement !== $('net-relays')) {
    $('net-relays').value = (ORIGIN_RELAY && state.relays[0] === ORIGIN_RELAY
      ? state.relays.slice(1) : state.relays).join('\n')
  }
}

const STATUS_AUTO_DISMISS_MS = 15000
const statusTimers = {}
function armAutoDismiss(key, clear) {
  if (statusTimers[key]) clearTimeout(statusTimers[key])
  statusTimers[key] = setTimeout(() => { statusTimers[key] = null; clear() }, STATUS_AUTO_DISMISS_MS)
}
function disarmAutoDismiss(key) {
  if (statusTimers[key]) { clearTimeout(statusTimers[key]); statusTimers[key] = null }
}

function setStatus(text, kind) {
  const net = $('net-status')
  $('net-status-text').textContent = text || ''
  net.className = 'net-status small d-flex align-items-start gap-2 ' + (
    kind === 'err' ? 'alert alert-danger' :
    kind === 'ok' ? 'alert alert-success' :
    'text-muted')
  $('net-status-close').hidden = !text
  if (text) armAutoDismiss('net', () => setStatus('', ''))
  else disarmAutoDismiss('net')
  const rs = $('relays-status')
  if (rs) {
    rs.textContent = text || ''
    rs.className = 'small ' + (kind === 'err' ? 'text-danger' : kind === 'ok' ? 'text-success' : 'text-muted')
  }
}

function setSaveStatus(text, cls) {
  const p = $('save-status')
  $('save-status-text').textContent = text || ''
  p.className = 'alert ' + (cls || 'alert-secondary') + ' gap-2 align-items-start mt-3'
  p.style.display = text ? 'flex' : 'none'
  $('save-status-close').hidden = !text
  if (text) armAutoDismiss('save', () => setSaveStatus('', ''))
  else disarmAutoDismiss('save')
}


function renderVideoPage(hash) {
  const view = $('view-video')
  view.hidden = false
  if (!hash || hash === 'new') {
    if (!state.editDraft) createNewStoryDraft()
    renderVideoUi()
    return
  }
  const rec = state.records.find((x) => x.hash === hash)
  if (!rec) { go('/'); return }
  if (rec.author !== state.identity.fingerprint) {
    setStatus(`“${rec.title || rec.type}” belongs to another seed — you can play it, but only its author can edit it.`, 'err')
    go('/play/' + hash)
    return
  }
  startEditing(rec)
}

function startEditing(record) {
  state.editing = JSON.parse(JSON.stringify(record))
  state.editDraft = M.toVideoLayers(record)
  for (const v of state.editDraft.videos) for (const s of v.segments) s.locked = true
  renderVideoUi()
}

function createNewStoryDraft() {
  const now = Date.now()
  state.editing = { type: 'story', title: '', author: state.identity.fingerprint, createdTs: now, updatedTs: now }
  state.editDraft = { title: '', videos: [emptyVideo()] }
}

const emptyVideo = () => ({ videoId: '', title: '', segments: [{ start: '', end: '', label: '', locked: false }] })

function syncVideoUi(r) {
  r = r || state.editing
  if (!r) return
  const published = isLocked(r) && !state.deleted.has(r.hash)
  $('btn-publish').hidden = published
  $('btn-unpublish').hidden = !published
  $('link-box').style.display = published ? 'flex' : 'none'
  if (published) {
    const link = shareLink(r.hash)
    $('link-anchor').textContent = link
    $('link-anchor').href = link
  }
}

function renderVideoUi() {
  const d = state.editDraft
  if (!d) return
  $('video-ui').style.display = 'block'
  $('seg-title').value = d.title || ''
  const noteEl = $('seg-note')
  if (noteEl) noteEl.value = (state.editing && (state.editing.privateNote || state.editing.note)) || ''
  const notePubEl = $('seg-note-public')
  if (notePubEl) notePubEl.checked = !!(state.editing && state.editing.note)
  syncVideoUi(state.editing)
  renderVideoLayers()
  startPlayerTimeDisplay()
  clearScrubber()
  let firstSegRow = 0
  for (const v of d.videos) {
    for (const s of v.segments) {
      if (bindScrubber(v, s, `Segment ${firstSegRow + 1}`)) { firstSegRow = -1; break }
      firstSegRow++
    }
    if (firstSegRow === -1) break
  }
  const fv = d.videos.find((v) => M.videoIdFromInput(v.videoId))
  const firstVid = fv ? M.videoIdFromInput(fv.videoId) : ''
  if (firstVid && !state.editPlayer) createEditPlayer(firstVid)
}

async function createEditPlayer(videoId) {
  const box = $('yt-player')
  box.innerHTML = ''
  const fallback = () => {
    box.innerHTML = ''
    box.appendChild(el('div', 'player-fallback',
      'YouTube player unavailable (is youtube.com reachable from here?) — you can still edit the segments by hand.'))
  }
  const gen = (state._playerGen = (state._playerGen || 0) + 1)
  try {
    const player = await createPlayer(box, videoId, {
      onReady: (p, ytTitle) => {
        const d = state.editDraft
        if (d && !d.title.trim() && ytTitle) { d.title = ytTitle; const t = $('seg-title'); if (t) t.value = ytTitle }
      },
    })
    if (gen !== state._playerGen || !state.editing) { try { player.destroy() } catch { }; return null }
    player.videoId = videoId
    state.editPlayer = player
    return player
  } catch {
    if (gen === state._playerGen) fallback()
    return null
  }
}

function renderVideoLayers() {
  const box = $('video-layers')
  box.innerHTML = ''
  const d = state.editDraft
  if (!d) return
  let globalRow = 0
  d.videos.forEach((v, vi) => {
    const block = el('div', 'video-block')
    const head = el('div', 'video-block-head')
    const idx = el('span', 'video-idx', `Video ${vi + 1}`)
    const vidIn = el('input', 'form-control form-control-sm vid-in')
    vidIn.type = 'text'
    vidIn.value = v.videoId || ''
    vidIn.placeholder = 'YouTube video url or id'
    vidIn.title = 'This block’s video — all of its segments use it (paste a url or id)'
    vidIn.addEventListener('input', () => {
      v.videoId = vidIn.value
      if (!state.editPlayer && (vidIn.value.includes('youtu') || /^[A-Za-z0-9_-]{11}$/.test(vidIn.value.trim()))) {
        retargetEditPlayer()
      }
    })
    vidIn.addEventListener('change', () => { retargetEditPlayer() })
    const delVid = el('button', 'btn btn-sm btn-outline-danger', '🗑️')
    delVid.title = 'Remove this video and its segments'
    delVid.onclick = () => {
      d.videos.splice(vi, 1)
      if (!d.videos.length) d.videos.push(emptyVideo())
      renderVideoUi()
    }
    head.append(idx, vidIn, delVid)
    block.appendChild(head)
    const segList = el('div', 'list-group seg-list')
    v.segments.forEach((s) => {
      segList.appendChild(renderSegRow(v, s, globalRow))
      globalRow++
    })
    block.appendChild(segList)
    const addSeg = el('button', 'btn btn-sm btn-outline-primary mt-2', '+ Add segment')
    addSeg.onclick = () => {
      for (const v of d.videos) for (const s of v.segments) s.locked = true
      v.segments.push({ start: '', end: '', label: '', locked: false })
      renderVideoLayers()
    }
    block.appendChild(addSeg)
    box.appendChild(block)
  })
}

function renderSegRow(v, s, globalRow) {
  const row = el('div', 'seg-row list-group-item d-flex flex-wrap align-items-center gap-2')
  const num = (value, onSet, locked) => {
    const input = el('input', 'form-control form-control-sm')
    input.type = 'number'
    input.min = '0'
    input.style.width = '110px'
    input.value = (value === '' || value == null) ? '' : value
    input.disabled = !!locked
    input.title = 'Type seconds — click when empty (or double-click when filled) while paused to grab player time; or focus and click ↙ set'
    input.addEventListener('focus', () => {
      if (!locked) state.activeTimeField = { input, onSet }
      bindScrubber(v, s, `Segment ${globalRow + 1}`)
    })
    input.addEventListener('input', () => {
      onSet(parseFloat(input.value))
      if (state.scrubSeg && state.scrubSeg.s === s) bindScrubber(v, s, `Segment ${globalRow + 1}`)
    })
    input.onclick = () => {
      if (locked || input.value !== '') return
      const t = playerTime()
      if (t != null && t > 0 && playerStopped()) { input.value = t; onSet(t) }
    }
    input.ondblclick = () => {
      if (locked) return
      const t = playerTime()
      if (t != null && t > 0 && playerStopped()) { input.value = t; onSet(t) }
    }
    return input
  }
  const startIn = num(s.start, (val) => { if (!s.locked) s.start = val }, s.locked)
  const endIn = num(s.end, (val) => { if (!s.locked) s.end = val }, s.locked)
  const nameIn = el('input', 'seg-name form-control form-control-sm')
  nameIn.type = 'text'
  nameIn.value = s.label || ''
  nameIn.placeholder = 'Optional name'
  nameIn.style.flex = '1'
  nameIn.minWidth = '120px'
  nameIn.disabled = !!s.locked
  nameIn.addEventListener('input', () => { if (!s.locked) s.label = nameIn.value })
  const clip = () => ({ videoId: M.videoIdFromInput(v.videoId), start: s.start, end: s.end })
  const segLabel = `Segment ${globalRow + 1}`
  const p1 = el('button', 'btn btn-sm btn-outline-primary', '▶1')
  p1.title = 'Play just this segment'
  p1.onclick = () => { bindScrubber(v, s, segLabel); playClipNow(clip()) }
  const popen = el('button', 'btn btn-sm btn-outline-info', '-5')
  popen.title = 'Play the opening transition: the first 5 s of this segment (from its start) — check where it begins'
  popen.onclick = () => { bindScrubber(v, s, segLabel); previewFrom(globalRow, 'open') }
  const pclose = el('button', 'btn btn-sm btn-outline-info', '+5')
  pclose.title = 'Play the closing transition: the last 5 s of this segment (up to its end) — check where it ends'
  pclose.onclick = () => { bindScrubber(v, s, segLabel); previewFrom(globalRow, 'close') }
  const ptrans = el('button', 'btn btn-sm btn-outline-warning', '⇄')
  ptrans.title = 'Play the cross-clip transition: this segment’s tail crossfading into the next (or the previous into this, if it’s the last) — watch the actual fade'
  ptrans.onclick = () => { bindScrubber(v, s, segLabel); previewFrom(globalRow, 'trans') }
  const pall = el('button', 'btn btn-sm btn-outline-success', '▶')
  pall.title = 'Play from this segment to the end'
  pall.onclick = () => { bindScrubber(v, s, segLabel); previewFrom(globalRow, 'all') }
  const lockBtn = el('button', 'btn btn-sm btn-outline-secondary', s.locked ? '🔒' : '🔓')
  lockBtn.title = s.locked ? 'Unlock' : 'Lock'
  lockBtn.onclick = () => {
    s.locked = !s.locked
    renderVideoLayers()
    if (!s.locked) bindScrubber(v, s, segLabel)
  }
  const delBtn = el('button', 'btn btn-sm btn-outline-danger', '🗑️')
  delBtn.title = 'Delete segment'
  delBtn.disabled = !!s.locked
  delBtn.onclick = () => { v.segments.splice(v.segments.indexOf(s), 1); renderVideoLayers() }
  row.append(startIn, endIn, nameIn, p1, popen, pclose, ptrans, pall, lockBtn, delBtn)
  return row
}

function retargetEditPlayer() {
  const d = state.editDraft
  if (!d) return
  const fv = d.videos.find((v) => M.videoIdFromInput(v.videoId))
  const vid = fv ? M.videoIdFromInput(fv.videoId) : ''
  if (!vid) return
  if (state.editPlayer && state.editPlayer.videoId === vid) return
  if (state.editPlayer) { try { state.editPlayer.destroy() } catch { }; state.editPlayer = null }
  createEditPlayer(vid)
}

function activeEditPlayer() {
  return state.editPlayer || state.previewCtl || null
}

function playerTime() {
  try {
    const p = activeEditPlayer()
    if (p && typeof p.getCurrentTime === 'function') {
      const t = p.getCurrentTime()
      return isFinite(t) ? Math.round(t * 1000) / 1000 : null
    }
  } catch { }
  return null
}

function playerStopped() {
  try {
    const p = activeEditPlayer()
    if (p && typeof p.getPlayerState === 'function') {
      const s = p.getPlayerState()
      return s !== 1
    }
  } catch { }
  return false
}

function clearScrubber() {
  state.scrubSeg = null
  state._scrubDragging = false
  if (state._scrubSeekTimer) { clearTimeout(state._scrubSeekTimer); state._scrubSeekTimer = null }
  if (state._scrubSettleTimer) { clearTimeout(state._scrubSettleTimer); state._scrubSettleTimer = null }
  const box = $('seg-scrubber')
  if (box) box.hidden = true
}

function bindScrubber(v, s, fallbackLabel) {
  const box = $('seg-scrubber')
  const range = $('seg-scrub-range')
  if (!box || !range) return false
  const videoId = M.videoIdFromInput(v && v.videoId)
  const start = Number(s && s.start)
  const end = Number(s && s.end)
  if (!videoId || s.start === '' || s.end === '' || !isFinite(start) || !isFinite(end) || end <= start) {
    if (state.scrubSeg && state.scrubSeg.s === s) clearScrubber()
    return false
  }
  const label = (s.label && s.label.trim()) || fallbackLabel || 'Segment'
  state.scrubSeg = { v, s, videoId, start, end, label }
  range.min = String(start)
  range.max = String(end)
  range.step = (end - start) > 120 ? '0.5' : '0.1'
  const t = playerTime()
  const clamped = (t != null && isFinite(t)) ? Math.min(end, Math.max(start, t)) : start
  if (!state._scrubDragging) range.value = String(clamped)
  const lbl = $('seg-scrub-label')
  if (lbl) lbl.textContent = `${label} (${M.fmtTime(start)}–${M.fmtTime(end)})`
  const bs = $('seg-scrub-start')
  const be = $('seg-scrub-end')
  if (bs) bs.textContent = (Math.round(start * 10) / 10) + 's'
  if (be) be.textContent = (Math.round(end * 10) / 10) + 's'
  box.hidden = false
  return true
}

async function seekScrubTo(targetTime) {
  const seg = state.scrubSeg
  const t = Math.max(0, Math.round(Number(targetTime) * 1000) / 1000)
  if (!isFinite(t)) return
  if (state.previewCtl) {
    let previewPlayer = null
    try { previewPlayer = state.previewCtl.player ? state.previewCtl.player() : null } catch { }
    try { state.previewCtl.detach ? state.previewCtl.detach() : state.previewCtl.stop() } catch { }
    state.previewCtl = null
    if (previewPlayer) state.editPlayer = previewPlayer
  }
  let p = state.editPlayer
  if (!p && seg && seg.videoId) p = await createEditPlayer(seg.videoId)
  if (!p) return
  if (seg && seg.videoId && p.videoId !== seg.videoId) {
    loadInto(p, seg.videoId, t)
    p.videoId = seg.videoId
  } else if (typeof p.seekTo === 'function') {
    p.seekTo(t, true)
  }
  const code = $('player-time')
  if (code) code.textContent = t + 's'
  if (seg && typeof p.getPlayerState === 'function' && p.getPlayerState() === 1) {
    if (state._segWatch) clearInterval(state._segWatch)
    const end = seg.end
    let entered = t < end - 0.02
    const startedAt = Date.now()
    state._segWatch = setInterval(() => {
      try {
        const cur = p.getCurrentTime()
        if (!isFinite(cur)) return
        if (cur < end - 0.02) entered = true
        if ((entered || Date.now() - startedAt > 1500) && cur >= end - 0.02) {
          p.pauseVideo()
          clearInterval(state._segWatch)
          state._segWatch = null
        }
      } catch { clearInterval(state._segWatch); state._segWatch = null }
    }, 50)
  }
}

function startPlayerTimeDisplay() {
  stopPlayerTimeDisplay()
  const code = $('player-time')
  if (!code) return
  const tick = () => {
    if (state._scrubDragging) return
    let time = null
    try {
      const p = activeEditPlayer()
      if (p && typeof p.getCurrentTime === 'function') time = p.getCurrentTime()
    } catch { }
    if (time == null || !isFinite(time)) { code.textContent = '—'; return }
    code.textContent = (Math.round(time * 1000) / 1000) + 's'
    if (state.scrubSeg) {
      const range = $('seg-scrub-range')
      if (range) range.value = String(Math.min(state.scrubSeg.end, Math.max(state.scrubSeg.start, time)))
    }
  }
  tick()
  state._timeTick = setInterval(tick, 100)
}

function stopPlayerTimeDisplay() {
  if (state._timeTick) { clearInterval(state._timeTick); state._timeTick = null }
  const code = $('player-time')
  if (code) code.textContent = '—'
}

async function playClipNow(clip) {
  const vid = clip.videoId
  if (!vid) { setStatus('Give this segment a video first (the block above it).', 'err'); return }
  const start = Number(clip.start), end = Number(clip.end)
  if (clip.start === '' || clip.end === '' || clip.start == null || clip.end == null || !isFinite(start) || !isFinite(end)) {
    setStatus('Give the segment a start and end first.', 'err')
    return
  }
  stopPreview()
  let p = state.editPlayer
  try {
    if (!p) p = await createEditPlayer(vid)
    if (!p) throw new Error('player unavailable')
    if (vid !== p.videoId) {
      loadInto(p, vid, start)
      p.videoId = vid
    } else {
      p.seekTo(start, true)
    }
    p.playVideo()
    if (state._segWatch) clearInterval(state._segWatch)
    let entered = false
    const startedAt = Date.now()
    state._segWatch = setInterval(() => {
      try {
        const t = p.getCurrentTime()
        if (!isFinite(t)) return
        if (t < end - 0.02) entered = true
        if ((entered || Date.now() - startedAt > 1500) && t >= end - 0.02) {
          p.pauseVideo()
          clearInterval(state._segWatch)
          state._segWatch = null
        }
      } catch { clearInterval(state._segWatch); state._segWatch = null }
    }, 50)
  } catch {
    setStatus('The player is not available right now (YouTube unreachable?) — play it from the Play page later.', 'err')
  }
}

function editorClipList() {
  const d = state.editDraft
  if (!d) return []
  const num = (t) => (Number.isFinite(Number(t)) ? Number(t) : NaN)
  const out = []
  let row = 0
  for (const v of d.videos) {
    const vid = M.videoIdFromInput(v.videoId)
    for (const s of v.segments) {
      const start = num(s.start), end = num(s.end)
      if (vid && isFinite(start) && isFinite(end)) out.push({ row, videoId: vid, start, end, label: s.label || '' })
      row++
    }
  }
  return out
}

async function previewFrom(index, mode) {
  if (!state.editDraft) return
  const all = editorClipList()
  const ci = all.findIndex((c) => c.row === index)
  if (ci === -1) {
    setStatus('Complete this segment (video + start + end) first.', 'err')
    return
  }
  stopPreview()
  if (state._segWatch) { clearInterval(state._segWatch); state._segWatch = null }
  if (state.editPlayer) { try { state.editPlayer.destroy() } catch { }; state.editPlayer = null }
  const box = $('yt-player')
  const base = all.map(({ row, ...c }) => c)
  let clips
  let doneMsg
  const cur = base[ci]
  if (mode === 'all') {
    clips = base.slice(ci)
    doneMsg = `All ${clips.length} clip${clips.length > 1 ? 's' : ''} played.`
  } else if (mode === 'open') {
    clips = [{ ...cur, end: Math.min(cur.end, cur.start + 5),
      label: (cur.label ? cur.label + ' · ' : '') + 'opening' }]
    doneMsg = 'Opening preview finished.'
  } else if (mode === 'close') {
    clips = [{ ...cur, start: Math.max(cur.start, cur.end - 5),
      label: (cur.label ? cur.label + ' · ' : '') + 'closing' }]
    doneMsg = 'Closing preview finished.'
  } else if (mode === 'trans') {
    const prev = ci > 0 ? base[ci - 1] : null
    const next = ci < base.length - 1 ? base[ci + 1] : null
    if (next) {
      clips = [
        { videoId: cur.videoId, start: Math.max(cur.start, cur.end - 2.5), end: cur.end,
          label: (cur.label ? cur.label + ' · ' : '') + 'tail' },
        { videoId: next.videoId, start: next.start, end: Math.min(next.end, next.start + 2.5),
          label: (next.label ? next.label + ' · ' : '') + 'head' },
      ]
      doneMsg = 'Transition preview finished.'
    } else if (prev) {
      clips = [
        { videoId: prev.videoId, start: Math.max(prev.start, prev.end - 2.5), end: prev.end,
          label: (prev.label ? prev.label + ' · ' : '') + 'tail' },
        { videoId: cur.videoId, start: cur.start, end: Math.min(cur.end, cur.start + 2.5),
          label: (cur.label ? cur.label + ' · ' : '') + 'head' },
      ]
      doneMsg = 'Transition preview finished.'
    } else {
      clips = [cur]
      doneMsg = 'Preview finished.'
    }
  } else {
    clips = [cur]
    doneMsg = 'Preview finished.'
  }
  let ctl = null
  let alive = true
  state.previewCtl = {
    stop: () => { alive = false; if (ctl) ctl.stop() },
    detach: () => { alive = false; if (ctl && ctl.detach) ctl.detach() },
    player: () => (ctl && ctl.player ? ctl.player() : null),
    getCurrentTime: () => (ctl && typeof ctl.getCurrentTime === 'function' ? ctl.getCurrentTime() : null),
    getPlayerState: () => (ctl && typeof ctl.getPlayerState === 'function' ? ctl.getPlayerState() : -1),
  }
  setStatus(mode === 'all'
    ? `Playing from clip ${index + 1} to the end…`
    : mode === 'open'
      ? `Previewing clip ${index + 1} opening (first 5 s)…`
      : mode === 'close'
        ? `Previewing clip ${index + 1} closing (last 5 s)…`
        : mode === 'trans'
          ? `Previewing clip ${index + 1} transition (the crossfade)…`
          : `Previewing clip ${index + 1}…`)
  try {
    ctl = await playAll(box, clips, { startAt: 0,
      onClip: (i) => { if (alive) setStatus(`Preview ${i + 1}/${clips.length}: ${clips[i].label || 'clip ' + (i + 1)}`) },
      onDone: () => {
        if (!alive) return
        finishPreview(doneMsg, clips[clips.length - 1] ? clips[clips.length - 1].videoId : null)
      } })
    if (!alive) { try { ctl.stop() } catch { } ; return }
  } catch (e) {
    alive = false
    state.previewCtl = null
    if (e.message !== 'stopped') setStatus('Preview needs the YouTube player: ' + e.message, 'err')
  }
}

function finishPreview(msg, previewVid = null) {
  let previewPlayer = null
  if (state.previewCtl) {
    try { previewPlayer = state.previewCtl.player ? state.previewCtl.player() : null } catch { }
    try { state.previewCtl.detach() } catch { }
    state.previewCtl = null
  }
  setStatus(msg, 'ok')
  if (previewPlayer) {
    if (previewVid) previewPlayer.videoId = previewVid
    state.editPlayer = previewPlayer
    return
  }
  const d = state.editDraft
  if (!d) return
  const fv = d.videos.find((v) => M.videoIdFromInput(v.videoId))
  const vid = fv ? M.videoIdFromInput(fv.videoId) : ''
  if (vid && !state.editPlayer) createEditPlayer(vid)
}

function stopPreview() {
  if (state.previewCtl) { try { state.previewCtl.stop() } catch { }; state.previewCtl = null }
}

async function saveVideoPage() {
  const r = state.editing
  const d = state.editDraft
  if (!r || !d) return
  const fail = (msg) => setSaveStatus(msg, 'alert-danger')
  setSaveStatus('', '')
  d.title = $('seg-title').value
  const noteEl = $('seg-note')
  if (noteEl) {
    const note = noteEl.value.trim()
    const isPub = !!($('seg-note-public') && $('seg-note-public').checked)
    if (note && isPub) { r.note = note; delete r.privateNote }
    else if (note) { r.privateNote = note; delete r.note }
    else { delete r.note; delete r.privateNote }
  }
  const nVideos = M.applyDraftToRecord(r, d)
  if (!nVideos) return fail('Add at least one complete video: a YouTube link and a segment (start + end).')
  const wasPublished = isLocked(r) && !state.deleted.has(r.hash)
  const { prepared, init } = await persistRecord(r)
  if (wasPublished) {
    try {
      await publishPublic(r, prepared, init)
      setSaveStatus('', '')
      setStatus('Saved — the revision is published: the public link now shows the new version.', 'ok')
    } catch (e) {
      setSaveStatus(`Saved on this device. The public link could not be updated (${e.message}).`, 'alert-warning')
    }
  } else {
    setSaveStatus(state.relays.length
      ? 'Saved privately (not public). Publish — the button next to Save — makes a link everybody with it can view.'
      : 'Saved on this device (no relays configured). A relay is needed to publish (key menu → ⚙ Relays).', 'alert-info')
  }
  syncVideoUi(r)
}


function writePreparedBack(r, prepared) {
  r.hash = prepared.hash
  r.nonce = prepared.nonce
  r.sig = prepared.sig
}

async function persistRecord(r) {
  const firstPrepare = !r.sig
  const oldHash = r.hash
  let prepared, init
  if (firstPrepare && hasPrivateFields(r)) {
    const pubInit = stripPrivateFields(stripLocked(r))
    M.mineRecord(pubInit, mineBits())
    state.identity.signRecord(pubInit)
    init = pubInit
    r.hash = init.hash
    if (init.v != null) r.v = init.v
    r.updatedTs = Math.max(Date.now(), (init.updatedTs || 0) + 1)
    prepared = stripLocked(r)
    M.mineRevision(prepared, mineBits())
    state.identity.signRecord(prepared)
  } else {
    prepared = prepareForPublish(r)
    init = firstPrepare ? prepared : ((await getInit(r.hash)) || prepared)
  }
  writePreparedBack(r, prepared)
  const clean = stripLocked(r)
  await saveRecord(clean)
  if (oldHash && oldHash !== r.hash) {
    await deleteRecord(oldHash)
    state.records = state.records.filter((x) => x.hash !== oldHash)
  }
  state.records = state.records.filter((x) => x.hash !== r.hash)
  state.records.push(clean)
  state.records.sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0))
  renderLibraryList()
  if (firstPrepare) await saveInit(init)
  if (state.relays.length && !state.deleted.has(prepared.hash)) {
    try { await putPrivateEverywhere(state.relays, state.identity, { init, current: prepared }) } catch { }
  }
  return { prepared, init }
}

async function publishPublic(r, prepared, init) {
  if (!state.relays.length) {
    throw new Error('set at least one relay first (key menu → ⚙ Relays) — e.g. ws://localhost:4500')
  }
  const pubCurrent = publicCopyForPublish(prepared)
  const pub = await republishIfMissing(state.relays, init, pubCurrent, state.identity)
  notePow(pub.floor)
  if (pub.ok + pub.skipped === 0) {
    throw new Error(pub.errors.join(' | ') || 'no relay accepted the link')
  }
  state.published.add(prepared.hash)
  savePublished()
  const link = shareLink(prepared.hash)
  if (state.editing && state.editing.hash === prepared.hash) {
    $('link-box').style.display = 'block'
    $('link-anchor').textContent = link
    $('link-anchor').href = link
  }
  return { ok: pub.ok, skipped: pub.skipped, total: pub.total, errors: pub.errors, link }
}

async function publishRecord(r, btn, { silentButton = false } = {}) {
  if (r.author && r.author !== state.identity.fingerprint) {
    setStatus('Only the seed whose fingerprint is in the link can publish to it. Send the link to share it with someone.', 'err')
    return
  }
  if (r.type === 'group' && !r.videoId) { setStatus('This video has no video set yet.', 'err'); return }
  let rekeyed = false
  if (state.deleted.has(r.hash)) {
    r.sig = null
    if (state.kept.has(r.hash)) { state.kept.delete(r.hash); saveKept() }
    rekeyed = true
  }
  if (btn && !silentButton) btn.textContent = 'publishing…'
  try {
    const { prepared, init } = await persistRecord(r)
    const res = await publishPublic(r, prepared, init)
    const copied = await copyText(res.link)
    const covered = res.ok + (res.skipped || 0)
    const where = covered === res.total
      ? `all ${res.total} relay${res.total > 1 ? 's' : ''}`
      : `${covered}/${res.total} relays (${res.errors.join('; ')})`
    const newLink = rekeyed ? ' (new link — the previous one was deleted)' : ''
    setStatus(`Published ✓ to ${where}${newLink} — everybody with this link can view these slots. ${copied ? 'Link copied' : 'Select the link and copy it manually'}: ${res.link}`, 'ok')
    syncVideoUi(r)
    renderLibraryList()
    filterLibrary($('lib-search').value)
    if (btn && !silentButton) setTimeout(() => { btn.textContent = '🌐 Publish' }, 1500)
  } catch (e) {
    if (btn && !silentButton) btn.textContent = '🌐 Publish'
    setStatus(`Publish failed: ${e.message}`, 'err')
  }
}

async function unpublishRecord(r, btn) {
  if (!state.relays.length) {
    setStatus('Set at least one relay first (key menu → ⚙ Relays).', 'err')
    return
  }
  if (btn) btn.textContent = 'removing…'
  try {
    const res = await deleteEverywhere(state.relays, r.hash, state.identity)
    state.published.delete(r.hash)
    savePublished()
    state.deleted.add(r.hash)
    saveDeleted()
    state.kept.add(r.hash)
    saveKept()
    if (state.liveRoomFor === r.hash) closeLiveRoom()
    if (state.editing && state.editing.hash === r.hash) $('link-box').style.display = 'none'
    setStatus(`Public link removed ✓ (${res.ok}/${res.total} relays) — everyone holding it now sees “deleted”. Your copy on this device is kept; Publish again to make a new link.`, 'ok')
    syncVideoUi(r)
    renderLibraryList()
    filterLibrary($('lib-search').value)
  } catch (e) {
    setStatus(`Could not remove the public link: ${e.message}`, 'err')
  } finally {
    if (btn) btn.textContent = '🙈 Delete public link'
  }
}

async function openByLink() {
  const hash = parseShareLink($('open-link').value)
  if (!hash) { setStatus('Enter a link id (32 hex) or a share link.', 'err'); return }
  if (!state.relays.length) { setStatus('Set at least one relay first (Network section).', 'err'); return }
  setStatus('Opening link…')
  const { rec, verdict } = await fetchAndKeep(hash)
  if (!rec) { setStatus(verdict.text, verdict.kind); return }
  if (isMine(rec)) openLiveRoom(rec)
  state._pendingVerdict = verdict
  go(`/play/${rec.hash}`)
}

async function fetchAndKeep(hash) {
  const bad = (text) => ({ verdict: { text, kind: 'err' } })
  try {
    const v = await fetchLinkAny(state.relays, hash)
    if (v.state === 'missing') return bad(`No link ${hash} on any configured relay.`)
    if (v.state === 'broken') return bad(`Link ${hash} appears damaged or forged — ${v.reason}. Nothing was loaded.`)
    if (v.state === 'deleted') {
      state.deleted.add(hash)
      saveDeleted()
      renderLibraryList()
      return bad(`Link ${hash} was deleted by its author.`)
    }
    if (!v.record) return bad(`Link ${hash} has no usable revision.`)
    const rec = v.record
    const local = state.records.find((r) => r.hash === rec.hash)
    let refreshed = false
    if (!local) {
      await saveRecord(rec)
      state.records.unshift(rec)
      state.records.sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0))
      renderLibraryList()
    } else if ((rec.updatedTs || 0) > (local.updatedTs || 0)) {
      for (const k of Object.keys(local)) if (!(k in rec)) delete local[k]
      Object.assign(local, rec)
      refreshed = true
      await saveRecord(local)
      state.records.sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0))
      renderLibraryList()
    }
    if (v.init) await saveInit(v.init)
    state.published.add(rec.hash)
    savePublished()
    const who = `“${rec.title || rec.type}”`
    const ok = v.state === 'verified'
    const fresh = refreshed ? ' This device held an older version — it is now up to date.' : ''
    return { rec, verdict: {
      text: ok
        ? `Opened ${who} ✓ verified (the seed inside the link signed every revision).${fresh}`
        : `Opened ${who} ⚠ hijacked — a different seed touched this link; showing the last revision by the original author.${fresh}`,
      kind: ok ? 'ok' : 'err' } }
  } catch (e) {
    return bad(`Could not open: ${e.message}`)
  }
}


function askDelete(r) {
  state.deleteTarget = r
  $('delete-target').textContent = r.title || '(untitled)'
  const mine = isMine(r) && isLocked(r) && state.relays.length
  $('delete-note').textContent = mine
    ? 'This also removes it from the network — a tombstone is FINAL: the link id is dead everywhere, for everyone.'
    : 'It will be removed from this device' + (isLocked(r) ? ' (the network copy stays — only its author can tombstone it).' : ' (there is no live network copy of it right now).')
  bootstrap.Modal.getOrCreateInstance($('delete-modal')).show()
}

async function confirmDelete() {
  bootstrap.Modal.getInstance($('delete-modal')).hide()
  const r = state.deleteTarget
  state.deleteTarget = null
  if (!r) return
  const mine = isMine(r) && isLocked(r) && state.relays.length
  if (mine) {
    try {
      await deleteEverywhere(state.relays, r.hash, state.identity)
      setStatus(`Deleted “${r.title || r.type}” — tombstone published. The link id is dead (final).`, 'ok')
    } catch (e) {
      setStatus(`Network delete failed: ${e.message} — removed locally only.`, 'err')
    }
  } else if (isLocked(r)) {
    setStatus('That link belongs to another seed — only its author can delete it. Removed locally only.', 'err')
  }
  state.deleted.add(r.hash)
  saveDeleted()
  state.published.delete(r.hash)
  savePublished()
  if (state.kept.has(r.hash)) { state.kept.delete(r.hash); saveKept() }
  if (state.liveRoomFor === r.hash) closeLiveRoom()
  await deleteRecord(r.hash)
  state.records = state.records.filter((x) => x.hash !== r.hash)
  if (state.editing && state.editing.hash === r.hash) state.editing = null
  renderLibraryList()
}


async function renderPlayPage(hash) {
  const view = $('view-play')
  view.hidden = false
  if (state._pendingVerdict) {
    const v = state._pendingVerdict
    state._pendingVerdict = null
    setStatus(v.text, v.kind)
  }
  $('play-status').textContent = ''
  $('play-title').textContent = hash ? 'Loading…' : 'Press Start to Begin'
  const pn = $('play-note')
  if (pn) { pn.textContent = ''; pn.hidden = true }
  $('clip-list').innerHTML = ''
  $('play-all-btn').disabled = true
  clearPlayScrubber()
  if (!hash) return

  let rec = state.records.find((x) => x.hash === hash)
  if (!rec) {
    const res = await fetchAndKeep(hash)
    if (res.verdict) setStatus(res.verdict.text, res.verdict.kind)
    rec = res.rec
  }
  if (!rec) { $('play-title').textContent = 'Not found'; return }
  if (state.playCtl) { try { state.playCtl.stop() } catch { }; state.playCtl = null }
  state.playRecord = rec
  renderPlay(rec)
}

function renderPlay(rec) {
  const clips = M.resolvePlayList(rec)
  $('play-title').textContent = rec.title || (rec.type === 'group' ? 'Video' : 'Story')
  const pn = $('play-note')
  if (pn) {
    const note = (rec.note || '').trim() || (isMine(rec) && rec.privateNote ? `🔒 ${rec.privateNote.trim()}` : '')
    pn.textContent = note
    pn.hidden = !note
  }
  syncImportButton(rec)
  if (clips.length === 0) {
    $('play-status').textContent = 'Nothing to play yet — add some segments first.'
    return
  }
  const list = $('clip-list')
  list.innerHTML = ''
  clips.forEach((c, i) => {
    const item = el('div', 'segment-item')
    item.appendChild(el('strong', null, `${c.label} (${M.fmtTime(c.start)}–${M.fmtTime(c.end)})`))
    const btn = el('button', 'btn btn-sm btn-outline-primary', '▶')
    btn.title = `Play this segment (${M.fmtTime(c.start)}–${M.fmtTime(c.end)})`
    btn.onclick = () => startPlay(i, { paused: false })
    item.appendChild(btn)
    list.appendChild(item)
  })
  $('play-all-btn').disabled = false
  $('play-status').textContent = rec.type === 'story'
    ? `${clips.length} clips across ${new Set(clips.map((c) => c.videoId)).size} video(s) — played in order.`
    : `${clips.length} segments — played in order.`
  startPlay(0, { paused: true })
}

async function startPlay(startAt, { paused = false } = {}) {
  if (!state.playRecord) return
  const clips = M.resolvePlayList(state.playRecord)
  const box = $('play-player')
  const old = state.playCtl
  state.playCtl = null
  if (old) old.stop()
  try {
    const ctl = await playAll(box, clips, {
      startAt,
      startPaused: paused,
      onClip: (i, c) => {
        $('play-title').textContent = c.label || (state.playRecord && state.playRecord.title) || ''
        $('play-status').textContent = `${i + 1}/${clips.length}`
        bindPlayScrubber(c, i, clips.length)
      },
      onDone: () => { $('play-status').textContent = '✅ All segments played!'; clearPlayScrubber() },
    })
    if (state.playCtl) { ctl.stop(); return }
    state.playCtl = ctl
    $('play-all-btn').disabled = false
  } catch (e) {
    state.playCtl = null
    clearPlayScrubber()
    $('play-status').textContent = `Playback failed: ${e.message}`
    $('play-all-btn').disabled = false
  }
}

function playAllFromStart() {
  startPlay(0, { paused: false })
}

function playTime() {
  const ctl = state.playCtl
  if (!ctl || typeof ctl.getCurrentTime !== 'function') return null
  try { return ctl.getCurrentTime() } catch { return null }
}

function clearPlayScrubber() {
  state.playScrub = null
  state._playScrubDragging = false
  if (state._playScrubSeekTimer) { clearTimeout(state._playScrubSeekTimer); state._playScrubSeekTimer = null }
  if (state._playScrubTick) { clearInterval(state._playScrubTick); state._playScrubTick = null }
  const box = $('play-scrubber')
  if (box) box.hidden = true
}

function bindPlayScrubber(clip, index, total) {
  const box = $('play-scrubber')
  const range = $('play-scrub-range')
  if (!box || !range) return
  const start = Number(clip.start), end = Number(clip.end)
  if (!isFinite(start) || !isFinite(end) || end <= start) { clearPlayScrubber(); return }
  const label = (clip.label && clip.label.trim()) || `Segment ${index + 1}`
  state.playScrub = { start, end }
  range.min = String(start)
  range.max = String(end)
  range.step = (end - start) > 120 ? '0.5' : '0.1'
  const t = playTime()
  if (!state._playScrubDragging) {
    range.value = String((t != null && isFinite(t)) ? Math.min(end, Math.max(start, t)) : start)
  }
  const lbl = $('play-scrub-label')
  if (lbl) lbl.textContent = `${label} (${M.fmtTime(start)}–${M.fmtTime(end)}) — clip ${index + 1}/${total}`
  const bs = $('play-scrub-start')
  const be = $('play-scrub-end')
  if (bs) bs.textContent = (Math.round(start * 10) / 10) + 's'
  if (be) be.textContent = (Math.round(end * 10) / 10) + 's'
  box.hidden = false
  if (!state._playScrubTick) {
    state._playScrubTick = setInterval(() => {
      if (state._playScrubDragging || !state.playScrub) return
      const t = playTime()
      if (t == null || !isFinite(t)) return
      const r = $('play-scrub-range')
      if (r) r.value = String(Math.min(state.playScrub.end, Math.max(state.playScrub.start, t)))
    }, 100)
  }
}


let syncChain = Promise.resolve()
function queueSync() {
  syncChain = syncChain.then(() => syncPrivateSpace()).catch(() => {})
  return syncChain
}

async function syncPrivateSpace() {
  if (!state.relays.length) return
  setStatus('Syncing private space…')
  try {
    const live = state.records.filter((r) => isMine(r) && !state.deleted.has(r.hash))
    const links = []
    for (const r of live) {
      const current = JSON.parse(JSON.stringify(r))
      if (!current.sig || !M.verifyRevisionPoW(current, mineBits())) {
        reMineForRepublish(current)
        state.identity.signRecord(current)
      }
      links.push({ init: (await getInit(r.hash)) || current, current })
    }
    const { remotes: rawRemotes, ok, total, errors, floor } = await syncPrivateEverywhere(state.relays, state.identity, links)
    notePow(floor)
    const byHash = new Map()
    for (const v of rawRemotes) {
      const id = v.hash || (v.record && v.record.hash)
      if (!id) continue
      const prev = byHash.get(id)
      if (!prev) { byHash.set(id, v); continue }
      const ts = (x) => (x.record && x.record.updatedTs) || 0
      byHash.set(id, ts(v) >= ts(prev) ? v : prev)
    }
    const remote = [...byHash.values()]
    let pulled = 0
    for (const v of remote) {
      if (v.state === 'deleted') {
        state.deleted.add(v.hash)
        if (state.kept.has(v.hash)) {
          continue
        }
        const i = state.records.findIndex((x) => x.hash === v.hash)
        if (i >= 0) { state.records.splice(i, 1); await deleteRecord(v.hash); pulled++ }
        continue
      }
      if (!v.record || state.deleted.has(v.hash)) continue
      const rec = v.record
      const i = state.records.findIndex((x) => x.hash === rec.hash)
      const newer = i < 0 || (rec.updatedTs || 0) > (state.records[i].updatedTs || 0)
      if (!newer) continue
      if (i < 0) state.records.push(rec); else state.records[i] = rec
      await saveRecord(rec)
      if (v.init) await saveInit(v.init)
      if (i < 0) {
        const pv = await fetchLinkAny(state.relays, rec.hash)
        if (pv.record) state.published.add(rec.hash)
      }
      pulled++
    }
    savePublished()
    state.records.sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0))
    renderLibraryList()
    let repushed = 0, resent = 0
    for (const r of state.records) {
      if (!isLocked(r) || state.deleted.has(r.hash)) continue
      const current = JSON.parse(JSON.stringify(r))
      if (hasPrivateFields(current)) {
        stripPrivateFields(current)
        reMineForRepublish(current)
        state.identity.signRecord(current)
      } else if (!current.sig || !M.verifyRevisionPoW(current, mineBits())) {
        reMineForRepublish(current)
        state.identity.signRecord(current)
      }
      const init = (await getInit(r.hash)) || current
      const res = await republishIfMissing(state.relays, init, current, state.identity)
      notePow(res.floor)
      if (res.ok) repushed++
    }
    for (const h of [...state.deleted]) {
      try { await deleteEverywhere(state.relays, h, state.identity); resent++ } catch { }
    }
    const detail = pulled
      ? `${pulled} item${pulled > 1 ? 's' : ''} added to this device`
      : 'up to date'
    if (ok === total) {
      setStatus(`Library synced — ${detail}.`, 'ok')
    } else {
      setStatus(`Library synced via ${ok}/${total} relays — ${detail}; the other relay(s) did not confirm (check ⚙ Relays).`, 'err')
    }
  } catch (e) {
    setStatus(`Sync failed: ${e.message} — check ⚙ Relays (key menu).`, 'err')
  }
}


let liveRefreshTimer = null

function openLiveRoom(rec) {
  closeLiveRoom()
  if (!state.relays.length) return
  const room = new Room(state.relays[0], roomName(rec.hash), { onPow: notePow })
  state.liveRoom = room
  state.liveRoomFor = rec.hash
  room.connect()
    .then(() => {
      room.doc.on('update', (_u, origin) => {
        if (!origin) return
        liveRefresh(rec.hash)
      })
    })
    .catch(() => { })
}

function closeLiveRoom() {
  if (liveRefreshTimer) { clearTimeout(liveRefreshTimer); liveRefreshTimer = null }
  if (state.liveRoom) {
    try { state.liveRoom.close() } catch { }
    state.liveRoom = null
    state.liveRoomFor = ''
  }
}

function liveRefresh(hash) {
  if (liveRefreshTimer) clearTimeout(liveRefreshTimer)
  liveRefreshTimer = setTimeout(() => {
    liveRefreshTimer = null
    const room = state.liveRoom
    if (!room || state.liveRoomFor !== hash || !room.connected) return
    ;(async () => {
      const cell = await room.get(hash)
      const v = verifyLink(cell, hash)
      if (v.state === 'deleted') {
        state.deleted.add(hash)
        saveDeleted()
        if (state.kept.has(hash)) {
          setStatus(`The public link was removed. Your local copy is kept.`, 'ok')
          return
        }
        const i = state.records.findIndex((r) => r.hash === hash)
        if (i >= 0) {
          state.records.splice(i, 1)
          await deleteRecord(hash)
          renderLibraryList()
        }
        setStatus(`Link ${hash} was deleted by its author.`, 'err')
        return
      }
      if (!v.record) return
      const i = state.records.findIndex((r) => r.hash === hash)
      if (i >= 0 && (v.record.updatedTs || 0) > (state.records[i].updatedTs || 0)) {
        state.records[i] = v.record
        await saveRecord(v.record)
        renderLibraryList()
        setStatus(`“${v.record.title || v.record.type}” updated live (another tab or device).`, 'ok')
      }
    })().catch(() => {})
  }, 250)
}


function triggerJsonDownload(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}

async function downloadBackup() {
  const inits = new Map((await allInits()).map((i) => [i.hash, i]))
  const obj = buildBackup({ identity: state.identity, records: state.records, inits })
  triggerJsonDownload(obj, `keyslots-backup-${new Date().toISOString().slice(0, 10)}.json`)
  setStatus(`Backup downloaded — ${obj.records.length} record(s) + your phrase, UNENCRYPTED. Keep it where only you can read it.`, 'ok')
}

async function downloadEncryptedBackup() {
  const p1 = $('backup-enc-pass').value
  const p2 = $('backup-enc-pass2').value
  if (!p1) { $('backup-enc-error').textContent = 'Enter a passphrase.'; return }
  if (p1 !== p2) { $('backup-enc-error').textContent = 'Passphrases do not match.'; return }
  try {
    const inits = new Map((await allInits()).map((i) => [i.hash, i]))
    const obj = buildBackup({ identity: state.identity, records: state.records, inits })
    const enc = await encryptBackup(obj, p1)
    $('backup-enc-pass').value = ''
    $('backup-enc-pass2').value = ''
    bootstrap.Modal.getInstance($('backup-enc-modal')).hide()
    triggerJsonDownload(enc, `keyslots-backup-${new Date().toISOString().slice(0, 10)}.enc.json`)
    setStatus(`Encrypted backup downloaded — ${obj.records.length} record(s) + your phrase, AES-256-GCM encrypted.`, 'ok')
  } catch (e) {
    $('backup-enc-error').textContent = `Could not encrypt backup: ${e.message}`
  }
}

let pendingEncryptedBackupText = null

async function applyParsedBackup(back) {
  const sameKey = state.identity && back.phrase === state.identity.phrase
  const warn = sameKey
    ? 'This backup uses the SAME key as this device.'
    : 'This backup uses a DIFFERENT key — this device will switch to the backup\'s identity (its phrase, its library).'
  if (!confirm(`Restore the backup (${back.records.length} record(s))? ${warn}`)) return
  try {
    if (!sameKey) {
      savePhrase(back.phrase)
      state.identity = await deriveIdentity(back.phrase)
      renderIdentity()
    }
    const merged = mergeBackup(state.records, back.records)
    for (const r of merged.records) await saveRecord(r)
    for (const [h, init] of Object.entries(back.inits)) {
      if (init && typeof init === 'object') await saveInit(init)
    }
    for (const h of Object.keys(back.inits)) state.published.add(h)
    state.records = merged.records.sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0))
    savePublished()
    renderLibraryList()
    route()
    setStatus(`Backup restored — ${merged.added} added, ${merged.updated} updated, ${merged.unchanged} unchanged${merged.skipped ? `, ${merged.skipped} skipped` : ''}.`, 'ok')
  } catch (e) {
    setStatus(`Restore failed: ${e.message}`, 'err')
  }
}

async function restoreBackup(file) {
  let text
  try { text = await file.text() } catch (e) { setStatus(`Could not read the file: ${e.message}`, 'err'); return }
  if (isEncryptedBackup(text)) {
    pendingEncryptedBackupText = text
    $('backup-dec-pass').value = ''
    $('backup-dec-error').textContent = ''
    const m = $('backup-dec-modal')
    const focusField = () => {
      $('backup-dec-pass').focus()
      m.removeEventListener('shown.bs.modal', focusField)
    }
    m.addEventListener('shown.bs.modal', focusField)
    bootstrap.Modal.getOrCreateInstance(m).show()
    return
  }
  let back
  try { back = parseBackup(text) } catch (e) { setStatus(`Restore failed: ${e.message}`, 'err'); return }
  await applyParsedBackup(back)
}

async function unlockEncryptedBackup() {
  if (!pendingEncryptedBackupText) return
  const pass = $('backup-dec-pass').value
  if (!pass) { $('backup-dec-error').textContent = 'Enter the passphrase.'; return }
  try {
    const back = await decryptBackup(pendingEncryptedBackupText, pass)
    pendingEncryptedBackupText = null
    $('backup-dec-pass').value = ''
    bootstrap.Modal.getInstance($('backup-dec-modal')).hide()
    await applyParsedBackup(back)
  } catch (e) {
    $('backup-dec-error').textContent = e.message
  }
}


function wireUp() {
  $('btn-add-story').onclick = () => {
    createNewStoryDraft()
    go('/video/new')
  }
  $('lib-search').oninput = (e) => filterLibrary(e.target.value)
  $('open-link-btn').onclick = openByLink
  $('open-link').onkeydown = (e) => { if (e.key === 'Enter') openByLink() }
  $('btn-sync').onclick = () => queueSync()
  let relayCommitTimer = null
  const commitRelayField = () => {
    if (relayCommitTimer) { clearTimeout(relayCommitTimer); relayCommitTimer = null }
    const editable = parseRelayList($('net-relays').value)
    const next = ORIGIN_RELAY
      ? [ORIGIN_RELAY, ...editable.filter(u => u !== ORIGIN_RELAY)]
      : editable
    const same = next.length === state.relays.length && next.every((u, i) => u === state.relays[i])
    if (same) return
    saveRelays(next)
    renderNetwork()
    if (next.length) queueSync()
    const plain = next.filter((u) => u.startsWith('ws://'))
    if (location.protocol === 'https:' && plain.length) {
      setStatus(`This page is https — the browser blocks plain ws:// relays here. Use wss:// (TLS) for: ${plain.join(', ')}`, 'err')
    } else {
      setStatus('Relay list updated.', 'ok')
    }
  }
  $('net-relays').onchange = commitRelayField
  $('net-relays').oninput = () => {
    if (relayCommitTimer) clearTimeout(relayCommitTimer)
    relayCommitTimer = setTimeout(commitRelayField, 600)
  }
  $('player-time-copy').onclick = async () => {
    const t = playerTime()
    if (t == null) { setStatus('No player time to copy yet (the player is not ready).', 'err'); return }
    const s = String(Math.round(t * 1000) / 1000)
    const ok = await copyText(s)
    setStatus(ok ? `Copied ${s} s — paste it into a start or end field.` : 'Copy failed.', ok ? 'ok' : 'err')
  }
  const setBtn = $('player-time-set')
  if (setBtn) setBtn.onclick = () => {
    const t = playerTime()
    if (t == null) { setStatus('No player time yet (the player is not ready).', 'err'); return }
    const f = state.activeTimeField
    if (!f || !f.input || f.input.disabled || !f.input.isConnected) {
      setStatus('Click an unlocked start or end field first, then click ↙ set.', 'err')
      return
    }
    f.input.value = t
    f.onSet(t)
    if (state.scrubSeg) bindScrubber(state.scrubSeg.v, state.scrubSeg.s, state.scrubSeg.label)
    setStatus(`Set field to ${t} s.`, 'ok')
  }
  const scrubRange = $('seg-scrub-range')
  if (scrubRange) {
    const startDrag = () => {
      state._scrubDragging = true
      if (state._scrubSettleTimer) { clearTimeout(state._scrubSettleTimer); state._scrubSettleTimer = null }
    }
    const endDrag = () => {
      if (state._scrubSeekTimer) { clearTimeout(state._scrubSeekTimer); state._scrubSeekTimer = null }
      seekScrubTo(Number(scrubRange.value))
      if (state._scrubSettleTimer) clearTimeout(state._scrubSettleTimer)
      state._scrubSettleTimer = setTimeout(() => { state._scrubDragging = false }, 250)
    }
    scrubRange.addEventListener('pointerdown', startDrag)
    scrubRange.addEventListener('touchstart', startDrag, { passive: true })
    scrubRange.addEventListener('input', () => {
      startDrag()
      const val = Math.round(Number(scrubRange.value) * 1000) / 1000
      const code = $('player-time')
      if (code && isFinite(val)) code.textContent = val + 's'
      if (!state._scrubSeekTimer) {
        state._scrubSeekTimer = setTimeout(() => {
          state._scrubSeekTimer = null
          seekScrubTo(Number(scrubRange.value))
        }, 180)
      }
    })
    scrubRange.addEventListener('change', endDrag)
    scrubRange.addEventListener('pointerup', endDrag)
    scrubRange.addEventListener('pointercancel', endDrag)
    scrubRange.addEventListener('touchend', endDrag)
  }
  const nudge = (delta) => {
    const cur = playerTime()
    const base = cur != null ? cur : (scrubRange ? Number(scrubRange.value) : 0)
    const next = Math.max(0, Math.round((base + delta) * 1000) / 1000)
    if (scrubRange && state.scrubSeg) {
      scrubRange.value = String(Math.min(state.scrubSeg.end, Math.max(state.scrubSeg.start, next)))
    }
    seekScrubTo(next)
  }
  const backBtn = $('seg-nudge-back')
  const fwdBtn = $('seg-nudge-fwd')
  if (backBtn) backBtn.onclick = () => nudge(-0.5)
  if (fwdBtn) fwdBtn.onclick = () => nudge(0.5)
  const playRange = $('play-scrub-range')
  if (playRange) {
    const playSeekNow = () => {
      const ctl = state.playCtl
      const t = Number(playRange.value)
      if (ctl && ctl.seek && isFinite(t)) ctl.seek(t)
    }
    const pStartDrag = () => {
      state._playScrubDragging = true
      if (state._playScrubSeekTimer) { clearTimeout(state._playScrubSeekTimer); state._playScrubSeekTimer = null }
    }
    const pEndDrag = () => {
      if (state._playScrubSeekTimer) { clearTimeout(state._playScrubSeekTimer); state._playScrubSeekTimer = null }
      playSeekNow()
      setTimeout(() => { state._playScrubDragging = false }, 250)
    }
    playRange.addEventListener('pointerdown', pStartDrag)
    playRange.addEventListener('touchstart', pStartDrag, { passive: true })
    playRange.addEventListener('input', () => {
      pStartDrag()
      if (!state._playScrubSeekTimer) {
        state._playScrubSeekTimer = setTimeout(() => {
          state._playScrubSeekTimer = null
          playSeekNow()
        }, 120)
      }
    })
    playRange.addEventListener('change', pEndDrag)
    playRange.addEventListener('pointerup', pEndDrag)
    playRange.addEventListener('pointercancel', pEndDrag)
    playRange.addEventListener('touchend', pEndDrag)
    const pNudge = (delta) => {
      const ctl = state.playCtl
      if (!ctl || !state.playScrub) return
      const cur = playTime()
      const base = cur != null ? cur : Number(playRange.value)
      const clamped = Math.min(state.playScrub.end, Math.max(state.playScrub.start, Math.round((base + delta) * 1000) / 1000))
      playRange.value = String(clamped)
      ctl.seek(clamped)
    }
    const pBack = $('play-nudge-back')
    const pFwd = $('play-nudge-fwd')
    if (pBack) pBack.onclick = () => pNudge(-0.5)
    if (pFwd) pFwd.onclick = () => pNudge(0.5)
  }
  $('btn-add-video-layer').onclick = () => {
    if (!state.editDraft) return
    for (const v of state.editDraft.videos) for (const s of v.segments) s.locked = true
    state.editDraft.videos.push(emptyVideo())
    renderVideoUi()
  }
  $('net-status-close').onclick = () => setStatus('', '')
  $('save-status-close').onclick = () => setSaveStatus('', '')
  $('btn-save').onclick = saveVideoPage
  $('btn-publish').onclick = (e) => { if (state.editing) publishRecord(state.editing, e.target) }
  $('btn-unpublish').onclick = (e) => { if (state.editing) unpublishRecord(state.editing, e.target) }
  $('btn-copy-link').onclick = async () => {
    const ok = await copyText($('link-anchor').textContent)
    $('btn-copy-link').textContent = ok ? 'copied ✓' : 'select & copy'
    setTimeout(() => ($('btn-copy-link').textContent = '📋 Copy'), 1200)
  }
  $('seg-title').oninput = () => { if (state.editDraft) state.editDraft.title = $('seg-title').value }
  $('play-all-btn').onclick = playAllFromStart
  $('play-import-btn').onclick = playImportOnclick
  $('link-qr-copy').onclick = async () => {
    await copyText($('link-qr-url').textContent)
    $('link-qr-copy').textContent = '✓'
    setTimeout(() => { $('link-qr-copy').textContent = '📋 Copy link' }, 1200)
  }
  $('delete-confirm').onclick = confirmDelete
  $('backup-file').onchange = (e) => {
    const f = e.target.files && e.target.files[0]
    if (f) restoreBackup(f)
    e.target.value = ''
  }
  $('backup-enc-go').onclick = downloadEncryptedBackup
  $('backup-enc-pass2').onkeydown = (e) => { if (e.key === 'Enter') downloadEncryptedBackup() }
  $('backup-dec-go').onclick = unlockEncryptedBackup
  $('backup-dec-pass').onkeydown = (e) => { if (e.key === 'Enter') unlockEncryptedBackup() }
}

window.addEventListener('hashchange', route)
wireUp()
boot().then(() => {
  if (state.identity && handleSharedUrl()) route()
}).catch((e) => {
  console.error(e)
  document.body.innerHTML = ''
  const pre = el('pre', 'error-box', 'Failed to start: ' + (e && e.message ? e.message : String(e)))
  pre.style.cssText = 'color:#ff7b7b;white-space:pre-wrap;padding:24px;max-width:640px;margin:40px auto'
  document.body.appendChild(pre)
})
