// Run: node --test tests/away.test.mjs  (Node 23.6+ strips the .ts types itself)
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { pauseWhenAway } from '../src/lib/away.ts'

const MIN = 60_000

function setup() {
  mock.timers.enable({ apis: ['setTimeout'] })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  doc.fullscreenElement = null
  const win = new EventTarget()
  win.document = doc
  const calls = []
  const stop = pauseWhenAway({ pause: () => calls.push('pause'), resume: () => calls.push('resume') }, win)
  const show = (state) => ((doc.visibilityState = state), doc.dispatchEvent(new Event('visibilitychange')))
  const done = () => (stop(), mock.timers.reset())
  return { doc, win, calls, show, done }
}

test('a tab hidden for 3 minutes pauses once, and showing it resumes', () => {
  const { calls, show, done } = setup()
  show('hidden')
  mock.timers.tick(3 * MIN - 1)
  assert.deepEqual(calls, [])
  mock.timers.tick(1)
  mock.timers.tick(60 * MIN)
  assert.deepEqual(calls, ['pause'])
  show('visible')
  assert.deepEqual(calls, ['pause', 'resume'])
  done()
})

test('a quick look at another tab never pauses', () => {
  const { calls, show, done } = setup()
  show('hidden')
  mock.timers.tick(2 * MIN)
  show('visible')
  mock.timers.tick(10 * MIN)
  assert.deepEqual(calls, [])
  done()
})

test('a visible tab nobody touches for 30 minutes pauses; any input resumes', () => {
  const { win, calls, done } = setup()
  mock.timers.tick(29 * MIN)
  win.dispatchEvent(new Event('pointermove'))
  mock.timers.tick(29 * MIN)
  assert.deepEqual(calls, [])
  mock.timers.tick(MIN)
  assert.deepEqual(calls, ['pause'])
  win.dispatchEvent(new Event('keydown'))
  assert.deepEqual(calls, ['pause', 'resume'])
  done()
})

test('an idle-paused tab that gets hidden stays paused', () => {
  const { calls, show, done } = setup()
  mock.timers.tick(30 * MIN)
  show('hidden')
  mock.timers.tick(10 * MIN)
  assert.deepEqual(calls, ['pause'])
  done()
})

test('a full-screen TV board stays live', () => {
  const { doc, calls, done } = setup()
  doc.fullscreenElement = {}
  doc.dispatchEvent(new Event('fullscreenchange'))
  mock.timers.tick(5 * 60 * MIN)
  assert.deepEqual(calls, [])
  done()
})
