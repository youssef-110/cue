// Who may read and write what: the Firestore rules Cue ran on until December 2026, ported to plain
// functions so the Durable Object can apply them to every write. Pure, so tests/rules-cf.test.mjs runs them in Node.

export type Role = 'admin' | 'member' | 'viewer'
export type Me = { uid: string; role: Role }
// documents are free-form JSON the client defines (src/lib/types.ts); only the fields the rules read are named
export type Doc = { id: string; [field: string]: unknown }
export type Decision = { ok: true; doc: Doc | null } | { ok: false; error: string }

/** Kinds the app reads and writes. `members` and `meta` are server-side only. */
export const KINDS = ['workspace', 'board', 'item', 'update', 'activity', 'doc', 'dashboard', 'kpi', 'event', 'user', 'notification'] as const
export type Kind = (typeof KINDS)[number]
export const isKind = (k: unknown): k is Kind => (KINDS as readonly unknown[]).includes(k)

const TEAM_WIDE = new Set<string>(['workspace', 'user', 'dashboard', 'event'])
const SCOPED = new Set<string>(['board', 'item', 'update', 'activity', 'doc', 'kpi'])

export const isAdmin = (me: Me) => me.role === 'admin'
export const canEdit = (me: Me) => me.role === 'admin' || me.role === 'member'
export const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** Boards and everything on them carry `readers`: ['*'] for the whole team, else the people it is shared with. */
export function canSee(me: Me, d: Doc) {
  if (isAdmin(me)) return true
  const r = d.readers
  return Array.isArray(r) && (r.includes('*') || r.includes(me.uid))
}

export function canRead(me: Me, kind: string, d: Doc) {
  if (TEAM_WIDE.has(kind)) return true
  if (SCOPED.has(kind)) return canSee(me, d)
  if (kind === 'notification') return d.userId === me.uid
  return false
}

const keeps = (prev: Doc, next: Doc, field: string) => same(prev[field], next[field])
// ownership fields never change
const keepsOwnership = (prev: Doc, next: Doc) => ['authorId', 'actorId', 'userId', 'createdBy'].every((f) => keeps(prev, next, f))

const ok = (doc: Doc | null): Decision => ({ ok: true, doc })
const no = (error: string): Decision => ({ ok: false, error })
const VIEWER = 'Viewers can look but not change things. Ask an admin for edit rights.'

/** A comment's non-author may only add or remove their own like. */
function onlyMyLikeChanged(uid: string, prev: Doc, next: Doc) {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)])
  keys.delete('likes')
  keys.delete('readers') // the server keeps readers itself
  for (const k of keys) if (!same(prev[k], next[k])) return false
  const before = Array.isArray(prev.likes) ? (prev.likes as string[]) : []
  const after = Array.isArray(next.likes) ? (next.likes as string[]) : []
  if (!before.includes(uid)) return after.length === before.length + 1 && before.every((x) => after.includes(x)) && after.includes(uid)
  return same(after, before.filter((x) => x !== uid))
}

/** KPI boards are one document, so their maker (or an admin) changes `readers` on it directly. */
function readersOk(me: Me, d: Doc) {
  const r = d.readers
  return same(r, ['*']) || (Array.isArray(r) && r.length > 0 && r.length <= 100 && (isAdmin(me) || r.includes(me.uid)))
}

const WALL = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$/
const DATE = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/
const TZ = /^[A-Za-z][A-Za-z0-9_+/-]*$/
const EVENT_KEYS = new Set(['id', 'ownerId', 'title', 'start', 'end', 'allDay', 'tz', 'repeat', 'exceptions', 'seriesId', 'notes', 'location', 'createdAt', 'updatedAt'])
const str = (v: unknown, max: number) => typeof v === 'string' && v.length <= max
const optStr = (v: unknown, max: number) => v == null || str(v, max)

/** Everything a calendar event may carry: one malformed event must not break the calendar for everyone. */
export function eventOk(d: Doc) {
  if (!Object.keys(d).every((k) => EVENT_KEYS.has(k))) return false
  if (!str(d.title, 200) || !(d.title as string).length) return false
  const { start, end } = d
  if (typeof start !== 'string' || typeof end !== 'string' || !WALL.test(start) || !WALL.test(end) || end < start) return false
  if (Date.parse(end + ':00Z') - Date.parse(start + ':00Z') > 62 * 86_400_000) return false // at most 62 days long
  if (!str(d.tz, 64) || !TZ.test(d.tz as string)) return false
  const r = d.repeat as { days?: unknown; until?: unknown } | null | undefined
  if (r != null) {
    if (typeof r !== 'object' || Array.isArray(r) || !Object.keys(r).every((k) => k === 'days' || k === 'until')) return false
    const days = r.days
    if (!Array.isArray(days) || !days.length || days.length > 7 || !days.every((x) => [0, 1, 2, 3, 4, 5, 6].includes(x))) return false
    if (r.until != null && (typeof r.until !== 'string' || !DATE.test(r.until))) return false
  }
  if (d.exceptions != null && (!Array.isArray(d.exceptions) || d.exceptions.length > 500)) return false
  return optStr(d.seriesId, 64) && optStr(d.notes, 5000) && optStr(d.location, 500)
}

