// Run: node --test tests/fresh.test.mjs  (Node 23.6+ strips the .ts types itself)
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { reloadWhenStale } from '../src/lib/fresh.ts'

const MIN = 60_000
const flush = () => new Promise((r) => setImmediate(r))

function setup(live = 'new') {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  doc.fullscreenElement = null
  const win = new EventTarget()
  win.document = doc
  let reloads = 0
  const stop = reloadWhenStale('old', async () => live, () => reloads++, win)
  const tick = async (ms) => (mock.timers.tick(ms), await flush())
  const done = () => (stop(), mock.timers.reset())
  return { doc, win, tick, done, reloads: () => reloads }
}

test('an untouched tab on an old build reloads at the next check', async () => {
  const t = setup()
  await t.tick(30 * MIN)
  assert.equal(t.reloads(), 1)
  t.done()
})

test('a tab someone used in the last 10 minutes is left alone', async () => {
  const t = setup()
  await t.tick(25 * MIN)
  t.win.dispatchEvent(new Event('keydown'))
  await t.tick(5 * MIN)
  assert.equal(t.reloads(), 0)
  t.done()
})

test('hiding the tab checks at once', async () => {
  const t = setup()
  t.win.dispatchEvent(new Event('keydown'))
  t.doc.visibilityState = 'hidden'
  t.doc.dispatchEvent(new Event('visibilitychange'))
  await flush()
  assert.equal(t.reloads(), 1)
  t.done()
})

test('a full-screen TV board and a tab already on the live build never reload', async () => {
  const tv = setup()
  tv.doc.fullscreenElement = {}
  await tv.tick(120 * MIN)
  assert.equal(tv.reloads(), 0)
  tv.done()
  const same = setup('old')
  await same.tick(120 * MIN)
  assert.equal(same.reloads(), 0)
  same.done()
})
