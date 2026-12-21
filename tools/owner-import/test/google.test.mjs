import test from 'node:test'
import assert from 'node:assert/strict'
import { googleSession, permission, readJSON, validResponse } from '../lib/google.mjs'

const clientId = '123456789-ab123456789cdefghi.apps.googleusercontent.com'
const identity = { sub: 'person_01', email: 'member@example.test', email_verified: true }
const choice = { limit: 20, mailbox: 'STARRED' }
const calendar = { zone: 'America/New_York', now: Date.parse('2026-10-30T20:00:00Z') }
const token = 'fixture-no-credential'
const answer = (req) => ({
  token_type: 'Bearer',
  access_token: token,
  expires_in: 3600,
  scope: req.scope.replace(' email', ' https://www.googleapis.com/auth/userinfo.email'),
  state: req.state,
})
function fixture(clock = Date.now) {
  const calls = [],
    requests = [],
    state = { identity, read: true, code: 200, ok: true }
  const gis = {
    initTokenClient(req) {
      requests.push(req)
      return {
        requestAccessToken() {
          if (state.pause) return
          queueMicrotask(() =>
            state.fail
              ? req.error_callback({ type: state.fail })
              : req.callback(state.custom || answer(req)),
          )
        },
      }
    },
    revoke(secret, cb) {
      assert.equal(secret, token)
      state.revoked = true
      cb({ successful: state.ok })
    },
  }
  const fetcher = async (endpoint, options) => {
    const url = new URL(endpoint)
    calls.push({ url, options })
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.referrerPolicy, 'no-referrer')
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
    assert(!endpoint.includes(token))
    if (state.code !== 200)
      return Response.json({ error: 'secret provider details' }, { status: state.code })
    if (url.hostname === 'openidconnect.googleapis.com') return Response.json(state.identity)
    if (url.pathname.endsWith('freeBusy')) {
      const req = JSON.parse(options.body)
      return Response.json({
        timeMin: req.timeMin,
        timeMax: req.timeMax,
        calendars: {
          primary: {
            busy: [
              { start: req.timeMin, end: new Date(Date.parse(req.timeMin) + 25 * 3600000).toISOString() },
            ],
          },
        },
      })
    }
    if (url.pathname.endsWith('messages') && state.page)
      return Response.json(state.page(url.searchParams))
    if (url.pathname.endsWith('messages') && state.listResponse) return Response.json(state.listResponse)
    if (url.pathname.endsWith('messages'))
      return Response.json({
        messages: state.messages ?? ['item_a', 'item_b', 'item_c', 'item_a'].map((id) => ({ id })),
      })
    return Response.json({
      snippet: 'climbing',
      payload: {
        headers: [
          { name: 'From', value: 'private@example.test' },
          {
            name: 'Subject',
            value: url.pathname.endsWith('_a') ? 'Chess club tonight' : 'Photography workshop downtown',
          },
        ],
      },
    })
  }
  const session = googleSession({ now: clock, clientId, gis, fetcher, canRead: async () => state.read })
  return { state, calls, requests, session }
}
test('identity first, precise per-service grants and subject-only metadata calls', async () => {
  const { session: s, requests, calls } = fixture()
  await assert.rejects(s.connect('gmail', choice), /identity/)
  assert.deepEqual(await s.connect('account'), { email: identity.email })
  assert.equal(requests[0].scope, 'openid email')
  assert.equal(requests[0].prompt, 'select_account')
  assert.equal(calls.length, 1)
  const progress = []
  const summary = await s.connect('gmail', choice, (p) => progress.push(p))
  assert.equal(requests[1].scope, permission.gmail)
  assert.equal(requests[1].include_granted_scopes, false)
  assert.equal(requests[1].login_hint, identity.sub)
  assert.equal(calls.length, 6)
  assert.deepEqual(Object.fromEntries(calls[2].url.searchParams), {
    labelIds: 'STARRED',
    maxResults: '20',
    includeSpamTrash: 'false',
    fields: 'messages/id,resultSizeEstimate,nextPageToken',
  })
  for (const { url, options } of calls.slice(3)) {
    assert.equal(url.hostname, 'gmail.googleapis.com')
    assert.equal(options.method, 'GET')
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      format: 'metadata',
      metadataHeaders: 'Subject',
      fields: 'payload/headers',
    })
  }
  assert.deepEqual(progress, [33, 67, 100])
  assert.deepEqual(
    summary.items.map((i) => [i.code, i.count]),
    [
      ['photography', 2],
      ['chess', 1],
    ],
  )
  assert.doesNotMatch(JSON.stringify(summary), /secret|tonight|item_|@|climbing|workshop|fixture/)
})
test('Google Calendar uses only primary freeBusy, no event list or contacts', async () => {
  const { session: s, requests, calls } = fixture()
  await s.connect('account')
  const result = await s.connect('calendar', calendar)
  const { url, options } = calls.at(-1)
  assert.equal(requests[1].scope, permission.calendar)
  assert.equal(url.href, 'https://www.googleapis.com/calendar/v3/freeBusy')
  assert.equal(options.method, 'POST')
  const body = JSON.parse(options.body)
  assert.deepEqual(body.items, [{ id: 'primary' }])
  assert.equal(body.timeZone, calendar.zone)
  assert.equal(Date.parse(body.timeMax) - Date.parse(body.timeMin), (28 * 24 + 1) * 3600000)
  assert.equal(result.source, 'calendar')
  assert.equal(result.items.length, 21)
  assert.doesNotMatch(JSON.stringify(result), /secret|T\d\d:|@|fixture/)
})
test('strictly reject foreign, expired, missing, malformed, or broader scope responses', async () => {
  const fine = answer({ scope: permission.gmail, state: 'this' })
  assert(validResponse(fine, 'gmail', 'this'))
  for (const mod of [
    { scope: permission.account },
    { scope: fine.scope + ' https://mail.google.com/' },
    { token_type: 1 },
    { access_token: null },
    { expires_in: 0 },
    { state: 'elsewhere' },
    { state: undefined },
    { error: 'denied' },
  ]) {
    assert(!validResponse({ ...fine, ...mod }, 'gmail', 'this'))
  }
  for (const [custom, why] of [
    [{ error: 'access_denied' }, /denied/],
    [{ error: 'invalid_client' }, /auth/],
    [fine, /scope/],
  ]) {
    const { session, state, calls } = fixture()
    state.custom = custom
    await assert.rejects(session.connect('account'), why)
    assert(!session.active())
    assert.equal(calls.length, 0)
  }
  const { session, state } = fixture()
  state.fail = 'popup_failed_to_open'
  await assert.rejects(session.connect('account'), /popup/)
  state.fail = 'popup_closed'
  await assert.rejects(session.connect('account'), /cancelled/)
})
test('lost phone verification or another Google identity stops before metadata reads', async () => {
  const { session: s, state, calls } = fixture()
  state.read = false
  await assert.rejects(s.connect('account'), /verify/)
  assert.equal(calls.length, 0)
  state.read = true
  state.identity = { ...identity, email_verified: false }
  await assert.rejects(s.connect('account'), /identity/)
  state.identity = identity
  await s.connect('account')
  state.identity = { ...identity, sub: 'another' }
  await assert.rejects(s.connect('gmail', choice), /account/)
  assert.equal(calls.length, 3)
  assert(calls.every((c) => c.url.hostname === 'openidconnect.googleapis.com'))
})
test('late callbacks cannot restart a cleared session, duplicate attempts fail', async () => {
  const { session: s, state, requests, calls } = fixture()
  state.pause = true
  const old = s.connect('account')
  await assert.rejects(s.connect('account'), /choice/)
  s.forget()
  requests[0].callback(answer(requests[0]))
  await assert.rejects(old, /cancelled/)
  assert(!s.active())
  assert.equal(calls.length, 0)
  state.pause = false
  await s.connect('account')
  assert(s.active())
  assert(await s.revoke())
  assert(state.revoked && !s.active())
  await s.connect('account')
  state.ok = false
  await assert.rejects(s.revoke(), /revocation/)
  assert(!s.active())
})
test('reject non-API targets, unexpected folders, message IDs and provider error strings', async () => {
  const never = () => assert.fail('unexpected network')
  const signal = new AbortController().signal
  for (const addr of [
    'https://example.test/',
    'https://gmail.googleapis.com.evil.test/gmail/v1/users/me/messages',
    'https://www.googleapis.com/calendar/v3/events',
    'https://gmail.googleapis.com/gmail/v1/users/me/messages/bad%2fid',
    'https://u:p@openidconnect.googleapis.com/v1/userinfo',
  ]) {
    await assert.rejects(readJSON(never, addr, token, signal), /authority/)
  }
  const { session: s, state } = fixture()
  await s.connect('account')
  await assert.rejects(s.connect('gmail', { limit: 10000, mailbox: 'INBOX' }), /choice/)
  await assert.rejects(s.connect('gmail', { limit: 50, mailbox: 'DRAFT' }), /choice/)
  state.messages = [{ id: '../path' }]
  await assert.rejects(s.connect('gmail', choice), /provider/)
  for (const [status, error] of [
    [401, 'googleExpired'],
    [403, 'permission'],
    [429, 'rate'],
    [500, 'provider'],
  ]) {
    if (!s.active()) {
      state.code = 200
      await s.connect('account')
    }
    state.code = status
    await assert.rejects(s.connect('gmail', choice), { message: error })
  }
})

