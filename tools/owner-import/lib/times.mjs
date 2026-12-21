import { days, dayparts, validateZone } from './catalog.mjs'
const formats = new Map()
const DAY = 86400000
const MINUTE = 60000
export function zonedParts(epoch, zone) {
  let f = formats.get(zone)
  if (!f) {
    if (!validateZone(zone)) throw Error('zone')
    if (formats.size > 80) throw Error('limit')
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      month: '2-digit',
      day: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formats.set(zone, f)
  }
  return Object.fromEntries(
    f
      .formatToParts(epoch)
      .filter((x) => x.type !== 'literal')
      .map((x) => [x.type, Number(x.value)]),
  )
}
const localStamp = (t) => Date.UTC(t.year, t.month - 1, t.day, t.hour || 0, t.minute || 0, t.second || 0)
export function zonedInstant(fields, zone) {
  const target = localStamp(fields)
  if (zone === 'UTC') return target
  let attempt = target
  for (let i = 0; i < 4; i++) {
    const d = target - localStamp(zonedParts(attempt, zone))
    if (!d) return attempt
    attempt += d
  }
  throw Error('zone')
}
function midnight(date, zone, hour = 0) {
  return zonedInstant(
    { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour },
    zone,
  )
}
export const calendarOptions = Object.freeze({
  weeks: [4, 8, 12],
  minutes: [90, 60, 120],
  days: ['all', 'weekdays', 'weekends'],
  daypart: ['any', ...Object.keys(dayparts)],
})
export function period(zone, now, options = {}) {
  const choices = {}
  for (const [key, permitted] of Object.entries(calendarOptions)) {
    const value = options[key] === undefined ? permitted[0] : options[key]
    if (!permitted.includes(value)) throw Error('choice')
    choices[key] = value
  }
  if (!Number.isSafeInteger(now) || !validateZone(zone)) throw Error('zone')
  const { year, month, day } = zonedParts(now, zone)
  const first = Date.UTC(year, month - 1, day) + DAY
  const start = midnight(new Date(first), zone),
    end = midnight(new Date(first + 7 * choices.weeks * DAY), zone)
  return { zone, first, start, end, ...choices }
}
function parseISO(x) {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(x))
    throw Error('coverage')
  const result = Date.parse(x)
  if (!Number.isSafeInteger(result)) throw Error('coverage')
  return result
}
export function fromFreeBusy(result, range) {
  if (
    !result ||
    typeof result !== 'object' ||
    result.error ||
    parseISO(result.timeMin) > range.start ||
    parseISO(result.timeMax) < range.end
  )
    throw Error('coverage')
  const calendars = result.calendars
  if (!calendars || typeof calendars !== 'object' || Object.keys(calendars).length !== 1)
    throw Error('coverage')
  const view = Object.values(calendars)[0]
  if (view?.errors?.length || !Array.isArray(view?.busy)) throw Error('coverage')
  return summarizeBusy(
    view.busy.map((i) => [parseISO(i?.start), parseISO(i?.end)]),
    range,
  )
}
export function summarizeBusy(periods, range) {
  if (!Array.isArray(periods) || periods.length > 60000) throw Error('limit')
  const { start, end, first, zone, weeks, minutes, days: daySet, daypart } = range
  const required = Math.ceil(weeks * 0.75)
  const busy = []
  let examined = 0
  for (const [a, b] of periods.sort((x, y) => x[0] - y[0])) {
    if (!Number.isFinite(a) || !Number.isFinite(b) || a >= b) throw Error('coverage')
    if (a >= end || b <= start) continue
    examined++
    const last = busy.at(-1)
    if (last && last[1] >= a) last[1] = Math.max(last[1], b)
    else busy.push([a, b])
  }
  const coverage = { examined, zone, weeks, minutes, required, empty: !busy.length }
  if (!busy.length) return { items: [], ...coverage, sparse: true }
  let activeWeeks = 0
  for (let i = 0; i < weeks; i++) {
    const left = midnight(new Date(first + i * 7 * DAY), zone)
    const right = midnight(new Date(first + (i + 1) * 7 * DAY), zone)
    if (busy.some(([a, b]) => a < right && b > left)) activeWeeks++
  }
  const results = new Map()
  for (let i = 0; i < weeks * 7; i++) {
    const date = new Date(first + i * DAY)
    const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6
    if (daySet !== 'all' && (daySet === 'weekends') !== weekend) continue
    for (const [part, [h1, h2]] of Object.entries(dayparts)) {
      if (daypart !== 'any' && daypart !== part) continue
      const code = days[date.getUTCDay()] + ':' + part
      const left = midnight(date, zone, h1),
        right = midnight(date, zone, h2)
      let cursor = left,
        gap = 0
      for (const [lo, hi] of busy) {
        if (hi <= cursor) continue
        if (lo >= right) break
        gap = Math.max(gap, lo - cursor)
        cursor = Math.max(cursor, hi)
        if (cursor >= right) break
      }
      gap = Math.max(gap, right - cursor)
      if (gap >= minutes * MINUTE) results.set(code, (results.get(code) || 0) + 1)
    }
  }
  const items = [...results]
    .filter(([, n]) => n >= required)
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count)
  return { items, ...coverage, sparse: activeWeeks * 2 < weeks }
}
