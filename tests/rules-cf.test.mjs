// Run: node --test tests/rules-cf.test.mjs  (Node 23.6+ strips the .ts types itself)
// The Cloudflare backend's write rules (worker/rules.ts), ported from firestore.rules.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canRead, decide, eventOk } from '../worker/rules.ts'

const admin = { uid: 'a', role: 'admin' }
const ann = { uid: 'ann', role: 'member' }
const bob = { uid: 'bob', role: 'member' }
const vic = { uid: 'vic', role: 'viewer' }
const boards = { pub: { id: 'pub', readers: ['*'], createdBy: 'ann' }, priv: { id: 'priv', readers: ['ann'], createdBy: 'ann' } }
const boardOf = (id) => boards[id]
const go = (me, kind, prev, next) => decide(me, kind, prev, next, boardOf)

test('items carry their board readers, whatever the client sent', () => {
  const r = go(ann, 'item', null, { id: 'i1', boardId: 'priv', readers: ['*'] })
  assert.deepEqual(r, { ok: true, doc: { id: 'i1', boardId: 'priv', readers: ['ann'] } })
  assert.equal(go(bob, 'item', null, { id: 'i2', boardId: 'priv' }).ok, false) // bob can't see priv
  assert.equal(go(ann, 'item', null, { id: 'i3', boardId: 'gone' }).ok, false)
  assert.deepEqual(go(ann, 'item', null, { id: 'i4' }).doc.readers, ['*'])
})

test('viewers read but never write', () => {
  assert.equal(go(vic, 'item', null, { id: 'i', boardId: 'pub' }).ok, false)
  assert.equal(go(vic, 'board', null, { id: 'b', readers: ['*'], createdBy: 'vic' }).ok, false)
  assert.equal(go(vic, 'update', null, { id: 'u', boardId: 'pub', authorId: 'vic' }).ok, true) // comments are fine
})

test('boards start public, keep readers and owner, and only the maker or an admin deletes', () => {
  assert.equal(go(ann, 'board', null, { id: 'b', readers: ['ann'], createdBy: 'ann' }).ok, false)
  assert.equal(go(ann, 'board', null, { id: 'b', readers: ['*'], createdBy: 'bob' }).ok, false)
  assert.deepEqual(go(ann, 'board', boards.priv, { ...boards.priv, name: 'x', readers: ['*'] }).doc.readers, ['ann'])
  assert.equal(go(ann, 'board', boards.priv, { ...boards.priv, createdBy: 'bob' }).ok, false)
  assert.equal(go(bob, 'board', boards.pub, null).ok, false)
  assert.equal(go(admin, 'board', boards.pub, null).ok, true)
})

test('comments: author edits, others only toggle their own like', () => {
  const c = { id: 'c', boardId: 'pub', authorId: 'ann', body: 'hi', likes: [], readers: ['*'] }
  assert.equal(go(bob, 'update', c, { ...c, likes: ['bob'] }).ok, true)
  assert.equal(go(bob, 'update', c, { ...c, likes: ['ann'] }).ok, false)
  assert.equal(go(bob, 'update', c, { ...c, body: 'edited' }).ok, false)
  assert.equal(go(ann, 'update', c, { ...c, body: 'edited' }).ok, true)
  assert.equal(go(bob, 'update', { ...c, likes: ['bob'] }, { ...c, likes: [] }).ok, true)
  assert.equal(go(bob, 'update', c, null).ok, false)
})

test('activity is append-only and written as yourself', () => {
  const a = { id: 'x', boardId: 'pub', actorId: 'ann' }
  assert.equal(go(ann, 'activity', null, a).ok, true)
  assert.equal(go(bob, 'activity', null, a).ok, false)
  assert.equal(go(ann, 'activity', a, { ...a, text: 'changed' }).ok, false)
  assert.equal(go(ann, 'activity', a, null).ok, false)
})

test('notifications: sent as yourself, then only marked read', () => {
  const n = { id: 'n', userId: 'bob', actorId: 'ann', read: false }
  assert.equal(go(ann, 'notification', null, n).ok, true)
  assert.equal(go(bob, 'notification', null, n).ok, false)
  assert.equal(go(bob, 'notification', n, { ...n, read: true }).ok, true)
  assert.equal(go(bob, 'notification', n, { ...n, text: 'x' }).ok, false)
  assert.equal(go(vic, 'notification', n, { ...n, read: true }).ok, false)
  assert.equal(canRead(bob, 'notification', n), true)
  assert.equal(canRead(ann, 'notification', n), false)
})

test('private boards are invisible to others, admins see all', () => {
  const i = { id: 'i', boardId: 'priv', readers: ['ann'] }
  assert.equal(canRead(ann, 'item', i), true)
  assert.equal(canRead(bob, 'item', i), false)
  assert.equal(canRead(admin, 'item', i), true)
  assert.equal(canRead(bob, 'item', { id: 'old' }), false) // no readers: hidden, as with Firestore
  assert.equal(canRead(bob, 'user', { id: 'u' }), true)
})

test('profiles: your own, or placeholder teammates', () => {
  assert.equal(go(ann, 'user', null, { id: 'ann', name: 'Ann' }).ok, true)
  assert.equal(go(ann, 'user', null, { id: 'bob', name: 'Bob' }).ok, false)
  assert.equal(go(ann, 'user', null, { id: 'u_temp', name: 'Temp' }).ok, true)
  assert.equal(go(vic, 'user', null, { id: 'u_temp', name: 'Temp' }).ok, false)
})

test('KPI boards: the maker or an admin shares them, nobody shares themselves out', () => {
  const k = { id: 'k', createdBy: 'ann', readers: ['ann'] }
  assert.equal(go(ann, 'kpi', null, k).ok, true)
  assert.equal(go(ann, 'kpi', null, { ...k, readers: ['bob'] }).ok, false)
  assert.equal(go(ann, 'kpi', k, { ...k, readers: ['*'] }).ok, true)
  const shared = { ...k, readers: ['ann', 'bob'] }
  assert.equal(go(bob, 'kpi', shared, { ...shared, readers: ['*'] }).ok, false)
  assert.equal(go(bob, 'kpi', shared, { ...shared, title: 'x' }).ok, true)
  assert.equal(go(bob, 'kpi', shared, null).ok, false)
})

test('calendar events: own only, well formed', () => {
  const e = { id: 'e', ownerId: 'ann', title: 'Standup', start: '2026-12-10T09:00', end: '2026-12-10T09:15', tz: 'Europe/Berlin' }
  assert.equal(eventOk(e), true)
  assert.equal(eventOk({ ...e, start: '20261-10-22T09:00' }), false)
  assert.equal(eventOk({ ...e, end: '2027-03-10T09:00' }), false)
  assert.equal(eventOk({ ...e, repeat: { days: [1, 8] } }), false)
  assert.equal(eventOk({ ...e, extra: 1 }), false)
  assert.equal(go(ann, 'event', null, e).ok, true)
  assert.equal(go(bob, 'event', e, { ...e, title: 'mine now' }).ok, false)
  assert.equal(go(bob, 'event', e, null).ok, false)
})
