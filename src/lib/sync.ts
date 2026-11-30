import { initializeApp } from 'firebase/app'
import { connectAuthEmulator, getAuth } from 'firebase/auth'
import {
  collection,
  connectFirestoreEmulator,
  deleteDoc,
  doc as fsDoc,
  initializeFirestore,
  limit,
  onSnapshot,
  orderBy,
  persistentLocalCache,
  persistentMultipleTabManager,
  query,
  setDoc,
  where,
  type Firestore,
  type Query,
} from 'firebase/firestore'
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
export const db = app
  ? initializeFirestore(app, { ignoreUndefinedProperties: true, localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) })
  : null
// local development against `npm run emulators` (no real project needed)
if (env.VITE_FIREBASE_EMULATOR && auth && db) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })
  connectFirestoreEmulator(db, '127.0.0.1', 8085)
}

/**
 * Shared team storage: one Firestore collection per kind, live listeners.
 * Activity is capped to the newest rows (more on demand) and notifications are scoped to you,
 * which keeps daily reads well inside the free quota.
 */
// Board-scoped kinds: non-admins only ask for what they may read (rules reject broader queries).
const SCOPED: Kind[] = ['board', 'item', 'update', 'activity', 'doc', 'kpi']

export function cloudAdapter(fs: Firestore, uid: string, admin = false): Adapter {
  const report = (e: unknown) => {
    console.error('Cue sync error', e)
    window.dispatchEvent(new CustomEvent('tideline:sync-error', { detail: (e as Error).message }))
  }
  const mine = (kind: Kind) => (admin || !SCOPED.includes(kind) ? [] : [where('readers', 'array-contains-any', ['*', uid])])
  // the start loads only enough activity for Home's feed; moreActivity() widens it when a log is opened
  const activity = (n: number) => query(collection(fs, 'activity'), ...mine('activity'), orderBy('at', 'desc'), limit(n))
  const queries = (): [Kind, Query][] =>
    KINDS.map((kind) => {
      const c = collection(fs, kind)
      if (kind === 'activity') return [kind, activity(40)]
      if (kind === 'notification') return [kind, query(c, where('userId', '==', uid))]
      return [kind, query(c, ...mine(kind))]
    })
  // One listener per kind serves the first load and every later change. A getDocs load plus
  // listeners read each document twice; listeners alone also resume from the local cache,
  // and a resumed listener is billed only for documents that changed.
  let offs: (() => void)[] = []
  let sink: ((c: RemoteChange) => void) | null = null
  const queue: RemoteChange[] = []
  return {
    mode: 'cloud',
    load() {
      const snap = emptySnapshot()
      const synced = new Set<Kind>()
      const seen = new Set<Kind>()
      let loaded = false
      let patient = true
      return new Promise<Snapshot>((resolve, reject) => {
        // server-confirmed data, like getDocs; offline, settle for the cache after a while, as getDocs does
        const done = () => {
          if (loaded || !KINDS.every((k) => synced.has(k) || (!patient && seen.has(k)))) return
          loaded = true
          resolve(snap)
        }
        setTimeout(() => ((patient = false), done()), 12_000)
        offs = queries().map(([kind, q]) =>
          onSnapshot(
            q,
            { includeMetadataChanges: true }, // needed to hear when cached results are confirmed by the server
            (res) => {
              for (const ch of res.docChanges()) {
                const c: RemoteChange = { kind, id: ch.doc.id, doc: ch.type === 'removed' ? null : (ch.doc.data() as Docs[Kind]) }
                if (!loaded) {
                  if (c.doc) (snap[kind] as Record<string, unknown>)[c.id] = c.doc
                  else delete snap[kind][c.id]
                } else if (sink) sink(c)
                else queue.push(c)
              }
              seen.add(kind)
              if (!res.metadata.fromCache) synced.add(kind)
              done()
            },
            (e) => {
              if (loaded) return report(e)
              offs.forEach((off) => off())
              reject(e)
            },
          ),
        )
      })
    },
    put(kind, doc) {
      setDoc(fsDoc(fs, kind, doc.id), doc).catch(report)
    },
    remove(kind, id) {
      deleteDoc(fsDoc(fs, kind, id)).catch(report)
    },
    subscribe(cb) {
      sink = cb
      queue.splice(0).forEach(cb)
      return () => offs.forEach((off) => off())
    },
    moreActivity() {
      // swap the short activity listener for a long one; its first snapshot adds the older entries
      const i = KINDS.indexOf('activity')
      offs[i]?.()
      offs[i] = onSnapshot(
        activity(400),
        (res) =>
          res.docChanges().forEach((ch) => {
            const c: RemoteChange = { kind: 'activity', id: ch.doc.id, doc: ch.type === 'removed' ? null : (ch.doc.data() as Docs[Kind]) }
            if (sink) sink(c)
            else queue.push(c)
          }),
        report,
      )
    },
  }
}
