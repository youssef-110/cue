/**
 * Reload a tab that still runs an old build, at a moment nobody is using it.
 *
 * Cue tabs stay open for days. A fix to how Cue syncs only helps once every open tab reloads,
 * and an old unattended tab kept using up the free plan's daily reads after the fix shipped.
 * Every half hour (and when the tab is hidden) this asks the site which build is live; if it
 * differs, the tab reloads, but only while hidden or untouched for 10 minutes, never under
 * someone's hands, and never on a full-screen TV board (a reload would drop full screen).
 */
type Win = Pick<Window, 'addEventListener' | 'removeEventListener'> & {
  document: Pick<Document, 'visibilityState' | 'fullscreenElement' | 'addEventListener' | 'removeEventListener'>
}

const INPUT = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

export function reloadWhenStale(
  build: string,
  live: () => Promise<string | null>,
  reload: () => void,
  win: Win = window,
  everyMs = 30 * 60_000,
  idleMs = 10 * 60_000,
) {
  const doc = win.document
  let lastInput = Date.now()
  const touched = () => (lastInput = Date.now())
  const check = async () => {
    if (doc.fullscreenElement) return
    const hidden = doc.visibilityState === 'hidden'
    if (!hidden && Date.now() - lastInput < idleMs) return
    const v = await live().catch(() => null)
    if (v && v !== build) reload()
  }
  const onVisibility = () => void (doc.visibilityState === 'hidden' && check())
  const timer = setInterval(() => void check(), everyMs)
  doc.addEventListener('visibilitychange', onVisibility)
  for (const e of INPUT) win.addEventListener(e, touched, { passive: true })
  return () => {
    clearInterval(timer)
    doc.removeEventListener('visibilitychange', onVisibility)
    for (const e of INPUT) win.removeEventListener(e, touched)
  }
}

/** The build the site serves now (written by vite.config.ts), or null if unknown. */
export const liveBuild = () =>
  fetch(`./version.json?t=${Date.now()}`, { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => (j && typeof j.build === 'string' ? j.build : null))
