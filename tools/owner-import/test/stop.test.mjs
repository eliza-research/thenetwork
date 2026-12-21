import test from 'node:test'
import assert from 'node:assert/strict'
import { createStopBarrier } from '../lib/stop-barrier.mjs'

function setup() {
  const s = {
    marker: null,
    clears: 0,
    revokes: 0,
    locks: 0,
    storeError: false,
    clearError: false,
    revokeError: false,
    running: Promise.resolve(),
  }
  const create = () =>
    createStopBarrier({
      load: async () => s.marker,
      store: async (v) => {
        if (s.storeError) throw Error('disk')
        s.marker = v
      },
      invalidate: () => s.locks++,
      drain: () => s.running,
      clear: async () => {
        s.clears++
        if (s.clearError) throw Error('db')
      },
      revoke: async () => {
        s.revokes++
        if (s.revokeError) throw Error('oauth')
        return 1
      },
    })
  return { s, create }
}
test('a failed purge does not skip grant revocation and a restart retries both before allowing access', async () => {
  const { s, create } = setup(),
    first = create()
  s.clearError = true
  const job = first.stop(100)
  assert(first.blocked() && s.locks === 1)
  assert.equal(await job, false)
  assert(first.blocked() && s.revokes === 1)
  assert.equal(JSON.parse(s.marker).status, 'pending')
  const afterRestart = create()
  assert.equal(await afterRestart.recover(100, false), false)
  assert(afterRestart.blocked())
  s.clearError = false
  assert(await afterRestart.retry())
  assert(!afterRestart.blocked() && s.clears === 3 && s.revokes === 3)
  assert.equal(JSON.parse(s.marker).status, 'complete')
  assert(await create().recover(100, false))
  assert.equal(s.clears, 3)
})
test('revocation and failed marker writes fail closed, including crash before the first marker', async () => {
  const { s, create } = setup(),
    first = create()
  s.storeError = true
  s.revokeError = true
  assert(!(await first.stop(100)))
  assert(first.blocked() && s.clears === 1 && !s.marker)
  const newer = create()
  s.storeError = false
  assert(!(await newer.recover(100, false)))
  assert.equal(s.revokes, 2)
  assert(newer.blocked())
  s.revokeError = false
  assert(await newer.retry())
  assert.equal(s.revokes, 3)
  assert(!newer.blocked())
})
test('concurrent STOPs keep access closed until the latest clears and existing writes finish', async () => {
  const { s, create } = setup(),
    gate = create()
  let resume
  s.running = new Promise((resolve) => {
    resume = resolve
  })
  const a = gate.stop(100)
  const b = gate.stop(120)
  assert(gate.blocked())
  assert.equal(s.clears, 0)
  resume()
  assert(!(await a))
  assert(await b)
  assert(!gate.blocked())
  assert.equal(s.clears, 2)
  assert.equal(JSON.parse(s.marker).at, 120)
  assert(await gate.recover(121, true))
  assert.equal(s.revokes, 3)
})
