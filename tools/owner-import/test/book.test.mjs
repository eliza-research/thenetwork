import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { planText, topics, goals, styles } from '../lib/catalog.mjs'
import { createImportBook } from '../lib/import-book.mjs'
const random = () => randomBytes(32).toString('base64url')
const binding = (s) => createHash('sha256').update(s).digest('hex')
const review = (source = 'chats', choices = ['chess'], version = 'empty') => ({
  action: 'preview',
  source,
  choices,
  version,
  zone: null,
  retention: 'short',
})
const save = (id) => ({ action: 'confirm', id })
function setup(allowedGoogle = true) {
  let t = 3000000,
    row = null,
    count = 0,
    active = true,
    storeQueue = Promise.resolve()
  const store = {
    async get() {
      return structuredClone(row)
    },
    async removeAll() {
      row = null
    },
    async expire(k, at) {
      if (row?.version === k) row.rows = row.rows.filter((x) => x.until > at)
    },
    write(fn) {
      const job = storeQueue.then(async () => {
        const r = await fn(structuredClone(row))
        if (r.value) {
          if (!r.current()) return { error: 'verify' }
          count++
          row = structuredClone(r.value)
        }
        return r.reply
      })
      storeQueue = job.then(
        () => {},
        () => {},
      )
      return job
    },
  }
  const book = createImportBook({
    store,
    now: () => t,
    random,
    binding,
    expires: t + 86400000,
    allowedGoogle,
  })
  const call = (b, s = 'a') => book.handle(s, b, () => active)
  return {
    book,
    call,
    row: () => row,
    count: () => count,
    elapsed: (v) => {
      t += v
    },
    stop: () => {
      active = false
    },
  }
}
test('one owner session can confirm one revision, even when retried', async () => {
  const x = setup()
  const draft = await x.call(review())
  assert.equal(x.row(), null)
  assert.equal((await x.call(save(draft.id), 'other')).error, 'stale')
  const [one, two] = await Promise.all([x.call(save(draft.id)), x.call(save(draft.id))])
  assert.equal(one.recorded, true)
  assert.equal(two.replayed, true)
  assert.equal(x.count(), 1)
  assert.equal((await x.book.plan(() => true)).includes('chess'), false)
  assert.match(await x.book.plan(() => true), /game/)
  assert.deepEqual(x.row().rows[0].choices, ['chess'])
})
test('edit, discard, stale tab and expired links cannot store unapproved facts', async () => {
  const x = setup()
  const d = await x.call(review())
  const revised = await x.call(review('claude', ['cooking']))
  assert.equal((await x.call(save(d.id))).error, 'stale')
  assert((await x.call({ action: 'discard', id: revised.id })).discarded)
  assert.equal((await x.call(save(revised.id))).error, 'stale')
  const p = await x.call(review('gmail', ['coffee']), 'b')
  const t = await x.call(review('claude', ['hiking']), 'c')
  assert.equal((await x.call(save(t.id), 'c')).recorded, true)
  assert.equal((await x.call(save(p.id), 'b')).error, 'stale')
  const next = await x.call(review('gmail', ['coffee'], x.row().version))
  x.elapsed(300001)
  assert.equal((await x.call(save(next.id))).error, 'stale')
  x.elapsed(1800000)
  assert.deepEqual(await x.book.read(() => true), [])
  assert.deepEqual(x.row().rows, [])
})
test('only catalog codes are allowed, never arbitrary text from browser, AI or provider', async () => {
  const x = setup()
  for (const draft of [
    review('gmail', ['name@host.test']),
    review('google', ['chess']),
    review('gmail', ['build']),
    review('calendar', ['chess']),
    review('other', ['Mon:morning']),
    review('other', ['__proto__']),
    review('other', ['chess', 'chess']),
    review('other', []),
    review('__proto__', ['chess']),
    { ...review(), email: 'raw' },
    { ...review(), choices: ['photography'], headline: 'anything' },
    { ...review(), source: 'calendar', zone: 'MISSING', choices: ['Tue:evening'] },
    { ...review(), source: 'calendar', zone: 'Europe/London', choices: ['weeknight'] },
    { ...review(), retention: 'forever' },
  ])
    assert.equal((await x.call(draft)).error, 'invalid')
  assert.equal(x.count(), 0)
  const without = setup(false)
  assert.equal((await without.call(review('gmail', ['chess']))).error, 'invalid')
})
test('the plan merges independent sources and supports removing just one', async () => {
  const x = setup()
  const a = await x.call(review('mailFile', ['photography']))
  await x.call(save(a.id))
  const b = await x.call({
    ...review('calendar', ['Sun:morning'], x.row().version),
    zone: 'America/Los_Angeles',
    retention: 'pilot',
  })
  await x.call(save(b.id))
  assert.match(await x.book.plan(() => true), /Sunday morning.*reflection/)
  const removal = await x.call({ action: 'forget', source: 'mailFile', version: x.row().version })
  assert.equal(x.row().rows.length, 2)
  assert((await x.call(save(removal.id))).removed)
  assert.equal(x.row().rows.length, 1)
  assert.doesNotMatch(await x.book.plan(() => true), /reflection/)
  await x.book.clear()
  assert.equal(x.row(), null)
})
test('STOP, sign out and loss of eligibility fence both pending and accepted choices', async () => {
  const x = setup()
  const d = await x.call(review())
  x.book.endSession('a')
  assert.equal((await x.call(save(d.id))).error, 'stale')
  const f = await x.call(review())
  x.stop()
  assert.equal((await x.call(save(f.id))).error, 'verify')
  assert.equal(x.count(), 0)
  let access = 0
  const y = setup()
  const v = await y.call(review())
  const reply = await y.book.handle('a', save(v.id), async () => {
    if (++access === 2) await y.book.clear()
    return true
  })
  assert.notEqual(reply.recorded, true)
  assert.equal(y.count(), 0)
})
test('an approved style and goal modify a plan and another request rotates distinct topics', () => {
  const rows = [
    { choices: ['photography', 'photography', 'chess', 'quiet', 'collaborate'] },
    { choices: ['Sun:morning', 'Tue:evening'], zone: 'Europe/Lisbon' },
  ]
  assert.match(planText(rows), /Sunday morning.*reflection.*collaborator.*quiet/)
  assert.match(planText(rows, 1), /Tuesday evening.*game.*collaborator.*quiet/)
  assert.equal(planText(rows, 2), planText(rows))
  for (const topic of Object.keys(topics))
    for (const goal of Object.keys(goals))
      for (const style of Object.keys(styles)) {
        const text = planText([{ choices: [topic, goal, style] }])
        assert(text.length < 450 && !text.includes('undefined'))
      }
})

