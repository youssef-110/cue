// One-time move from Cue's old address (GitHub Pages) to Cloudflare: the old site's redirect page
// sends this browser's Cue settings and Firebase sign-in along in the link's #carry= part, so nobody
// has to sign in again. Only accepted when it really comes from the old site and nobody is signed in here yet.
const OLD_SITE = 'https://youssef-110.github.io'
const DB = 'firebaseLocalStorageDb'
const STORE = 'firebaseLocalStorage'

type Carry = { h?: string; ls?: Record<string, string>; auth?: { fbase_key: string; value: unknown }[] }

// exact origin, not a prefix: https://youssef-110.github.io.evil.example must not pass
const fromOldSite = () => {
  try {
    return new URL(document.referrer).origin === OLD_SITE
  } catch {
    return false
  }
}
// only Cue's own settings (tours, theme, favourites, calendar view); never the local-mode data
const isSetting = (k: string) => /^(tideline|cue):/.test(k) && k !== 'tideline:v1'

const fromB64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)))

/** Firebase keeps its session in this IndexedDB store; write the carried session there before Firebase starts. */
function writeSession(records: NonNullable<Carry['auth']>) {
  return new Promise<void>((done) => {
    const open = indexedDB.open(DB, 1)
    open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: 'fbase_key' })
    open.onerror = () => done()
    open.onsuccess = () => {
      const tx = open.result.transaction(STORE, 'readwrite')
      const store = tx.objectStore(STORE)
      const have = store.getAllKeys()
      have.onsuccess = () => {
        // someone is already signed in at the new address: keep that session
        if (!have.result.some((k) => String(k).startsWith('firebase:authUser:')))
          for (const r of records) if (typeof r.fbase_key === 'string' && r.fbase_key.startsWith('firebase:authUser:')) store.put(r)
      }
      tx.oncomplete = tx.onerror = tx.onabort = () => (open.result.close(), done())
    }
  })
}

export async function carryIn() {
  const m = location.hash.match(/^#carry=([A-Za-z0-9+/=]+)$/)
  if (!m) return
  const clean = (h = '') => history.replaceState(null, '', location.pathname + location.search + h)
  try {
    const c = JSON.parse(fromB64(m[1])) as Carry
    const hash = typeof c.h === 'string' && c.h.startsWith('#') ? c.h : ''
    if (!fromOldSite()) return clean(hash)
    for (const [k, v] of Object.entries(c.ls ?? {})) if (isSetting(k) && typeof v === 'string' && localStorage.getItem(k) === null) localStorage.setItem(k, v)
    if (Array.isArray(c.auth) && c.auth.length) await writeSession(c.auth)
    clean(hash)
  } catch {
    clean()
  }
}
