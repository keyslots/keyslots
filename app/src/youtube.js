
let apiPromise = null

export function loadYouTube(timeoutMs = 8000) {
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT)
  if (!apiPromise) {
    apiPromise = new Promise((resolve, reject) => {
      const prev = window.onYouTubeIframeAPIReady
      let done = false
      const fail = (msg) => { if (!done) { done = true; apiPromise = null; reject(new Error(msg)) } }
      const timer = setTimeout(
        () => fail('the YouTube player could not be loaded (is youtube.com reachable from here?)'),
        timeoutMs)
      window.onYouTubeIframeAPIReady = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        prev && prev()
        resolve(window.YT)
      }
      const tag = document.createElement('script')
      tag.src = 'https://www.youtube.com/iframe_api'
      tag.onerror = () => fail('the YouTube player script could not be downloaded')
      document.head.appendChild(tag)
    })
  }
  return apiPromise
}

const ytTitleOf = (player) => {
  try { return (player.getVideoData && player.getVideoData().title) || '' } catch { return '' }
}

export async function createPlayer(container, videoId, { onReady, onStateChange } = {}) {
  const YT = await loadYouTube()
  const holder = container
  holder.innerHTML = ''
  const mount = document.createElement('div')
  holder.appendChild(mount)
  return new Promise((resolve, reject) => {
    let settled = false
    let player
    const failTimer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error('the YouTube player did not become ready (is youtube.com reachable from here?)')) }
    }, 12000)
    player = new YT.Player(mount, {
      width: '100%',
      height: '100%',
      videoId,
      playerVars: { controls: 1, rel: 0, origin: typeof location !== 'undefined' ? location.origin : undefined },
      events: {
        onReady: () => {
          if (settled) return
          settled = true
          clearTimeout(failTimer)
          onReady && onReady(player, ytTitleOf(player))
          resolve(player)
        },
        onStateChange: (e) => { onStateChange && onStateChange(e, player) },
        onError: () => {
          if (!settled) { settled = true; clearTimeout(failTimer); reject(new Error('the YouTube player reported an error (unavailable video or network)')) }
        },
      },
    })
  })
}

export function loadInto(player, videoId, startSeconds) {
  if (typeof player.loadVideoById !== 'function') return
  player.loadVideoById({ videoId, startSeconds: Math.max(0, Number(startSeconds) || 0), suggestedQuality: 'large' })
}

export async function playAll(container, clips, { startAt = 0, onClip, onDone, startPaused = false } = {}) {
  if (!clips.length) throw new Error('nothing to play')
  const first = clips[startAt]
  let player
  let idx = startAt
  let playAllOn = true
  let watchdog = null
  let done = false
  let stopped = false
  let paused = startPaused
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  let overlay = null
  const currentVolume = () => {
    try { if (typeof player.getVolume === 'function') return player.getVolume() || 0 } catch { }
    return 100
  }
  const isMuted = () => {
    try { if (typeof player.isMuted === 'function') return player.isMuted() } catch { }
    return false
  }
  const rampVolume = (to, ms) => new Promise((res) => {
    if (typeof player.setVolume !== 'function' || ms <= 0) {
      try { player.setVolume && player.setVolume(to) } catch { }
      res(); return
    }
    const from = currentVolume()
    const steps = 4
    let i = 0
    const t = setInterval(() => {
      i++
      try { player.setVolume(Math.round(from + (to - from) * (i / steps))) } catch { }
      if (i >= steps) { clearInterval(t); res() }
    }, ms / steps)
  })

  const arm = (c) => {
    if (watchdog) clearInterval(watchdog)
    const end = Number(c.end)
    let entered = false
    const armedAt = Date.now()
    watchdog = setInterval(() => {
      try {
        if (!player || typeof player.getCurrentTime !== 'function') return
        const t = player.getCurrentTime()
        if (!isFinite(t)) return
        if (t < end - 0.02) entered = true
        if ((entered || Date.now() - armedAt > 1200) && t >= end - 0.02) {
          clearInterval(watchdog); watchdog = null
          advance()
        }
      } catch { }
    }, 50)
  }
  const finish = (pause) => {
    if (done) return
    done = true
    if (watchdog) { clearInterval(watchdog); watchdog = null }
    onDone && onDone()
    if (pause) { try { player.pauseVideo() } catch { } }
  }
  const advance = async () => {
    if (stopped) return
    if (watchdog) { clearInterval(watchdog); watchdog = null }
    idx += 1
    if (idx >= clips.length) {
      finish(true)
      return
    }
    const c = clips[idx]
    const vol = isMuted() ? 0 : currentVolume()
    overlay.style.opacity = '1'
    await rampVolume(0, 200)
    await sleep(120)
    if (stopped) return
    onClip && onClip(idx, c)
    loadInto(player, c.videoId, c.start)
    try { player.playVideo() } catch { }
    overlay.style.opacity = '0'
    await rampVolume(vol, 200)
    if (stopped) return
    arm(c)
  }

  player = await createPlayer(container, first.videoId, {
    onReady: (p, title) => {
      loadInto(p, first.videoId, first.start)
      onClip && onClip(idx, first)
      if (!paused) { try { p.playVideo() } catch { } }
      arm(first)
    },
    onStateChange: (e) => {
      const YT = window.YT
      if (YT && e.data === YT.PlayerState.ENDED && playAllOn) advance()
    },
  })
  if (stopped) { try { player.destroy() } catch { } ; throw new Error('stopped') }

  container.style.position = 'relative'
  overlay = document.createElement('div')
  overlay.className = 'ks-transition'
  container.appendChild(overlay)

  return {
    stop: () => {
      stopped = true
      done = true
      if (watchdog) { clearInterval(watchdog); watchdog = null }
      try { player.destroy() } catch { }
    },
    detach: () => {
      stopped = true
      done = true
      if (watchdog) { clearInterval(watchdog); watchdog = null }
      if (overlay && overlay.parentNode) { overlay.parentNode.removeChild(overlay); overlay = null }
    },
    player: () => player,
    setPlayAll: (on) => { playAllOn = !!on },
    play: () => {
      paused = false
      const c = clips[idx]
      if (!c) return
      if (idx === startAt && !watchdog && player.getCurrentTime() < c.start + 0.5) {
        loadInto(player, c.videoId, c.start)
        arm(c)
      }
      try { player.playVideo() } catch { }
    },
    pause: () => { try { player.pauseVideo() } catch { } },
    seek: (t) => { try { if (typeof player.seekTo === 'function') player.seekTo(t, true) } catch { } },
    getCurrentTime: () => { try { return typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : null } catch { return null } },
    getPlayerState: () => { try { return typeof player.getPlayerState === 'function' ? player.getPlayerState() : -1 } catch { return -1 } },
  }
}
