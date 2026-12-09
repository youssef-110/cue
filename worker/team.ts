// The team's data: one Durable Object with SQLite, live to every open Cue tab over a hibernating WebSocket.
// Every write goes through rules.ts; every change goes out only to the people allowed to read it.
import { DurableObject } from 'cloudflare:workers'
import { KINDS, canRead, canSee, decide, isAdmin, isKind, same, type Doc, type Me, type Role } from './rules'
import { verifyFirebase } from './jwt'
import { callTool, type Ctx, type ToolResult } from './tools'

export interface Env {
  TEAM: DurableObjectNamespace<Team>
  ASSETS: Fetcher
  FIREBASE_PROJECT: string
  FIREBASE_API_KEY: string
  APP_URL: string
  VERCEL_ISS: string
  VERCEL_AUD: string
  VERCEL_SUB: string
  OWNER_EMAIL: string // secret: the one login that may claim a fresh workspace
  EMULATOR?: string // local `wrangler dev` only
}

type Member = { uid: string; username?: string; name?: string; role: Role; mustChangePassword?: boolean; notifyEmail?: string; loginEmail?: string; [k: string]: unknown }
type Att = { uid?: string; email?: string; act?: number }
type Entry = { d: Doc; j: string }
export type Result = { ok: true; [k: string]: unknown } | { ok: false; code: number; error: string }

const ROLES: Role[] = ['admin', 'member', 'viewer']
const DAY = () => new Date().toISOString().slice(0, 10)
const sha256 = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('')
const fail = (code: number, error: string): Result => ({ ok: false, code, error })
const toMe = (m: Member): Me => ({ uid: m.uid, role: m.role })

