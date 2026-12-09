// Run: node --test tests/tools-cf.test.mjs
// Cue's tools for Claude (worker/tools.ts) against an in-memory team, with the real write rules.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { callTool } from '../worker/tools.ts'
import { decide } from '../worker/rules.ts'

function team(role = 'member') {
  const db = {
    workspace: { w1: { id: 'w1', name: 'Main' } },
    board: {
      b1: {
        id: 'b1', name: 'Team tasks', workspaceId: 'w1', readers: ['*'], createdBy: 'ann',
        groups: [{ id: 'g1', title: 'This week' }, { id: 'g2', title: 'Later' }],
        columns: [
          { id: 'st', type: 'status', title: 'Status', labels: [{ id: 'l1', name: 'Working on it' }, { id: 'l2', name: 'Done', done: true }] },
          { id: 'pp', type: 'people', title: 'Owner' },
          { id: 'dd', type: 'date', title: 'Due' },
          { id: 'fx', type: 'formula', title: 'Cost' },
        ],
      },
      b2: { id: 'b2', name: 'Secret', readers: ['ann'], createdBy: 'ann', groups: [{ id: 'g9', title: 'G' }], columns: [] },
    },
    item: {
      i1: { id: 'i1', boardId: 'b1', groupId: 'g1', name: 'Write brief', values: { st: 'l1', pp: ['me1'], dd: '2026-12-11' }, order: 1, readers: ['*'], createdBy: 'ann' },
      i2: { id: 'i2', boardId: 'b1', groupId: 'g1', name: 'Ship site', values: { st: 'l2', pp: ['me1'] }, order: 2, readers: ['*'], createdBy: 'ann' },
      i3: { id: 'i3', boardId: 'b2', groupId: 'g9', name: 'Hidden', values: {}, order: 1, readers: ['ann'], createdBy: 'ann' },
    },
    update: {}, activity: {}, notification: {}, doc: {},
    user: { me1: { id: 'me1', name: 'Bo Lee' }, ann: { id: 'ann', name: 'Ann Smith' } },
  }
  const people = [{ uid: 'me1', name: 'Bo Lee', username: 'bo', role }, { uid: 'ann', name: 'Ann Smith', username: 'ann', role: 'admin' }]
  const me = { uid: 'me1', role }
  const ctx = {
    me,
    appUrl: 'https://cue.test/app',
    all: (k) => Object.values(db[k] ?? {}),
    get: (k, id) => db[k]?.[id],
    people: () => people,
    write: (k, id, doc) => {
      const r = decide(me, k, db[k][id] ?? null, doc, (b) => db.board[b])
      if (r.ok) r.doc ? (db[k][id] = r.doc) : delete db[k][id]
      return r
    },
  }
  return { db, call: (name, args = {}) => callTool(ctx, name, args) }
}

test('reads show names, hide private boards and done items', () => {
  const { call } = team()
  const boards = call('list_boards').result
  assert.deepEqual(boards.map((b) => b.name), ['Team tasks'])
  assert.deepEqual(boards[0].columns[0].labels, ['Working on it', 'Done (done)'])
  const list = call('list_items', { board: 'team tasks' }).result
  assert.equal(list.total, 1)
  assert.deepEqual(list.items[0].fields, { Status: 'Working on it', Owner: ['Bo Lee'], Due: '2026-12-11' })
  assert.equal(call('list_items', { board: 'Team tasks', include_done: true }).result.total, 2)
  assert.equal(call('get_item', { item: 'i3' }).ok, false)
  assert.equal(call('list_items', { board: 'Secret' }).ok, false)
  assert.deepEqual(call('my_work').result.items.map((i) => i.id), ['i1'])
  assert.deepEqual(call('search', { query: 'brief' }).result.items.map((i) => i.id), ['i1'])
})

test('create_item maps names to ids, logs and notifies the assignee', () => {
  const { db, call } = team()
  const r = call('create_item', { board: 'Team tasks', name: 'Book venue', group: 'Later', fields: { status: 'working on it', Owner: 'ann', Due: '2026-12-20' } })
  assert.equal(r.ok, true, r.error)
  const it = db.item[r.result.id]
  assert.deepEqual([it.groupId, it.values.st, it.values.pp, it.values.dd, it.createdBy], ['g2', 'l1', ['ann'], '2026-12-20', 'me1'])
  assert.deepEqual(it.readers, ['*']) // stamped by the rules
  assert.equal(Object.values(db.activity).length, 1)
  assert.deepEqual(Object.values(db.notification).map((n) => [n.userId, n.text]), [['ann', 'assigned you to “Book venue”']])
})

test('bad values come back as errors Claude can act on', () => {
  const { call } = team()
  assert.match(call('create_item', { board: 'Team tasks', name: 'x', fields: { Status: 'Blocked' } }).error, /Labels: Working on it, Done/)
  assert.match(call('create_item', { board: 'Team tasks', name: 'x', fields: { Due: '11/12/2026' } }).error, /YYYY-MM-DD/)
  assert.match(call('create_item', { board: 'Team tasks', name: 'x', fields: { Cost: 3 } }).error, /only be changed in the Cue app/)
  assert.match(call('create_item', { board: 'Nope', name: 'x' }).error, /Boards: Team tasks/)
  assert.match(call('update_item', { item: 'i1', fields: { Owner: 'zed' } }).error, /Nobody called "zed"/)
})

test('update_item and add_comment', () => {
  const { db, call } = team()
  assert.equal(call('update_item', { item: 'i1', fields: { Status: 'Done' }, group: 'Later' }).ok, true)
  assert.deepEqual([db.item.i1.values.st, db.item.i1.groupId, db.item.i1.updatedBy], ['l2', 'g2', 'me1'])
  assert.ok(Object.values(db.notification).some((n) => n.userId === 'ann' && n.text.includes('to Done')))
  assert.equal(call('add_comment', { item: 'i1', text: 'On it' }).ok, true)
  assert.deepEqual(Object.values(db.update).map((u) => [u.authorId, u.body]), [['me1', 'On it']])
  assert.equal(call('update_item', { item: 'i1', archive: true }).ok, true)
  assert.equal(db.item.i1.archived, true)
})

test('viewers can read and comment but not change items', () => {
  const { call } = team('viewer')
  assert.equal(call('list_items', { board: 'Team tasks' }).ok, true)
  assert.equal(call('create_item', { board: 'Team tasks', name: 'x' }).ok, false)
  assert.equal(call('update_item', { item: 'i1', name: 'y' }).ok, false)
  assert.equal(call('add_comment', { item: 'i1', text: 'Looks good' }).ok, true)
})

test('a link to an item you cannot see shows its id, not its name', () => {
  const { db, call } = team()
  db.board.b1.columns.push({ id: 'dep', type: 'dependency', title: 'Waits on' })
  db.item.i1.values.dep = ['i2', 'i3']
  assert.deepEqual(call('get_item', { item: 'i1' }).result.fields['Waits on'], ['Ship site', 'i3'])
})