test('lost verification clears the selected account and token between batches', async () => {
  const { session: s, state, calls } = fixture()
  await s.connect('account')
  state.messages = Array.from({ length: 20 }, (_, i) => ({ id: 'mid' + i }))
  await assert.rejects(
    s.connect('gmail', choice, () => {
      state.read = false
    }),
    /verify/,
  )
  assert(!s.active())
  assert.throws(() => s.revoke(), /identity/)
  assert.equal(calls.filter((c) => c.url.pathname.includes('/messages/')).length, 16)
  await assert.rejects(s.connect('gmail', choice), /identity/)
})

test('a cancellation during the phone check stays distinct from either permission expiry', async () => {
  let resolve, entered
  const waiting = new Promise((done) => {
    entered = done
  })
  const gis = {
    initTokenClient(req) {
      return {
        requestAccessToken() {
          req.callback(answer(req))
        },
      }
    },
  }
  const s = googleSession({
    clientId,
    gis,
    canRead: () =>
      new Promise((done) => {
        resolve = done
        entered()
      }),
  })
  const pending = s.connect('account')
  await waiting
  s.cancel()
  resolve(false)
  await assert.rejects(pending, /cancelled/)
  assert(!s.active())
})

test('zero-result folders yield an empty preview without a message read', async () => {
  const { session: s, state, calls } = fixture()
  await s.connect('account')
  for (const body of [{ resultSizeEstimate: 0 }, {}, { messages: [] }]) {
    state.listResponse = body
    const result = await s.connect('gmail', choice)
    assert.deepEqual(result.items, [])
    assert.equal(result.messages, 0)
    assert.equal(result.mailbox, 'STARRED')
  }
  assert(!calls.some((c) => c.url.pathname.includes('/messages/')))
  state.listResponse = { resultSizeEstimate: 12 }
  await assert.rejects(s.connect('gmail', choice), /provider/)
})
test('only explicit same-account and same-scope requests reuse the existing short grant', async () => {
  let time = 1000
  const { session: s, requests, state } = fixture(() => time)
  await s.connect('account')
  await s.connect('gmail', choice)
  assert(s.reusable('gmail') && !s.reusable('calendar'))
  await s.connect('gmail', { mailbox: 'INBOX', limit: 50 })
  assert.equal(requests.length, 2)
  time += 600001
  assert(!s.reusable('gmail'))
  await s.connect('gmail', choice)
  assert.equal(requests.length, 3)
  await s.connect('calendar', calendar)
  assert.equal(requests.length, 4)
  assert(!s.reusable('gmail') && s.reusable('calendar'))
  state.read = false
  await assert.rejects(s.connect('calendar', calendar), /verify/)
  assert(!s.active() && !s.reusable('calendar'))
})