/**
 * Decide one write. `prev` is what the server holds (null: new), `next` what the client sends (null: delete).
 * Returns the document to store, which for board-scoped kinds carries the board's current readers.
 */
export function decide(me: Me, kind: Kind, prev: Doc | null, next: Doc | null, boardOf: (id: string) => Doc | undefined): Decision {
  if (!prev && !next) return ok(null) // deleting what is already gone
  if (prev && next && !keepsOwnership(prev, next)) return no('That change would rewrite who made this.')

  // stamp a board-scoped document with its board's readers (no board: public)
  const stamp = (d: Doc): Doc | null => {
    if (d.boardId == null) return { ...d, readers: ['*'] }
    const b = boardOf(String(d.boardId))
    return b ? { ...d, readers: b.readers } : null
  }
  const stamped = (d: Doc): Decision => {
    const s = stamp(d)
    if (!s) return no('That board no longer exists.')
    return canSee(me, s) ? ok(s) : no('You do not have access to that board.')
  }

  switch (kind) {
    case 'workspace':
    case 'dashboard':
      return canEdit(me) ? ok(next) : no(VIEWER)

    case 'board':
      if (!canEdit(me)) return no(VIEWER)
      if (!prev) return next!.createdBy === me.uid && same(next!.readers, ['*']) ? ok(next) : no('New boards start shared with the whole team.')
      if (!canSee(me, prev)) return no('You do not have access to that board.')
      // deleting for good is for the maker or an admin; everyone else uses the trash, which is an update
      if (!next) return isAdmin(me) || prev.createdBy === me.uid ? ok(null) : no('Only the person who made this board, or an admin, can delete it for good.')
      // who sees a board changes only through the access dialog (the server restamps everything on it)
      return ok({ ...next, readers: prev.readers })

    case 'item':
    case 'doc':
      if (!canEdit(me)) return no(VIEWER)
      if (prev && !canSee(me, prev)) return no('You do not have access to that board.')
      if (!next) return ok(null)
      if (kind === 'doc' && prev && !keeps(prev, next, 'boardId')) return no('Docs cannot move to another board.')
      return stamped(next)

    case 'update': // comments: written as yourself; others may only add or remove their own like
      if (!prev) return next!.authorId === me.uid ? stamped(next!) : no('Comments are written as yourself.')
      if (!next) return prev.authorId === me.uid ? ok(null) : no('Only the author can delete a comment.')
      if (!canSee(me, prev) || !keeps(prev, next, 'boardId')) return no('You do not have access to that board.')
      if (prev.authorId !== me.uid && !onlyMyLikeChanged(me.uid, prev, next)) return no('Only the author can edit a comment.')
      return ok({ ...next, readers: prev.readers })

    case 'activity': // append-only, written as yourself
      if (prev || !next) return no('The activity log cannot be changed.')
      return next.actorId === me.uid ? stamped(next) : no('Activity is written as yourself.')

    case 'notification': // sent as yourself; recipient or sender may only mark it read
      if (!prev) return next!.actorId === me.uid ? ok(next) : no('Notifications are sent as yourself.')
      if (!next) return no('Notifications cannot be deleted.')
      if (prev.userId !== me.uid && prev.actorId !== me.uid) return no('That notification is not yours.')
      for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) if (k !== 'read' && !same(prev[k], next[k])) return no('Only “read” can change on a notification.')
      return ok(next)

    case 'event': // everyone's schedule is team-wide; each person changes only their own events
      if (!canEdit(me)) return no(VIEWER)
      if (prev && prev.ownerId !== me.uid) return no('You can only change your own events.')
      if (!next) return ok(null)
      if (next.ownerId !== me.uid) return no('Events are made as yourself.')
      return eventOk(next) ? ok(next) : no('That event has a field Cue cannot read. Check its dates and time zone.')

    case 'user': // your own profile, or placeholder teammates (ids starting with u_)
      if (!next) return no('Profiles cannot be deleted.')
      return next.id === me.uid || (canEdit(me) && next.id.startsWith('u_')) ? ok(next) : no('You can only change your own profile.')

    case 'kpi': // private to their maker until shared; maker or admin changes readers
      if (!canEdit(me)) return no(VIEWER)
      if (!prev) return next!.createdBy === me.uid && readersOk(me, next!) ? ok(next) : no('That KPI board needs at least one person who can see it.')
      if (!canSee(me, prev)) return no('You do not have access to that board.')
      if (!next) return isAdmin(me) || prev.createdBy === me.uid ? ok(null) : no('Only the person who made this board, or an admin, can delete it.')
      if (!readersOk(me, next)) return no('You cannot share a board in a way that leaves you out of it.')
      if (!keeps(prev, next, 'readers') && !isAdmin(me) && prev.createdBy !== me.uid) return no('Only the person who made this board, or an admin, can change who sees it.')
      return ok(next)
  }
}