export class Team extends DurableObject<Env> {
  sql: SqlStorage
  // every document except the activity log (which only grows) stays in memory while the object is awake
  cache: Map<string, Map<string, Entry>> | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS docs (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, at INTEGER, PRIMARY KEY (kind, id));
      CREATE INDEX IF NOT EXISTS docs_at ON docs (kind, at);
      CREATE TABLE IF NOT EXISTS priv (key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, exp INTEGER, meta TEXT);`)
    // keep-alives answered without waking the object
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  // ---------- storage ----------
  get c() {
    if (!this.cache) {
      const c = new Map<string, Map<string, Entry>>()
      for (const r of this.sql.exec<{ kind: string; id: string; data: string }>(`SELECT kind, id, data FROM docs WHERE kind != 'activity'`)) {
        if (!c.has(r.kind)) c.set(r.kind, new Map())
        c.get(r.kind)!.set(r.id, { d: JSON.parse(r.data), j: r.data })
      }
      this.cache = c
    }
    return this.cache
  }
  get(kind: string, id: string): Doc | undefined {
    if (kind !== 'activity') return this.c.get(kind)?.get(id)?.d
    const r = this.sql.exec<{ data: string }>(`SELECT data FROM docs WHERE kind = 'activity' AND id = ?`, id).toArray()[0]
    return r ? JSON.parse(r.data) : undefined
  }
  all(kind: string) {
    return [...(this.c.get(kind)?.values() ?? [])]
  }
  store(kind: string, id: string, doc: Doc | null) {
    const c = this.c
    if (!doc) {
      this.sql.exec(`DELETE FROM docs WHERE kind = ? AND id = ?`, kind, id)
      c.get(kind)?.delete(id)
      return
    }
    const j = JSON.stringify(doc)
    this.sql.exec(`INSERT OR REPLACE INTO docs (kind, id, data, at) VALUES (?, ?, ?, ?)`, kind, id, j, typeof doc.at === 'number' ? doc.at : null)
    if (kind === 'activity') return
    if (!c.has(kind)) c.set(kind, new Map())
    c.get(kind)!.set(id, { d: doc, j })
  }
  member(uid?: string) {
    return uid ? (this.get('members', uid) as unknown as Member | undefined) : undefined
  }
  /** What one person may see of another's membership: private addresses only for themselves and admins. */
  view(me: Me, m: Member) {
    if (isAdmin(me) || me.uid === m.uid) return m
    const { notifyEmail: _n, loginEmail: _l, ...rest } = m
    return rest
  }
  priv<T>(key: string): T | undefined {
    const r = this.sql.exec<{ data: string }>(`SELECT data FROM priv WHERE key = ?`, key).toArray()[0]
    return r ? (JSON.parse(r.data) as T) : undefined
  }
  setPriv(key: string, v: unknown) {
    if (v === undefined) this.sql.exec(`DELETE FROM priv WHERE key = ?`, key)
    else this.sql.exec(`INSERT OR REPLACE INTO priv (key, data) VALUES (?, ?)`, key, JSON.stringify(v))
  }
  /** Count one use against a daily allowance; false once it is used up. */
  allow(key: string, perDay: number) {
    const q = this.priv<{ day: string; count: number }>('quota:' + key)
    const count = q?.day === DAY() ? q.count : 0
    if (count >= perDay) return false
    this.setPriv('quota:' + key, { day: DAY(), count: count + 1 })
    return true
  }

  // ---------- sockets ----------
  sockets() {
    return this.ctx.getWebSockets().map((ws) => ({ ws, att: ws.deserializeAttachment() as Att }))
  }
  async fetch() {
    const [client, server] = Object.values(new WebSocketPair())
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({} satisfies Att)
    return new Response(null, { status: 101, webSocket: client })
  }
  send(ws: WebSocket, m: unknown) {
    try {
      ws.send(typeof m === 'string' ? m : JSON.stringify(m))
    } catch {
      // closing socket
    }
  }
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    let m: Record<string, unknown>
    try {
      m = JSON.parse(String(raw))
    } catch {
      return ws.close(1003, 'bad message')
    }
    const att = ws.deserializeAttachment() as Att
    if (m.t === 'auth') return this.auth(ws, m)
    if (!att.uid) return // not signed in yet: the client sends again once it has its snapshot
    if (m.t === 'claim') return this.claim(ws, att, m)
    const meDoc = this.member(att.uid)
    if (!meDoc) return ws.close(4003, 'not on the team')
    const me = toMe(meDoc)
    switch (m.t) {
      case 'put':
      case 'del':
        return this.write(ws, me, m)
      case 'more': // the longer activity log, for a board's log or an item's Activity tab
        ws.serializeAttachment({ ...att, act: 400 })
        return this.send(ws, `{"t":"act","docs":[${this.activity(me, 400).join(',')}]}`)
      case 'clearFlag': // a person may only clear their own "must change password" flag
        this.putMember(att.uid, { ...meDoc, mustChangePassword: false })
        return this.send(ws, { t: 'ok', rid: m.rid })
      case 'role':
      case 'access':
      case 'emailConfirm':
      case 'emailRemove': {
        const r = await this.team(me, m)
        return this.send(ws, r.ok ? { ...r, t: 'ok', rid: m.rid } : { t: 'nak', rid: m.rid, error: r.error })
      }
    }
  }
  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye')
    } catch {
      // already closed
    }
  }

  async auth(ws: WebSocket, m: Record<string, unknown>) {
    let who
    try {
      who = await verifyFirebase(String(m.token ?? ''), this.env)
    } catch {
      return ws.close(4001, 'session expired')
    }
    const act = m.act === 400 ? 400 : 40
    ws.serializeAttachment({ uid: who.uid, email: who.email, act } satisfies Att)
    // remember a real login email (server-verified from the token) so "Forgot password" works by username
    const meDoc = this.member(who.uid)
    if (meDoc && who.email && !who.email.endsWith('@cue.invalid') && meDoc.loginEmail !== who.email) this.putMember(who.uid, { ...meDoc, loginEmail: who.email })
    this.snap(ws)
  }

  /** Everything this person may read, as one message (built from stored JSON, without re-serialising). */
  snap(ws: WebSocket) {
    const att = ws.deserializeAttachment() as Att
    const meDoc = this.member(att.uid)
    if (!meDoc) {
      const owner = !!att.email && att.email === this.env.OWNER_EMAIL?.toLowerCase()
      return this.send(ws, { t: 'snap', me: null, setup: !!this.get('meta', 'setup'), owner })
    }
    const me = toMe(meDoc)
    const parts = KINDS.map((kind) => {
      const list = kind === 'activity' ? this.activity(me, att.act ?? 40) : this.all(kind).filter((e) => canRead(me, kind, e.d)).map((e) => e.j)
      return `"${kind}":[${list.join(',')}]`
    })
    const members = this.all('members').map((e) => this.view(me, e.d as unknown as Member))
    this.send(ws, `{"t":"snap","me":${JSON.stringify(meDoc)},"setup":true,"members":${JSON.stringify(members)},"docs":{${parts.join(',')}}}`)
  }
  /** The newest `n` activity entries this person may see. */
  activity(me: Me, n: number) {
    const out: string[] = []
    for (const r of this.sql.exec<{ data: string }>(`SELECT data FROM docs WHERE kind = 'activity' ORDER BY at DESC`)) {
      if (out.length >= n) break
      if (isAdmin(me) || canSee(me, JSON.parse(r.data))) out.push(r.data)
    }
    return out
  }
  /** Tell every other open tab about a change it may see (or that it can no longer see). */
  broadcast(kind: string, id: string, prev: Doc | null, next: Doc | null, except?: WebSocket) {
    const doc = next ? JSON.stringify(next) : 'null'
    const head = `{"t":"chg","kind":"${kind}","id":${JSON.stringify(id)},"doc":`
    for (const { ws, att } of this.sockets()) {
      if (ws === except) continue
      const m = this.member(att.uid)
      if (!m) continue
      const me = toMe(m)
      if (next && canRead(me, kind, next)) this.send(ws, head + doc + '}')
      else if (prev && canRead(me, kind, prev)) this.send(ws, head + 'null}')
    }
  }
  /** Store a membership change and tell everyone; a removed person's tabs are closed. */
  putMember(uid: string, next: Member | null) {
    const prev = this.member(uid) ?? null
    this.store('members', uid, next as unknown as Doc | null)
    for (const { ws, att } of this.sockets()) {
      const m = this.member(att.uid)
      if (att.uid === uid && !next) {
        this.send(ws, { t: 'member', uid, member: null })
        ws.close(4003, 'removed from the team')
      } else if (m) this.send(ws, { t: 'member', uid, member: next ? this.view(toMe(m), next) : null })
    }
    // an admin sees every board, anyone else only theirs: a switch needs a fresh load
    if (prev && next && (prev.role === 'admin') !== (next.role === 'admin')) for (const { ws, att } of this.sockets()) if (att.uid === uid) this.snap(ws)
  }
  /** Apply a change from the server side and broadcast it. */
  put(kind: string, id: string, next: Doc | null) {
    if (kind === 'members') return this.putMember(id, next as unknown as Member | null)
    const prev = this.get(kind, id) ?? null
    this.store(kind, id, next)
    if (isKind(kind)) this.broadcast(kind, id, prev, next)
  }

  write(ws: WebSocket, me: Me, m: Record<string, unknown>) {
    const kind = m.kind
    const next = m.t === 'put' ? (m.doc as Doc | null) : null
    const id = m.t === 'put' ? next?.id : m.id
    const nak = (error: string, prev?: Doc | null) =>
      this.send(ws, { t: 'nak', rid: m.rid, kind, id, error, doc: prev && isKind(kind) && canRead(me, kind, prev) ? prev : null })
    if (!isKind(kind) || typeof id !== 'string' || !id || id.length > 300 || id.includes('/')) return nak('Cue sent something it should not have. Reload the page.')
    if (next && (typeof next !== 'object' || JSON.stringify(next).length > 1_000_000)) return nak('That is too large to save.')
    const prev = this.get(kind, id) ?? null
    // a write sent twice (reconnect after a lost acknowledgement) is already done
    if (same(prev, next) || (kind === 'activity' && prev && next)) return this.send(ws, { t: 'ack', rid: m.rid })
    const r = decide(me, kind, prev, next, (b) => this.get('board', b))
    if (!r.ok) return nak(r.error, prev)
    this.store(kind, id, r.doc)
    this.send(ws, { t: 'ack', rid: m.rid, doc: same(r.doc, next) ? undefined : r.doc })
    this.broadcast(kind, id, prev, r.doc, ws)
  }

  claim(ws: WebSocket, att: Att, m: Record<string, unknown>) {
    const owner = this.env.OWNER_EMAIL?.toLowerCase()
    if (this.get('meta', 'setup') || !owner || att.email !== owner) return this.send(ws, { t: 'nak', rid: m.rid, error: 'This workspace is already set up. Ask an admin to add you.' })
    const name = String(m.name ?? '').trim().slice(0, 80) || 'Owner'
    this.store('meta', 'setup', { id: 'setup', at: Date.now() })
    this.putMember(att.uid!, { uid: att.uid!, username: (att.email ?? '').split('@')[0], name, role: 'admin', addedBy: att.uid, addedAt: Date.now() })
    this.send(ws, { t: 'ok', rid: m.rid })
    this.snap(ws)
  }

  // ---------- team actions that need no Firebase admin rights ----------
  async team(me: Me, m: Record<string, unknown>): Promise<Result> {
    switch (m.t) {
      case 'role': {
        if (!isAdmin(me)) return fail(403, 'Only admins can manage the team.')
        const uid = String(m.uid ?? '')
        const role = m.role as Role
        if (uid === me.uid) return fail(400, 'You cannot change your own access here.')
        if (!ROLES.includes(role)) return fail(400, 'Invalid role.')
        const target = this.member(uid)
        if (!target) return fail(404, 'That person is not on the team.')
        this.putMember(uid, { ...target, role })
        return { ok: true }
      }
      case 'access':
        return this.access(me, String(m.boardId ?? ''), m.readers)
      case 'emailConfirm':
        return this.emailConfirm(me.uid, String(m.code ?? ''))
      case 'emailRemove': {
        const meDoc = this.member(me.uid)!
        const { notifyEmail: _, ...rest } = meDoc
        this.putMember(me.uid, rest as Member)
        const user = this.get('user', me.uid)
        if (user) {
          const { email: _e, ...u } = user
          this.put('user', me.uid, { ...u, id: me.uid, emailNotify: false })
        }
        return { ok: true }
      }
    }
    return fail(400, 'Unknown action.')
  }

  /** Change who sees a board: restamp the board and everything on it, then reload every open tab's view. */
  access(me: Me, boardId: string, list: unknown): Result {
    if (me.role === 'viewer') return fail(403, 'Viewers cannot change boards.')
    const board = this.get('board', boardId)
    if (!board || !canSee(me, board)) return fail(404, 'Board not found.')
    if (!isAdmin(me) && board.createdBy !== me.uid) return fail(403, 'Only the person who made this board, or an admin, can change who sees it.')
    if (!Array.isArray(list)) return fail(400, 'Invalid people.')
    const ids = list.filter((x): x is string => typeof x === 'string').slice(0, 100)
    const readers = ids.includes('*') ? ['*'] : [...new Set([me.uid, ...ids])].filter((u) => this.member(u))
    this.store('board', boardId, { ...board, readers })
    for (const kind of ['item', 'update', 'doc'])
      for (const { d } of this.all(kind)) if (d.boardId === boardId && !same(d.readers, readers)) this.store(kind, d.id, { ...d, readers })
    this.sql.exec(`UPDATE docs SET data = json_set(data, '$.readers', json(?)) WHERE kind = 'activity' AND json_extract(data, '$.boardId') = ?`, JSON.stringify(readers), boardId)
    for (const { ws, att } of this.sockets()) if (att.uid) this.snap(ws)
    return { ok: true, readers }
  }

  async emailConfirm(uid: string, raw: string): Promise<Result> {
    const key = 'code:' + uid
    const pending = this.priv<{ email: string; hash: string; sentAt: number; tries: number }>(key)
    if (!pending) return fail(400, 'Ask for a new code first.')
    if (Date.now() - pending.sentAt > 15 * 60_000) return (this.setPriv(key, undefined), fail(400, 'That code has expired. Ask for a new one.'))
    const tries = pending.tries + 1
    if (tries > 5) return (this.setPriv(key, undefined), fail(429, 'Too many wrong codes. Ask for a new one.'))
    // spend the attempt before comparing (the object runs one message at a time, so guesses cannot race)
    this.setPriv(key, { ...pending, tries })
    if ((await sha256(`${uid}:${raw.replace(/\D/g, '')}`)) !== pending.hash) return fail(400, 'That code is not right. Check the email and try again.')
    this.setPriv(key, undefined)
    const meDoc = this.member(uid)
    if (!meDoc) return fail(403, 'You are not on this team.')
    this.putMember(uid, { ...meDoc, notifyEmail: pending.email })
    this.put('user', uid, { ...(this.get('user', uid) ?? {}), id: uid, email: pending.email, emailNotify: true })
    return { ok: true, email: pending.email }
  }

  // ---------- key-value store for Claude connections (the OAuth library's KV, kept here) ----------
  kvGet(key: string): string | null {
    const r = this.sql.exec<{ value: string; exp: number | null }>(`SELECT value, exp FROM kv WHERE key = ?`, key).toArray()[0]
    return r && (r.exp === null || r.exp > Date.now()) ? r.value : null
  }
  kvPut(key: string, value: string, exp: number | null, meta: unknown) {
    this.sql.exec(`INSERT OR REPLACE INTO kv (key, value, exp, meta) VALUES (?, ?, ?, ?)`, key, value, exp, meta == null ? null : JSON.stringify(meta))
    if (Math.random() < 0.05) this.sql.exec(`DELETE FROM kv WHERE exp IS NOT NULL AND exp < ?`, Date.now()) // tidy up now and then
  }
  kvDelete(key: string) {
    this.sql.exec(`DELETE FROM kv WHERE key = ?`, key)
  }
  kvList(prefix: string, limit: number, cursor: string | null) {
    const rows = this.sql
      .exec<{ key: string; exp: number | null; meta: string | null }>(
        `SELECT key, exp, meta FROM kv WHERE key >= ? AND key < ? AND key > ? AND (exp IS NULL OR exp > ?) ORDER BY key LIMIT ?`,
        prefix,
        prefix + '￿',
        cursor ?? '',
        Date.now(),
        limit + 1,
      )
      .toArray()
    const keys = rows.slice(0, limit).map((r) => ({ name: r.key, ...(r.exp && { expiration: Math.floor(r.exp / 1000) }), ...(r.meta && { metadata: JSON.parse(r.meta) }) }))
    const more = rows.length > limit
    return { keys, list_complete: !more, ...(more && { cursor: keys.at(-1)!.name }) }
  }

  // ---------- Claude (MCP): one tool call, as this person, under the same rules as the app ----------
  mcp(uid: string, name: string, args: unknown): ToolResult {
    const meDoc = this.member(uid)
    if (!meDoc) return { ok: false, error: 'You are not on the Cue team any more, so Claude cannot reach Cue for you.' }
    const me = toMe(meDoc)
    const ctx: Ctx = {
      me,
      appUrl: this.env.APP_URL,
      all: (kind) => this.all(kind).map((e) => e.d),
      get: (kind, id) => this.get(kind, id),
      people: () => this.all('members').map((e) => e.d as unknown as Member).map((m) => ({ uid: m.uid, name: m.name, username: m.username, role: m.role })),
      write: (kind, id, doc) => {
        if (!isKind(kind)) return { ok: false, error: 'Not something Claude can change.' }
        const prev = this.get(kind, id) ?? null
        const r = decide(me, kind, prev, doc, (b) => this.get('board', b))
        if (!r.ok) return r
        this.store(kind, id, r.doc)
        this.broadcast(kind, id, prev, r.doc)
        return r
      },
    }
    return callTool(ctx, name, args)
  }

  // ---------- the team server (Vercel) and the owner's migration scripts ----------
  async srv(b: Record<string, unknown>): Promise<Result> {
    switch (b.op) {
      case 'get':
        return { ok: true, docs: (b.refs as [string, string][]).map(([k, id]) => this.get(k, id) ?? null) }
      case 'write': {
        // { kind, id, set } replaces, { kind, id, merge } updates fields (null deletes a field), { kind, id, del: true } deletes
        for (const o of b.ops as { kind: string; id: string; set?: Doc; merge?: Record<string, unknown>; del?: boolean }[]) {
          const prev = this.get(o.kind, o.id)
          let next: Doc | null = null
          if (o.set) next = { ...o.set, id: o.set.id ?? o.id }
          else if (o.merge) {
            next = { ...(prev ?? { id: o.id }) } as Doc
            for (const [k, v] of Object.entries(o.merge)) if (v === null) delete next[k]
            else next[k] = v
            if (o.kind === 'members') next.uid = o.id
          }
          if (o.kind === 'members' && next) delete (next as Partial<Doc>).id
          this.put(o.kind, o.id, o.del ? null : next)
        }
        return { ok: true }
      }
      case 'kick': // signed out everywhere (password reset): close their tabs, they reconnect with a fresh token
        for (const { ws, att } of this.sockets()) if (att.uid === b.uid) ws.close(4001, 'signed out')
        return { ok: true }
      case 'byUsername': {
        const u = String(b.username ?? '').toLowerCase()
        const m = this.all('members').find((e) => e.d.username === u)?.d as Member | undefined
        return { ok: true, uid: m?.uid, loginEmail: m?.loginEmail }
      }
      case 'allow':
        return { ok: true, allowed: this.allow(String(b.key), Number(b.perDay)) }
      case 'emailStart': {
        const uid = String(b.uid)
        const email = String(b.email).toLowerCase()
        const prev = this.priv<{ sentAt: number }>('code:' + uid)
        if (prev && Date.now() - prev.sentAt < 45_000) return fail(429, 'A code was just sent. Wait a moment before asking for another.')
        // caps survive new requests: 5 codes a day per person, 3 a day to any one address
        if (!this.allow('u_' + uid, 5)) return fail(429, 'That is enough codes for today. Try again tomorrow.')
        if (!this.allow('a_' + (await sha256(email)), 3)) return fail(429, 'That address has had enough codes for today. Try again tomorrow.')
        const n = new Uint32Array(1)
        do crypto.getRandomValues(n)
        while (n[0] >= 4_294_000_000) // reject to avoid modulo bias
        const code = String(n[0] % 1_000_000).padStart(6, '0')
        this.setPriv('code:' + uid, { email, hash: await sha256(`${uid}:${code}`), sentAt: Date.now(), tries: 0 })
        return { ok: true, code }
      }
      case 'import': {
        // migration: replace everything with a full copy, then reload every open tab.
        // Big copies come in parts (each request stays inside the free plan's CPU limit): keep: true adds to what is there.
        const docs = b.docs as Record<string, Record<string, Doc>>
        this.ctx.storage.transactionSync(() => {
          if (!b.keep) this.sql.exec(`DELETE FROM docs`)
          this.cache = null
          for (const [kind, byId] of Object.entries(docs)) for (const [id, d] of Object.entries(byId)) this.store(kind, id, d)
        })
        this.cache = null
        for (const { ws, att } of this.sockets()) if (att.uid) this.snap(ws)
        return { ok: true, count: this.sql.exec(`SELECT COUNT(*) AS n FROM docs`).one().n }
      }
      case 'dump': {
        const out: Record<string, Record<string, unknown>> = {}
        const kind = b.kind == null ? null : String(b.kind) // one kind per request keeps big teams inside the CPU limit
        for (const r of this.sql.exec<{ kind: string; id: string; data: string }>(`SELECT kind, id, data FROM docs WHERE ? IS NULL OR kind = ?`, kind, kind)) (out[r.kind] ??= {})[r.id] = JSON.parse(r.data)
        return { ok: true, docs: out }
      }
    }
    return fail(400, 'Unknown operation.')
  }
}