test('a Google permission refusal drops the reusable grant', async () => {
  const { session: s, state, requests } = fixture()
  await s.connect('account')
  await s.connect('gmail', choice)
  assert(s.reusable('gmail'))
  state.code = 403
  await assert.rejects(s.connect('gmail', choice), /permission/)
  assert(!s.active() && !s.reusable('gmail'))
  state.code = 200
  await s.connect('account')
  await s.connect('gmail', choice)
  assert.equal(requests.length, 4)
})

test('larger samples page across the chosen labels once per unique ID with one common cap', async () => {
  const { session: s, state, calls, requests } = fixture()
  await s.connect('account')
  const visited = new Set()
  state.page = (p) => {
    const label = p.get('labelIds')
    visited.add(label)
    assert.equal(p.get('includeSpamTrash'), 'false')
    assert(!p.has('q'))
    assert.equal(p.get('fields'), 'messages/id,resultSizeEstimate,nextPageToken')
    const offset = Number(p.get('pageToken') || '0')
    const length = Number(p.get('maxResults'))
    assert(length > 0 && length <= 100)
    return {
      messages: Array.from({ length }, (_, j) => ({
        id: offset + j < 10 ? 'overlap' + (offset + j) : label + (offset + j),
      })),
      nextPageToken: String(offset + length),
      resultSizeEstimate: 4000,
    }
  }
  const progress = []
  const output = await s.connect('gmail', { mailbox: 'COMBINED', limit: 500 }, (p) => progress.push(p))
  assert.deepEqual([...visited].sort(), ['INBOX', 'SENT', 'STARRED'])
  const reads = calls.filter(({ url }) => url.pathname.includes('/messages/'))
  assert.equal(new Set(reads.map(({ url }) => url.pathname)).size, 500)
  assert.equal(reads.length, 500)
  assert.equal(output.messages, 500)
  assert.equal(output.mailbox, 'COMBINED')
  assert.equal(output.limited, true)
  assert.equal(progress.at(-1), 100)
  assert(progress.every((x, i) => x >= (progress[i - 1] ?? 0) && x <= 100))
  assert.equal(requests.length, 2)
  assert.doesNotMatch(JSON.stringify(output), /overlap|item_a|pageToken|@|fixture|workshop/)
})
test('pagination cannot change origin, spin on a cursor or continue after cancellation or lost consent', async () => {
  for (const stop of ['loop', 'malformed', 'cancel', 'verify', 'expired']) {
    let now = 0
    const { session: s, state, calls } = fixture(() => now)
    await s.connect('account')
    state.page = () => {
      if (stop === 'cancel') s.cancel()
      if (stop === 'verify') state.read = false
      if (stop === 'expired') now += 600001
      return { messages: [{ id: 'ok' }], nextPageToken: stop === 'malformed' ? {} : 'opaque' }
    }
    const reason = {
      loop: 'provider',
      malformed: 'provider',
      cancel: 'cancelled',
      verify: 'verify',
      expired: 'googleExpired',
    }[stop]
    await assert.rejects(s.connect('gmail', { mailbox: 'INBOX', limit: 250 }), { message: reason })
    assert.equal(
      calls.filter(({ url }) => url.pathname.endsWith('/messages')).length,
      stop === 'loop' ? 2 : 1,
    )
    assert(!calls.some(({ url }) => url.pathname.includes('/messages/')))
    if (['verify', 'expired'].includes(stop)) assert(!s.active())
  }
})
test('additional calendar weeks keep the same grant, zone and primary calendar only', async () => {
  const { session: s, calls, requests } = fixture()
  await s.connect('account')
  const output = await s.connect('calendar', {
    ...calendar,
    weeks: 12,
    days: 'weekends',
    daypart: 'evening',
    minutes: 60,
  })
  const body = JSON.parse(calls.at(-1).options.body)
  assert.equal(Date.parse(body.timeMax) - Date.parse(body.timeMin), (84 * 24 + 1) * 3600000)
  assert.deepEqual(body.items, [{ id: 'primary' }])
  assert.equal(requests[1].scope, permission.calendar)
  assert.equal(output.weeks, 12)
  assert.equal(output.minutes, 60)
  assert.equal(output.required, 9)
  assert.deepEqual(output.items.map((x) => x.code).sort(), ['Sat:evening', 'Sun:evening'])
  assert(output.sparse)
  assert(!JSON.stringify(output).includes('2026-'))
})
