/**
 * Stop syncing while nobody is looking at Cue, and catch up when they come back.
 *
 * An open but unattended Cue tab re-read every team document again and again for hours, while
 * nothing changed, and used up the free plan's 50k reads a day. A paused tab keeps showing its
 * local copy; coming back resumes the live listeners, which costs a full read only if the tab
 * was away for more than 30 minutes.
 */
export type Net = { pause(): unknown; resume(): unknown }

type Win = Pick<Window, 'addEventListener' | 'removeEventListener'> & {
  document: Pick<Document, 'visibilityState' | 'fullscreenElement' | 'addEventListener' | 'removeEventListener'>
}

const INPUT = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus'] as const

export function pauseWhenAway(net: Net, win: Win = window, hiddenMs = 3 * 60_000, idleMs = 30 * 60_000) {
  const doc = win.document
  let paused = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const pause = () => {
    if (paused) return
    paused = true
    net.pause()
  }
  const check = () => {
    clearTimeout(timer)
    const hidden = doc.visibilityState === 'hidden'
    if (paused && !hidden) {
      paused = false
      net.resume()
    }
    // a full-screen KPI TV board is watched without anyone touching it
    if (!hidden && doc.fullscreenElement) return
    timer = setTimeout(pause, hidden ? hiddenMs : idleMs)
  }
  doc.addEventListener('visibilitychange', check)
  doc.addEventListener('fullscreenchange', check)
  for (const e of INPUT) win.addEventListener(e, check, { passive: true })
  check()
  return () => {
    clearTimeout(timer)
    doc.removeEventListener('visibilitychange', check)
    doc.removeEventListener('fullscreenchange', check)
    for (const e of INPUT) win.removeEventListener(e, check)
  }
}
