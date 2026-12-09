// Live team data from Cue's Cloudflare backend (worker/team.ts): one WebSocket per tab.
// The server sends everything you may read on connect, then each change as it happens.
// Your own writes apply locally at once; the server acknowledges or refuses each one, and a
// refusal puts the server's version back. Writes made offline are sent when the socket is back.
import { KINDS, type Docs, type Kind } from './types'
import { emptySnapshot, type Adapter, type RemoteChange, type Snapshot } from './sync'
import type { Member } from './team'

export type Hello = { me: Member | null; setup: boolean; owner: boolean; snap: Snapshot }
type Pending = { key: string; kind: Kind; id: string; msg: string }
type Reply = { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
type Msg = { t: string; [k: string]: unknown }

const URL_ =
  (import.meta.env.VITE_SYNC_URL as string | undefined) ?? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/sync`

export class Cloud {
  hello: Promise<Hello>
  me: Member | null = null
  members = new Map<string, Member>()
  private token: (fresh: boolean) => Promise<string>
  private report: (msg: string) => void
  private ws: WebSocket | null = null
  private live = false // got this connection's snapshot
  private loaded = false
  private paused = false
  private closed = false
  private tries = 0
  private stale = false // the server refused our token: ask Firebase for a fresh one
  private seq = 0
  private pending = new Map<number, Pending>() // unacknowledged writes, oldest first
  private dirty = new Map<string, number>() // doc key -> newest write of ours; server news for it waits
  private replies = new Map<number, Reply>()
  private server: Record<string, Map<string, string>> = {} // the server's last known JSON per doc
  private act = 40
  private sink: ((c: RemoteChange) => void) | null = null
  private queue: RemoteChange[] = []
  private memberSubs = new Set<() => void>()
  private meSubs = new Set<(m: Member | null) => void>()
  private first!: (h: Hello) => void

  constructor(token: (fresh: boolean) => Promise<string>, report: (msg: string) => void) {
    this.token = token
    this.report = report
    this.hello = new Promise((resolve) => (this.first = resolve))
    this.connect()
  }

  private connect() {
    if (this.closed || this.paused || this.ws) return
    const ws = new WebSocket(URL_)
    this.ws = ws
    let ping: ReturnType<typeof setInterval> | undefined
    ws.onopen = async () => {
      try {
        const token = await this.token(this.stale)
        ws.send(JSON.stringify({ t: 'auth', token, act: this.act }))
      } catch {
        ws.close() // Firebase could not refresh the session; onAuthStateChanged signs out
      }
      ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), 30_000)
    }
    ws.onmessage = (e) => {
      if (e.data !== 'pong') this.handle(JSON.parse(e.data as string) as Msg)
    }
    ws.onclose = (e) => {
      clearInterval(ping)
      if (this.ws === ws) this.ws = null
      this.live = false
      for (const r of this.replies.values()) r.reject(new Error('The connection dropped. Try again.'))
      this.replies.clear()
      if (e.code === 4003) return this.gone() // removed from the team
      this.stale = e.code === 4001
      if (this.closed || this.paused) return
      const wait = Math.min(30_000, 1000 * 2 ** this.tries++) * (0.5 + Math.random() / 2)
      setTimeout(() => this.connect(), wait)
    }
  }

  private gone() {
    this.me = null
    this.meSubs.forEach((cb) => cb(null))
  }

  private emit(kind: Kind, id: string, doc: Docs[Kind] | null) {
    const c = { kind, id, doc }
    if (this.sink) this.sink(c)
    else this.queue.push(c)
  }

  /** A server value arrived: remember it, and show it unless a write of ours is still on its way. */
  private remote(kind: Kind, id: string, doc: Docs[Kind] | null) {
    const known = (this.server[kind] ??= new Map())
    if (doc) known.set(id, JSON.stringify(doc))
    else known.delete(id)
    if (!this.dirty.has(kind + '/' + id)) this.emit(kind, id, doc)
  }

  private handle(m: Msg) {
    switch (m.t) {
      case 'snap':
        return this.onSnap(m)
      case 'chg':
        return this.remote(m.kind as Kind, m.id as string, m.doc as Docs[Kind] | null)
      case 'act':
        for (const d of m.docs as Docs['activity'][]) this.remote('activity', d.id, d)
        return
      case 'member': {
        const m2 = m.member as Member | null
        if (m2) this.members.set(m.uid as string, m2)
        else this.members.delete(m.uid as string)
        this.memberSubs.forEach((cb) => cb())
        if (m.uid === this.me?.uid) {
          this.me = m2
          this.meSubs.forEach((cb) => cb(m2))
        }
        return
      }
      case 'ack':
      case 'nak': {
        const reply = this.replies.get(m.rid as number)
        if (reply) {
          this.replies.delete(m.rid as number)
          return m.t === 'nak' ? reply.reject(new Error(m.error as string)) : reply.resolve(m)
        }
        const p = this.pending.get(m.rid as number)
        if (!p) return
        this.pending.delete(m.rid as number)
        const mine = this.dirty.get(p.key) === m.rid
        if (mine) this.dirty.delete(p.key)
        if (m.t === 'nak') {
          this.report(m.error as string)
          // the server kept its version: show it again
          if (mine) this.remote(p.kind, p.id, (m.doc as Docs[Kind] | null) ?? null)
        } else if (m.doc && mine) this.remote(p.kind, p.id, m.doc as Docs[Kind]) // stored with corrected fields
        else if (mine) {
          const known = (this.server[p.kind] ??= new Map())
          const sent = JSON.parse(p.msg) as { t: string; doc?: Docs[Kind] }
          if (sent.t === 'put') known.set(p.id, JSON.stringify(sent.doc))
          else known.delete(p.id)
        }
        return
      }
      case 'ok': {
        const reply = this.replies.get(m.rid as number)
        this.replies.delete(m.rid as number)
        return reply?.resolve(m)
      }
    }
  }

  private onSnap(m: Msg) {
    this.tries = 0
    this.stale = false
    this.me = (m.me as Member | null) ?? null
    this.members = new Map(((m.members as Member[] | undefined) ?? []).map((x) => [x.uid, x]))
    if (!this.me) {
      if (!this.loaded) this.first({ me: null, setup: !!m.setup, owner: !!m.owner, snap: emptySnapshot() })
      else this.gone()
      return
    }
    this.live = true
    const docs = (m.docs ?? {}) as Record<Kind, Docs[Kind][]>
    const fresh: Record<string, Map<string, string>> = {}
    for (const kind of KINDS) fresh[kind] = new Map((docs[kind] ?? []).map((d) => [d.id, JSON.stringify(d)]))
    if (!this.loaded) {
      this.loaded = true
      this.server = fresh
      const snap = emptySnapshot()
      for (const kind of KINDS) for (const d of docs[kind] ?? []) (snap[kind] as Record<string, unknown>)[d.id] = d
      this.first({ me: this.me, setup: true, owner: false, snap })
    } else {
      // back after a gap (or access changed): apply the difference to what we showed
      for (const kind of KINDS) {
        const before = this.server[kind] ?? new Map()
        for (const [id, j] of fresh[kind]) if (before.get(id) !== j) this.remote(kind, id, JSON.parse(j))
        // the snapshot holds only the newest activity, so older entries are not gone
        if (kind !== 'activity') for (const id of before.keys()) if (!fresh[kind].has(id)) this.remote(kind, id, null)
      }
      this.meSubs.forEach((cb) => cb(this.me))
    }
    this.memberSubs.forEach((cb) => cb())
    // writes made while away go now, in order
    for (const p of this.pending.values()) this.ws?.send(p.msg)
  }

  private write(m: Record<string, unknown>, kind: Kind, id: string) {
    const rid = ++this.seq
    const key = kind + '/' + id
    const msg = JSON.stringify({ ...m, rid })
    this.pending.set(rid, { key, kind, id, msg })
    this.dirty.set(key, rid)
    if (this.live) this.ws?.send(msg)
  }

  /** One request with a reply (team actions); needs a live connection. */
  call<T = Record<string, unknown>>(t: string, body: Record<string, unknown> = {}): Promise<T> {
    if (!this.live && t !== 'claim') return Promise.reject(new Error('Not connected to Cue right now. Check your connection and try again.'))
    const rid = ++this.seq
    return new Promise<T>((resolve, reject) => {
      this.replies.set(rid, { resolve: resolve as Reply['resolve'], reject })
      this.ws?.send(JSON.stringify({ ...body, t, rid }))
    })
  }

  adapter(): Adapter {
    return {
      mode: 'cloud',
      load: async () => (await this.hello).snap,
      put: (kind, doc) => this.write({ t: 'put', kind, doc }, kind, doc.id),
      remove: (kind, id) => this.write({ t: 'del', kind, id }, kind, id),
      subscribe: (cb) => {
        this.sink = cb
        this.queue.splice(0).forEach(cb)
        return () => (this.sink = null)
      },
      moreActivity: () => {
        this.act = 400
        if (this.live) this.ws?.send(JSON.stringify({ t: 'more' }))
      },
    }
  }

  onMembers(cb: () => void) {
    this.memberSubs.add(cb)
    return () => void this.memberSubs.delete(cb)
  }
  onMe(cb: (m: Member | null) => void) {
    this.meSubs.add(cb)
    return () => void this.meSubs.delete(cb)
  }
  /** Nobody looking: drop the connection (it costs nothing while closed). */
  pause() {
    this.paused = true
    this.ws?.close(1000, 'away')
  }
  resume() {
    this.paused = false
    this.tries = 0
    this.connect()
  }
  close() {
    this.closed = true
    this.ws?.close(1000, 'bye')
  }
}

let current: Cloud | null = null
export const openCloud = (token: (fresh: boolean) => Promise<string>, report: (msg: string) => void) => {
  current?.close()
  return (current = new Cloud(token, report))
}
export const cloud = () => current