test('a queued reply is invalidated by replacement, removal, expiry, eligibility loss or STOP', async () => {
  const x = setup()
  const empty = await x.book.snapshot(() => true)
  const d = await x.call(review())
  await x.call(save(d.id))
  assert(!(await empty.current()))
  let ok = true
  const visible = await x.book.snapshot(() => ok)
  assert((await visible.current()) && visible.live())
  ok = false
  assert(!(await visible.current()))
  ok = true
  const removal = await x.call({ action: 'forget', source: 'chats', version: x.row().version })
  await x.call(save(removal.id))
  assert(!(await visible.current()))
  const other = await x.call(review('gmail', ['hiking'], x.row().version))
  await x.call(save(other.id))
  const short = await x.book.snapshot(() => true)
  x.elapsed(1800001)
  assert(!short.live() && !(await short.current()))
  const last = await x.book.snapshot(() => true)
  assert(last.live())
  await x.book.clear()
  assert(!last.live() && !(await last.current()))
})

test('one-use explanations are explicit, never stored as preferences and source specific', async () => {
  const x = setup()
  const issue = (body) => x.book.handle('a', body, () => true, 3600000)
  const command = { action: 'shareCheck', code: 'calendarBlank' }
  for (const bad of [
    { ...command, details: 'raw' },
    { ...command, code: '__proto__' },
    { ...command, code: 'free at 5pm' },
  ])
    assert.equal((await issue(bad)).error, 'invalid')
  assert(!x.book.takeCheck('calendar', 3000001))
  assert.equal((await x.book.handle('a', command, () => false, 3600000)).error, 'verify')
  assert.equal((await x.book.handle('a', command, () => true, 3000000)).error, 'verify')
  const preview = await issue(command)
  assert.equal(preview.source, 'calendar')
  assert(!x.book.takeCheck('calendar', 2999900))
  assert(!x.book.takeCheck('calendar', 3000000))
  assert(!x.book.takeCheck('calendar'))
  assert.equal(preview.until, 3300000)
  assert(!x.book.takeCheck('gmail', 3001002))
  assert.equal(x.book.takeCheck('calendar', 3000001).text, preview.text)
  assert(!x.book.takeCheck('calendar', 3000001))
  assert.deepEqual(await x.book.read(() => true), [])
  assert.equal(x.count(), 0)
})
test('one-use explanations expire, and can be canceled only from the starting browser', async () => {
  const x = setup()
  const share = (end = 6000000) =>
    x.book.handle('a', { action: 'shareCheck', code: 'mailUnused' }, () => true, end)
  const r = await share()
  const cancel = { action: 'cancelCheck', id: r.id }
  assert.equal((await x.book.handle('b', cancel, () => true, 6000000)).discarded, false)
  assert((await x.book.handle('a', cancel, () => true, 6000000)).discarded)
  assert(!x.book.takeCheck('gmail', 3001002))
  await share(3001000)
  x.elapsed(1000)
  assert(!x.book.takeCheck('gmail', 3001002))
  await share()
  x.book.endSession('a')
  assert(!x.book.takeCheck('gmail', 3001002))
  await share()
  x.book.invalidate()
  assert(!x.book.takeCheck('gmail', 3001002))
  await share()
  const reviewNow = await x.call(review('gmail', ['chess']))
  await x.call(save(reviewNow.id))
  assert(!x.book.takeCheck('gmail', 3001002))
  await share()
  await x.book.clear()
  assert(!x.book.takeCheck('gmail', 3001002))
})
