import { emptyResultStore } from './empty-results.mjs'
import {
  allowed,
  calendarSource,
  sourceValid,
  sourceNames,
  validateZone,
  describeWindow,
  label,
  planText,
} from './catalog.mjs'

const exact = (v, fields) =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === fields
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{22,80}$/.test(id)
const good = (v, at, end) =>
  exact(v, 'choices,saved,source,until,zone') &&
  validPicks(v) &&
  Number.isSafeInteger(v.saved) &&
  v.saved > 0 &&
  v.saved <= at + 5000 &&
  Number.isSafeInteger(v.until) &&
  v.until <= end &&
  v.saved < v.until
export function validPicks(v) {
  return (
    !!v &&
    sourceValid(v.source) &&
    Array.isArray(v.choices) &&
    v.choices.length > 0 &&
    v.choices.length <= (calendarSource(v.source) ? 7 : v.source === 'assistant' ? 4 : 12) &&
    v.choices.every((x) => allowed(v.source, x)) &&
    new Set(v.choices).size === v.choices.length &&
    (calendarSource(v.source) ? validateZone(v.zone) : v.zone === null)
  )
}
export function present(v) {
  return {
    source: v.source,
    name: sourceNames[v.source],
    choices: [...v.choices],
    words: v.choices.map((x) => (calendarSource(v.source) ? describeWindow(x) : label(x))),
    zone: v.zone,
    until: v.until,
  }
}
export function createImportBook({ store, now, random, binding, expires, allowedGoogle = false }) {
  const drafts = new Map()
  const notices = emptyResultStore({ now, expires, random })
  let generation = 0
  const stale = () => ({ error: 'stale' })
  const unauthorized = () => ({ error: 'verify' })
  const input = () => ({ error: 'invalid' })
  const inspect = (record, at) => {
    if (!record) return { version: 'empty', rows: [] }
    if (
      !exact(record, 'receipt,rows,version') ||
      !validId(record.version) ||
      !Array.isArray(record.rows) ||
      record.rows.length > Object.keys(sourceNames).length ||
      record.rows.some((x) => !good(x, at, expires)) ||
      new Set(record.rows.map((x) => x.source)).size !== record.rows.length
    )
      throw Error('state')
    const rows = record.rows.filter((r) => r.until > at)
    return { ...record, rows }
  }
  const get = async () => {
    const original = await store.get()
    const data = inspect(original, now())
    if (original && original.rows.length !== data.rows.length) await store.expire(data.version, now())
    return data
  }
  const prune = () => {
    notices.sweep()
    for (const [k, v] of drafts) if (v.end <= now()) drafts.delete(k)
  }
  const handle = async (session, body, active, sessionExpiry) => {
    prune()
    const start = generation
    const valid = async () =>
      start === generation &&
      now() < expires &&
      (await active()) &&
      start === generation &&
      now() < expires
    if (!session || !(await valid())) return unauthorized()
    if (!body || typeof body !== 'object' || Array.isArray(body)) return input()
    const key = binding('session|' + session),
      action = body.action
    if (action === 'shareCheck' && allowedGoogle && exact(body, 'action,code')) {
      if (!(await valid())) return unauthorized()
      return notices.offer(key, body.code, sessionExpiry)
    }
    if (action === 'cancelCheck' && exact(body, 'action,id') && validId(body.id))
      return notices.discard(key, body.id)
    if (action === 'list' && exact(body, 'action')) {
      const { rows, version } = await get()
      if (!(await valid())) return unauthorized()
      return { rows: rows.map(present), version, expires, google: allowedGoogle }
    }
    if (action === 'discard' && exact(body, 'action,id') && validId(body.id)) {
      if (drafts.get(key)?.id !== body.id) return stale()
      drafts.delete(key)
      return { discarded: true }
    }
    if (action === 'preview' || action === 'forget') {
      drafts.delete(key)
      const remove = action === 'forget'
      if (!sourceValid(body.source)) return input()
      if (remove) {
        if (!exact(body, 'action,source,version')) return input()
      } else if (
        !exact(body, 'action,choices,retention,source,version,zone') ||
        !validPicks(body) ||
        !['short', 'pilot'].includes(body.retention) ||
        (!allowedGoogle && ['calendar', 'gmail'].includes(body.source))
      )
        return input()
      const { version, rows } = await get()
      if (version !== body.version) return stale()
      const old = rows.find((x) => x.source === body.source)
      if (remove && !old) return stale()
      if (!(await valid())) return unauthorized()
      const at = now(),
        until = body.retention === 'pilot' ? expires : Math.min(expires, at + 1800000)
      const next = remove
        ? old
        : { source: body.source, choices: [...body.choices], zone: body.zone, saved: at, until }
      if (!good(next, at, expires)) return input()
      const current = {
        id: random(),
        version,
        next,
        end: Math.min(at + 300000, next.until, old?.until ?? expires),
        remove,
        epoch: generation,
      }
      drafts.set(key, current)
      return {
        id: current.id,
        ...present(next),
        removing: remove,
        previous: old && !remove ? present(old) : null,
        validUntil: current.end,
      }
    }
    if (action !== 'confirm' || !exact(body, 'action,id') || !validId(body.id)) return input()
    const draft = drafts.get(key),
      stamp = binding('review|' + key + '|' + body.id)
    return store
      .write(async (previous) => {
        const current = inspect(previous, now())
        if (!(await valid())) return { reply: unauthorized() }
        if (current.receipt === stamp)
          return { reply: { recorded: true, replayed: true, version: current.version } }
        if (
          !draft ||
          drafts.get(key) !== draft ||
          draft.id !== body.id ||
          draft.version !== current.version ||
          draft.epoch !== generation ||
          now() >= draft.end
        )
          return { reply: stale() }
        const rows = current.rows.filter((x) => x.source !== draft.next.source)
        if (!draft.remove) rows.unshift(draft.next)
        const value = { version: random(), receipt: stamp, rows }
        return {
          value,
          reply: { recorded: true, removed: draft.remove, version: value.version },
          current: () => start === generation && drafts.get(key) === draft && now() < draft.end,
        }
      })
      .then((out) => {
        if (draft && out.recorded && !out.replayed && draft.id === body.id)
          notices.remove(draft.next.source)
        if (drafts.get(key) === draft && draft?.id === body.id) drafts.delete(key)
        return start === generation ? out : unauthorized()
      })
  }
  // A private reply may still be waiting for a typing receipt when the member removes a source.
  // The portal serializes current() plus dispatch with browser changes, then checks live() at egress.
  const snapshot = async (active) => {
    const g = generation
    const unusable = { rows: [], current: async () => false, live: () => false }
    if (now() >= expires || !(await active()) || g !== generation) return unusable
    const { rows, version } = await get()
    const deadline = Math.min(expires, ...rows.map((row) => row.until))
    const live = () => g === generation && now() < deadline
    if (!live() || !(await active()) || !live()) return unusable
    return {
      rows: rows.map(present),
      live,
      current: async () => {
        if (!live() || !(await active()) || !live()) return false
        const next = await get()
        return next.version === version && live()
      },
    }
  }
  const read = async (active) => (await snapshot(active)).rows
  return {
    handle,
    read,
    snapshot,
    async sweep() {
      prune()
      await get()
    },
    plan: async (active) => planText(await read(active)),
    takeCheck: (source, requestedAt) => notices.take(source, requestedAt),
    endSession: (session) => {
      const key = binding('session|' + session)
      drafts.delete(key)
      notices.endSession(key)
    },
    async clear() {
      generation++
      drafts.clear()
      notices.clear()
      await store.removeAll()
    },
    invalidate() {
      generation++
      drafts.clear()
      notices.clear()
    },
  }
}
