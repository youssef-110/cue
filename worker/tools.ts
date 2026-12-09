// Cue's tools for Claude (MCP). Each call runs as the signed-in person: reads see only what they may see,
// and every write goes through the same rules as the app (rules.ts) and shows up live in open Cue tabs.
// Pure apart from the Ctx it is handed, so tests/tools-cf.test.mjs runs it in Node.
import { canSee, type Doc, type Me } from './rules.ts'

type Label = { id: string; name: string; done?: boolean }
type Column = { id: string; type: string; title: string; labels?: Label[]; unit?: string }
type Group = { id: string; title: string; archived?: boolean; deletedAt?: number }
type Board = Doc & { name: string; workspaceId?: string; columns: Column[]; groups: Group[]; archived?: boolean; deletedAt?: number; description?: string }
type Item = Doc & { boardId: string; groupId: string; name: string; values: Record<string, unknown>; order: number; parentId?: string; archived?: boolean; deletedAt?: number; createdAt?: number; createdBy?: string; updatedAt?: number; subscribers?: string[] }
type Person = { uid: string; name?: string; username?: string; role: string }

export interface Ctx {
  me: Me
  appUrl: string
  all(kind: string): Doc[]
  get(kind: string, id: string): Doc | undefined
  people(): Person[]
  /** Apply a write under the rules; returns the stored document or an error to show Claude. */
  write(kind: string, id: string, doc: Doc | null): { ok: true; doc: Doc | null } | { ok: false; error: string }
}

export type ToolResult = { ok: true; result: unknown } | { ok: false; error: string }
class ToolError extends Error {}
const fail = (msg: string): never => {
  throw new ToolError(msg)
}
export const newId = (p: string) => p + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
const norm = (s: unknown) => String(s ?? '').trim().toLowerCase()
const ISO = /^\d{4}-\d{2}-\d{2}$/
const live = (d: { archived?: boolean; deletedAt?: number }) => !d.archived && !d.deletedAt

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })
const FIELDS = {
  type: 'object',
  description:
    'Column title to value. Status/priority: a label name. People: a name, username or "me", or a list of them. Date: YYYY-MM-DD. Timeline: {"start":"YYYY-MM-DD","end":"YYYY-MM-DD"}. Tags: list of tag names. Checkbox: true/false. Number, rating (0-5), progress (0-100): a number. Text, link, email, phone: text. Use null to clear.',
  additionalProperties: true,
}
const RO = { readOnlyHint: true, openWorldHint: false }

