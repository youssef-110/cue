import { initializeApp } from 'firebase/app'
import { connectAuthEmulator, getAuth } from 'firebase/auth'
import { KINDS, type Docs, type Kind } from './types'

export type Snapshot = { [K in Kind]: Record<string, Docs[K]> }
export type RemoteChange = { kind: Kind; id: string; doc: Docs[Kind] | null }

export interface Adapter {
  mode: 'local' | 'cloud'
  load(): Promise<Snapshot>
  put<K extends Kind>(kind: K, doc: Docs[K]): void
  remove(kind: Kind, id: string): void
  /** Changes after load(); call once load() has resolved. */
  subscribe(cb: (c: RemoteChange) => void): () => void
  /** Cloud only: load the longer activity log (the start loads just the newest entries). */
  moreActivity?(): void
}

export const emptySnapshot = (): Snapshot =>
  Object.fromEntries(KINDS.map((k) => [k, {}])) as unknown as Snapshot

const LS_KEY = 'tideline:v1'

/** Browser-only storage. Tabs stay in sync through the `storage` event. */
export function localAdapter(): Adapter {
  let snap = emptySnapshot()
  let timer: number | undefined
  const flush = () => {
    clearTimeout(timer)
    timer = window.setTimeout(() => {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(snap))
      } catch (e) {
        console.error('Cue: could not save to local storage', e)
      }
    }, 150)
  }
  return {
    mode: 'local',
    async load() {
      try {
        const raw = localStorage.getItem(LS_KEY)
        if (raw) snap = { ...emptySnapshot(), ...JSON.parse(raw) }
      } catch {
        snap = emptySnapshot()
      }
      return structuredClone(snap)
    },
    put(kind, doc) {
      ;(snap[kind] as Record<string, unknown>)[doc.id] = doc
      flush()
    },
    remove(kind, id) {
      delete snap[kind][id]
      flush()
    },
    subscribe(cb) {
      const onStorage = (e: StorageEvent) => {
        if (e.key !== LS_KEY || !e.newValue) return
        const next: Snapshot = { ...emptySnapshot(), ...JSON.parse(e.newValue) }
        for (const kind of KINDS) {
          for (const id of Object.keys(snap[kind])) if (!next[kind][id]) cb({ kind, id, doc: null })
          for (const [id, doc] of Object.entries(next[kind]))
            if (JSON.stringify(doc) !== JSON.stringify(snap[kind][id])) cb({ kind, id, doc })
        }
        snap = next
      }
      window.addEventListener('storage', onStorage)
      return () => window.removeEventListener('storage', onStorage)
    },
  }
}

const env = import.meta.env
export const firebaseConfig = env.VITE_FIREBASE_API_KEY
  ? {
      apiKey: env.VITE_FIREBASE_API_KEY as string,
      authDomain: env.VITE_FIREBASE_AUTH_DOMAIN as string,
      projectId: env.VITE_FIREBASE_PROJECT_ID as string,
      appId: env.VITE_FIREBASE_APP_ID as string,
    }
  : null
export const app = firebaseConfig ? initializeApp(firebaseConfig) : null
export const auth = app ? getAuth(app) : null
// local development against `npm run emulators` (no real project needed)
if (env.VITE_FIREBASE_EMULATOR && auth) connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })
// Team data lives on Cue's Cloudflare backend (src/lib/cloud.ts); Firebase only signs people in.