export const TOOLS = [
  {
    name: 'list_boards',
    title: 'List boards',
    description: 'The Cue boards you can see, with their groups and columns (and each status column\'s labels). Call this first to learn the names other tools take.',
    inputSchema: obj({}),
    annotations: RO,
  },
  {
    name: 'list_items',
    title: 'List items on a board',
    description: 'Items on one board, with their column values. Done items are left out unless include_done is true.',
    inputSchema: obj(
      {
        board: { type: 'string', description: 'Board name or id' },
        group: { type: 'string', description: 'Only this group (name or id)' },
        status: { type: 'string', description: 'Only items with this status label name' },
        assignee: { type: 'string', description: 'Only items assigned to this person: name, username or "me"' },
        include_done: { type: 'boolean' },
        limit: { type: 'number', description: 'At most this many items (default 50, max 200)' },
      },
      ['board'],
    ),
    annotations: RO,
  },
  {
    name: 'my_work',
    title: 'My open work',
    description: 'Open items assigned to the signed-in person across all boards, soonest due date first.',
    inputSchema: obj({ limit: { type: 'number', description: 'Default 50' } }),
    annotations: RO,
  },
  {
    name: 'get_item',
    title: 'Get an item',
    description: 'One item with all its values, subitems and the latest comments.',
    inputSchema: obj({ item: { type: 'string', description: 'Item id' } }, ['item']),
    annotations: RO,
  },
  {
    name: 'search',
    title: 'Search Cue',
    description: 'Find items and docs whose name or text contains the words given.',
    inputSchema: obj({ query: { type: 'string' }, limit: { type: 'number', description: 'Default 25' } }, ['query']),
    annotations: RO,
  },
  {
    name: 'list_people',
    title: 'List teammates',
    description: 'Everyone on the Cue team, with their username and role.',
    inputSchema: obj({}),
    annotations: RO,
  },
  {
    name: 'create_item',
    title: 'Create an item',
    description: 'Add an item to a board. It appears live for the team and in the board log as made by you.',
    inputSchema: obj(
      {
        board: { type: 'string', description: 'Board name or id' },
        name: { type: 'string' },
        group: { type: 'string', description: 'Group name or id (default: the first group)' },
        fields: FIELDS,
        parent: { type: 'string', description: 'Make it a subitem of this item id' },
      },
      ['board', 'name'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'update_item',
    title: 'Update an item',
    description: 'Rename an item, set column values, move it to another group, or archive it.',
    inputSchema: obj(
      {
        item: { type: 'string', description: 'Item id' },
        name: { type: 'string' },
        fields: FIELDS,
        group: { type: 'string', description: 'Move to this group (name or id)' },
        archive: { type: 'boolean', description: 'true archives the item (restorable from Archive)' },
      },
      ['item'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'add_comment',
    title: 'Comment on an item',
    description: 'Post an update on an item. Its followers and assignees get a notification.',
    inputSchema: obj({ item: { type: 'string', description: 'Item id' }, text: { type: 'string' } }, ['item', 'text']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
]

export const INSTRUCTIONS =
  "Cue is the team's work manager: boards hold items in groups, and columns hold each item's status, owner, dates and more. " +
  'Start with list_boards to learn board, group, column and label names, then pass those names to the other tools. ' +
  'Item ids come from list_items, my_work and search. Changes you make show up live for the team, signed with the person who connected Claude.'

// ---------- reading ----------
function boards(c: Ctx) {
  return (c.all('board') as Board[]).filter((b) => live(b) && canSee(c.me, b))
}
function findBoard(c: Ctx, ref: unknown) {
  const all = boards(c)
  const hit = all.find((b) => b.id === ref) ?? all.filter((b) => norm(b.name) === norm(ref))
  if (!Array.isArray(hit)) return hit
  if (hit.length === 1) return hit[0]
  const near = all.filter((b) => norm(b.name).includes(norm(ref)))
  if (near.length === 1 && norm(ref)) return near[0]
  return fail(hit.length > 1 ? `Several boards are called "${ref}": use one of these ids: ${hit.map((b) => b.id).join(', ')}` : `No board "${ref}". Boards: ${all.map((b) => b.name).join(', ') || 'none you can see'}`)
}
function findGroup(b: Board, ref: unknown) {
  const groups = b.groups.filter(live)
  if (ref === undefined || ref === '') return groups[0] ?? fail(`"${b.name}" has no groups`)
  return groups.find((g) => g.id === ref || norm(g.title) === norm(ref)) ?? fail(`No group "${ref}" on "${b.name}". Groups: ${groups.map((g) => g.title).join(', ')}`)
}
function findItem(c: Ctx, id: unknown) {
  const i = c.get('item', String(id ?? '')) as Item | undefined
  const b = i && (c.get('board', i.boardId) as Board | undefined)
  if (!i || !b || !canSee(c.me, i) || i.deletedAt) return fail(`No item with id "${id}" that you can see`)
  return { i, b }
}
const personName = (c: Ctx, uid: string) => {
  const u = c.get('user', uid) as { name?: string } | undefined
  return u?.name ?? c.people().find((p) => p.uid === uid)?.name ?? 'Someone'
}
function findPerson(c: Ctx, ref: unknown) {
  const r = norm(ref)
  if (r === 'me') return c.me.uid
  const people = c.people()
  const hit =
    people.find((p) => p.uid === ref || norm(p.username) === r) ??
    people.filter((p) => norm(p.name) === r || norm(p.name).split(/\s+/)[0] === r)
  if (!Array.isArray(hit)) return hit.uid
  if (hit.length === 1) return hit[0].uid
  return fail(hit.length > 1 ? `"${ref}" matches several people; use a username: ${hit.map((p) => p.username).join(', ')}` : `Nobody called "${ref}" on the team`)
}

const isDone = (b: Board, i: Item) => b.columns.some((col) => col.type === 'status' && col.labels?.find((l) => l.id === i.values[col.id])?.done)
const assignees = (b: Board, i: Item) => b.columns.filter((col) => col.type === 'people').flatMap((col) => (i.values[col.id] as string[] | undefined) ?? [])
function dueOf(b: Board, i: Item) {
  for (const col of b.columns) {
    const v = i.values[col.id]
    if (col.type === 'date' && typeof v === 'string' && v) return v
    if (col.type === 'timeline' && v && typeof v === 'object' && typeof (v as { end?: string }).end === 'string') return (v as { end: string }).end
  }
  return undefined
}

/** A cell as Claude should read it: names instead of ids. */
function show(c: Ctx, col: Column, v: unknown, i: Item): unknown {
  const label = (id: unknown) => col.labels?.find((l) => l.id === id)?.name
  switch (col.type) {
    case 'status':
    case 'priority':
      return label(v) ?? null
    case 'tags':
      return Array.isArray(v) ? v.map(label).filter(Boolean) : []
    case 'people':
    case 'vote':
      return Array.isArray(v) ? v.map((u) => personName(c, String(u))) : []
    case 'dependency':
    case 'connect':
      return Array.isArray(v)
        ? v.map((id) => {
            const linked = c.get('item', String(id)) as Item | undefined
            return linked && canSee(c.me, linked) ? linked.name : id // never name an item this person cannot see
          })
        : []
    case 'files':
      return Array.isArray(v) ? v.map((f) => (f as { name?: string }).name) : []
    case 'time':
      return v && typeof v === 'object' ? Math.round(Number((v as { total?: number }).total ?? 0) / 360_000) / 10 + ' h' : null
    case 'created':
      return i.createdAt ? new Date(i.createdAt).toISOString().slice(0, 10) : null
    case 'updated':
      return i.updatedAt ? new Date(i.updatedAt).toISOString().slice(0, 10) : null
    case 'formula':
    case 'mirror':
    case 'itemId':
    case 'button':
    case 'worldclock':
      return undefined // computed in the app
    default:
      return v ?? null
  }
}
function view(c: Ctx, b: Board, i: Item, full = false) {
  const fields: Record<string, unknown> = {}
  for (const col of b.columns) {
    const v = show(c, col, i.values[col.id], i)
    if (v === undefined || (!full && (v === null || (Array.isArray(v) && !v.length)))) continue
    fields[col.title] = v
  }
  return {
    id: i.id,
    name: i.name,
    board: b.name,
    group: b.groups.find((g) => g.id === i.groupId)?.title,
    ...(i.parentId && { parent: i.parentId }),
    fields,
    done: isDone(b, i),
    link: `${c.appUrl}#/board/${b.id}?item=${i.id}`,
  }
}
const items = (c: Ctx, b?: Board) => (c.all('item') as Item[]).filter((i) => live(i) && canSee(c.me, i) && (!b || i.boardId === b.id))
const cap = (n: unknown, def: number, max = 200) => Math.max(1, Math.min(max, Math.floor(Number(n) || def)))

// ---------- writing ----------
/** A value Claude gave, as Cue stores it for this column. */
function toCell(c: Ctx, col: Column, v: unknown): unknown {
  if (v === null || v === '') return col.type === 'people' || col.type === 'tags' ? [] : null
  const label = (name: unknown) =>
    col.labels?.find((l) => l.id === name || norm(l.name) === norm(name))?.id ??
    fail(`"${name}" is not a label of "${col.title}". Labels: ${col.labels?.map((l) => l.name).join(', ')}`)
  const list = (x: unknown) => (Array.isArray(x) ? x : String(x).split(',')).map((s) => (typeof s === 'string' ? s.trim() : s)).filter((s) => s !== '')
  const num = (min = -Infinity, max = Infinity) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= min && n <= max ? n : fail(`"${col.title}" takes a number${max < Infinity ? ` from ${min} to ${max}` : ''}`)
  }
  const date = (x: unknown) => (typeof x === 'string' && ISO.test(x) && !isNaN(Date.parse(x)) ? x : fail(`"${col.title}" takes a date as YYYY-MM-DD`))
  switch (col.type) {
    case 'status':
    case 'priority':
      return label(v)
    case 'tags':
      return [...new Set(list(v).map(label))]
    case 'people':
      return [...new Set(list(v).map((p) => findPerson(c, p)))]
    case 'date':
      return date(v)
    case 'timeline': {
      const t = v as { start?: unknown; end?: unknown }
      const start = date(t?.start)
      const end = date(t?.end ?? t?.start)
      return end < start ? fail(`"${col.title}" ends before it starts`) : { start, end }
    }
    case 'number':
      return num()
    case 'rating':
      return num(0, 5)
    case 'progress':
      return num(0, 100)
    case 'checkbox':
      return v === true || v === 'true' || v === 'yes'
    case 'text':
    case 'longtext':
    case 'link':
    case 'email':
    case 'phone':
    case 'location':
      return String(v).slice(0, 10_000)
    default:
      return fail(`"${col.title}" (${col.type}) can only be changed in the Cue app`)
  }
}
function setFields(c: Ctx, b: Board, values: Record<string, unknown>, fields: unknown) {
  if (fields === undefined) return values
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) fail('fields must be an object of column title to value')
  const next = { ...values }
  for (const [key, v] of Object.entries(fields as Record<string, unknown>)) {
    const col = b.columns.find((x) => x.id === key || norm(x.title) === norm(key)) ?? fail(`No column "${key}" on "${b.name}". Columns: ${b.columns.map((x) => x.title).join(', ')}`)
    next[col.id] = toCell(c, col, v)
  }
  return next
}
function put(c: Ctx, kind: string, doc: Doc) {
  const r = c.write(kind, doc.id, doc)
  return r.ok ? r.doc : fail(r.error)
}
function log(c: Ctx, b: Board, text: string, itemId: string) {
  const id = newId('a_')
  c.write('activity', id, { id, boardId: b.id, itemId, actorId: c.me.uid, text: `${text} (via Claude)`, at: Date.now() })
}
function notify(c: Ctx, to: Iterable<string>, text: string, b: Board, i: Item) {
  for (const userId of new Set(to)) {
    const p = c.people().find((x) => x.uid === userId)
    if (userId === c.me.uid || !p || !canSee({ uid: userId, role: p.role as Me['role'] }, b)) continue // never leak a private board
    const id = newId('n_')
    c.write('notification', id, { id, userId, actorId: c.me.uid, text, boardId: b.id, itemId: i.id, read: false, at: Date.now() })
  }
}
const subscribers = (b: Board, i: Item) => i.subscribers ?? [i.createdBy ?? '', ...assignees(b, i)]

/** Side effects the app runs on a change: the board log for status changes, notifications for status and new assignees. */
function afterChange(c: Ctx, b: Board, prev: Item, next: Item) {
  for (const col of b.columns) {
    const was = prev.values[col.id]
    const now = next.values[col.id]
    if (JSON.stringify(was ?? null) === JSON.stringify(now ?? null)) continue
    const label = col.labels?.find((l) => l.id === now)?.name ?? 'empty'
    if (col.type === 'status' || col.type === 'priority') log(c, b, `changed ${col.title} to ${label} on “${next.name}”`, next.id)
    if (col.type === 'status') notify(c, subscribers(b, next), `changed ${col.title} to ${label} on “${next.name}”`, b, next)
    if (col.type === 'people') {
      const added = ((now as string[]) ?? []).filter((u) => !((was as string[]) ?? []).includes(u))
      notify(c, added, `assigned you to “${next.name}”`, b, next)
    }
  }
}

// ---------- the tools ----------
const run: Record<string, (c: Ctx, a: Record<string, unknown>) => unknown> = {
  list_boards: (c) => {
    const ws = new Map((c.all('workspace') as (Doc & { name: string })[]).map((w) => [w.id, w.name]))
    return boards(c).map((b) => ({
      id: b.id,
      name: b.name,
      workspace: ws.get(String(b.workspaceId)),
      ...(b.description && { description: b.description }),
      groups: b.groups.filter(live).map((g) => g.title),
      columns: b.columns.map((col) => ({ title: col.title, type: col.type, ...(col.labels && { labels: col.labels.map((l) => l.name + (l.done ? ' (done)' : '')) }) })),
      open_items: items(c, b).filter((i) => !isDone(b, i)).length,
    }))
  },
  list_items: (c, a) => {
    const b = findBoard(c, a.board)
    const g = a.group !== undefined ? findGroup(b, a.group) : undefined
    const who = a.assignee !== undefined ? findPerson(c, a.assignee) : undefined
    const status = a.status !== undefined ? norm(a.status) : undefined
    const groupOrder = new Map(b.groups.map((x, n) => [x.id, n]))
    const list = items(c, b)
      .filter((i) => (!g || i.groupId === g.id) && (a.include_done === true || !isDone(b, i)) && (!who || assignees(b, i).includes(who)))
      .filter((i) => !status || b.columns.some((col) => col.type === 'status' && norm(col.labels?.find((l) => l.id === i.values[col.id])?.name) === status))
      .filter((i) => b.groups.some((x) => x.id === i.groupId && live(x)))
      .sort((x, y) => (groupOrder.get(x.groupId) ?? 0) - (groupOrder.get(y.groupId) ?? 0) || x.order - y.order)
    const n = cap(a.limit, 50)
    return { board: b.name, total: list.length, items: list.slice(0, n).map((i) => view(c, b, i)) }
  },
  my_work: (c, a) => {
    const byId = new Map(boards(c).map((b) => [b.id, b]))
    const mine = items(c)
      .map((i) => ({ i, b: byId.get(i.boardId)! }))
      .filter(({ i, b }) => b && assignees(b, i).includes(c.me.uid) && !isDone(b, i))
      .map(({ i, b }) => ({ ...view(c, b, i), due: dueOf(b, i) }))
      .sort((x, y) => (x.due ?? '9999').localeCompare(y.due ?? '9999'))
    return { total: mine.length, items: mine.slice(0, cap(a.limit, 50)) }
  },
  get_item: (c, a) => {
    const { i, b } = findItem(c, a.item)
    const comments = (c.all('update') as (Doc & { itemId: string; authorId: string; body: string; createdAt: number; parentId?: string })[])
      .filter((u) => u.itemId === i.id)
      .sort((x, y) => y.createdAt - x.createdAt)
      .slice(0, 20)
      .map((u) => ({ by: personName(c, u.authorId), at: new Date(u.createdAt).toISOString().slice(0, 16).replace('T', ' '), text: u.body, ...(u.parentId && { reply: true }) }))
    const subitems = items(c, b).filter((s) => s.parentId === i.id).map((s) => ({ id: s.id, name: s.name, done: isDone(b, s) }))
    return { ...view(c, b, i, true), created_by: i.createdBy && personName(c, i.createdBy), archived: !!i.archived, subitems, comments }
  },
  search: (c, a) => {
    const words = norm(a.query).split(/\s+/).filter(Boolean)
    if (!words.length) fail('Give some words to search for')
    const hit = (s: string) => words.every((w) => s.includes(w))
    const byId = new Map(boards(c).map((b) => [b.id, b]))
    const found = items(c)
      .filter((i) => byId.has(i.boardId) && hit(norm(i.name)))
      .map((i) => view(c, byId.get(i.boardId)!, i))
    const docs = (c.all('doc') as (Doc & { title: string; body?: string; deletedAt?: number })[])
      .filter((d) => !d.deletedAt && canSee(c.me, d) && hit(norm(d.title) + ' ' + norm(d.body)))
      .map((d) => ({ id: d.id, doc: d.title, excerpt: String(d.body ?? '').slice(0, 300), link: `${c.appUrl}#/doc/${d.id}` }))
    const n = cap(a.limit, 25, 100)
    return { items: found.slice(0, n), docs: docs.slice(0, n) }
  },
  list_people: (c) => c.people().map((p) => ({ name: p.name, username: p.username, role: p.role, ...(p.uid === c.me.uid && { you: true }) })),
  create_item: (c, a) => {
    const b = findBoard(c, a.board)
    const name = String(a.name ?? '').trim().slice(0, 500) || fail('Give the item a name')
    const parent = a.parent !== undefined ? findItem(c, a.parent).i : undefined
    if (parent && parent.boardId !== b.id) fail('A subitem must be on the same board as its parent')
    const g = parent ? { id: parent.groupId } : findGroup(b, a.group)
    const siblings = items(c, b).filter((i) => i.groupId === g.id && i.parentId === parent?.id)
    const draft: Item = { id: newId('i_'), boardId: b.id, groupId: g.id, name, values: {}, order: Math.max(0, ...siblings.map((i) => i.order)) + 1, createdAt: Date.now(), createdBy: c.me.uid, ...(parent && { parentId: parent.id }) }
    draft.values = setFields(c, b, {}, a.fields)
    draft.subscribers = [...new Set([c.me.uid, ...assignees(b, draft)])]
    const item = put(c, 'item', draft) as Item
    log(c, b, `created “${name}”`, item.id)
    notify(c, assignees(b, item), `assigned you to “${name}”`, b, item)
    return view(c, b, item, true)
  },
  update_item: (c, a) => {
    const { i, b } = findItem(c, a.item)
    const next: Item = { ...i, values: setFields(c, b, i.values, a.fields), updatedAt: Date.now(), updatedBy: c.me.uid }
    if (a.name !== undefined) next.name = String(a.name).trim().slice(0, 500) || fail('The name cannot be empty')
    if (a.group !== undefined) next.groupId = findGroup(b, a.group).id
    if (a.archive === true && !i.archived) Object.assign(next, { archived: true, archivedAt: Date.now() })
    if (a.archive === false && i.archived) Object.assign(next, { archived: false, archivedAt: undefined })
    const stored = put(c, 'item', next) as Item
    afterChange(c, b, i, stored)
    if (a.archive === true && !i.archived) log(c, b, `archived “${stored.name}”`, stored.id)
    return view(c, b, stored, true)
  },
  add_comment: (c, a) => {
    const { i, b } = findItem(c, a.item)
    const body = String(a.text ?? '').trim().slice(0, 20_000) || fail('The comment is empty')
    put(c, 'update', { id: newId('up_'), itemId: i.id, boardId: b.id, authorId: c.me.uid, body, createdAt: Date.now(), likes: [] })
    log(c, b, `commented on “${i.name}”`, i.id)
    notify(c, [...subscribers(b, i), ...assignees(b, i)], `wrote an update on “${i.name}”`, b, i)
    return { ok: true, item: i.name, link: `${c.appUrl}#/board/${b.id}?item=${i.id}` }
  },
}

export function callTool(c: Ctx, name: string, args: unknown): ToolResult {
  const fn = run[name]
  if (!fn) return { ok: false, error: `Unknown tool "${name}"` }
  try {
    return { ok: true, result: fn(c, args && typeof args === 'object' ? (args as Record<string, unknown>) : {}) }
  } catch (e) {
    if (e instanceof ToolError) return { ok: false, error: e.message }
    throw e
  }
}
