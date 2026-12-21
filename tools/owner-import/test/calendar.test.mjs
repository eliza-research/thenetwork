import test from 'node:test'
import assert from 'node:assert/strict'
import { period, zonedInstant, zonedParts, summarizeBusy, fromFreeBusy } from '../lib/times.mjs'
import { parseICalendar, calendarFile } from '../lib/ical.mjs'
import { examine } from '../lib/archives.mjs'

const zone = 'America/Los_Angeles',
  hour = 3600000
const now = Date.parse('2026-03-01T19:40:00Z')
const range = period(zone, now)
const iso = (t) => new Date(t).toISOString()
const cal = (...rows) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'X-WR-TIMEZONE:' + zone,
    ...rows.map((e, i) =>
      ['BEGIN:VEVENT', e.includes('UID:') ? '' : 'UID:ev' + i, e, 'END:VEVENT']
        .filter(Boolean)
        .join('\r\n'),
    ),
    'END:VCALENDAR',
    '',
  ].join('\r\n')
const start = 'DTSTART;TZID=' + zone + ':20260302T080000\nDTEND;TZID=' + zone + ':20260302T120000'
const every = start + '\nRRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4'
const free = (busy) => ({
  timeMin: iso(range.start),
  timeMax: iso(range.end),
  calendars: { primary: { busy } },
})
const find = (r, key) => r.items.find((x) => x.code === key)
test('four local weeks include both transitions and fractional zone offsets', () => {
  assert.equal(iso(range.start), '2026-03-02T08:00:00.000Z')
  assert.equal((range.end - range.start) / hour, 28 * 24 - 1)
  const fall = period(zone, Date.parse('2026-10-20T19:40:00Z'))
  assert.equal((fall.end - fall.start) / hour, 28 * 24 + 1)
  const asia = period('Asia/Kathmandu', now)
  assert.equal(iso(asia.start).slice(11, 16), '18:15')
  assert.equal(zonedParts(asia.start, 'Asia/Kathmandu').hour, 0)
  assert.throws(() => period('not/a/zone', now), /zone/)
  assert.throws(() => zonedInstant({ year: 2026, month: 3, day: 8, hour: 2, minute: 15 }, zone), /zone/)
})
test('recurring events stay in local wall time and hide all event details', async () => {
  const events = cal(
    every + '\nSUMMARY:secret\nDESCRIPTION:ignore me\nATTENDEE:mailto:private@example.test',
    'TRANSP:TRANSPARENT\n' + every.replaceAll('T080000', 'T130000').replaceAll('T120000', 'T170000'),
    'STATUS:CANCELLED\n' + every,
  )
  const rows = calendarFile(events, range)
  assert.equal(rows.length, 4)
  assert.deepEqual(
    rows.map((p) => iso(p[0]).slice(11, 16)),
    ['16:00', '15:00', '15:00', '15:00'],
  )
  const out = await examine([new File([events], 'main.ics')], { source: 'calendarFile', zone, now })
  assert.equal(find(out, 'Mon:morning'), undefined)
  assert.equal(find(out, 'Mon:afternoon').count, 4)
  assert.doesNotMatch(JSON.stringify(out), /2026|private|ignore me|secret|@/)
})
test('recurrence exclusions, all-day blocks, moved and cancelled events are respected', () => {
  const date = 'DTSTART;VALUE=DATE:20260303\nDTEND;VALUE=DATE:20260304'
  const changed =
    'UID:team\nRECURRENCE-ID;TZID=' +
    zone +
    ':20260309T080000\nDTSTART;TZID=' +
    zone +
    ':20260309T130000\nDTEND;TZID=' +
    zone +
    ':20260309T170000'
  const cancelled =
    'UID:team\nRECURRENCE-ID;TZID=' +
    zone +
    ':20260316T080000\nSTATUS:CANCELLED\nDTSTART;TZID=' +
    zone +
    ':20260316T080000\nDTEND;TZID=' +
    zone +
    ':20260316T120000'
  const text = cal(
    'UID:team\n' + every + '\nEXDATE;TZID=' + zone + ':20260323T080000',
    changed,
    cancelled,
    date,
  )
  const rows = calendarFile(text, range)
  assert.equal(rows.length, 3)
  const r = parseICalendar(text, range)
  for (const id of ['Mon:morning', 'Mon:afternoon', 'Tue:morning', 'Tue:afternoon', 'Tue:evening'])
    assert.equal(find(r, id)?.count, 3)
})
test('a daypart needs a contiguous 90-minute opening on three of four dates', () => {
  const first = range.start
  const rows = [
    [first + 8 * hour, first + 9 * hour],
    [first + 8.5 * hour, first + 10.5 * hour],
    [first + 24 * 7 * hour + 7 * hour, first + 24 * 7 * hour + 11 * hour],
  ]
  assert.equal(find(summarizeBusy(rows, range), 'Mon:morning').count, 3)
  rows[1][1] += 1000
  assert(!find(summarizeBusy(rows, range), 'Mon:morning'))
})
test('no busy periods never implies universal availability, failures stay closed', () => {
  assert.deepEqual(fromFreeBusy(free([]), range).items, [])
  const one = { start: iso(range.start + hour), end: iso(range.start + 3 * hour) }
  assert.equal(fromFreeBusy(free([one]), range).items.length, 21)
  for (const r of [
    null,
    { ...free([]), timeMin: iso(range.start + 1) },
    { ...free([]), timeMax: iso(range.end - 1) },
    free([{ start: 'bad', end: iso(0) }]),
    free([{ start: one.end, end: one.start }]),
    { ...free([]), calendars: { a: { errors: [{}], busy: [] } } },
    { ...free([]), calendars: { a: { busy: [] }, b: { busy: [] } } },
  ])
    assert.throws(() => fromFreeBusy(r, range), /coverage/)
  assert.throws(() => calendarFile(cal(start + '\nRRULE:FREQ=MINUTELY;COUNT=3'), range), /frequency/)
  assert.throws(() => calendarFile(cal(start.replace(zone, 'MadeUp/City')), range), /zone/)
  assert.throws(() => calendarFile(cal('SUMMARY:no time'), range), /coverage/)
})

test('UTC exclusions and cancellations without DTSTART work across a DST change', () => {
  const utcX = cal('UID:team\n' + every + '\nEXDATE:20260309T150000Z')
  const rows = calendarFile(utcX, range)
  assert.equal(rows.length, 3)
  assert(!rows.map((r) => iso(r[0])).includes('2026-03-09T15:00:00.000Z'))
  const changed = cal(
    'UID:team\n' + every,
    'UID:team\nRECURRENCE-ID:20260309T150000Z\nSTATUS:CANCELLED',
    'UID:team\nRECURRENCE-ID:20260316T150000Z\nTRANSP:TRANSPARENT',
  )
  assert.equal(calendarFile(changed, range).length, 2)
  const until = every.replace('COUNT=4', 'UNTIL=20260309T145959Z')
  assert.equal(calendarFile(cal(until), range).length, 1)
  assert.equal(calendarFile(cal(until.replace('145959Z', '150000Z')), range).length, 2)
})
test('moved recurrence overrides replace the original period exactly once', () => {
  const rows = calendarFile(
    cal(
      'UID:team\n' + every,
      'UID:team\nRECURRENCE-ID:20260309T150000Z\nDTSTART:20260309T210000Z\nDTEND:20260309T220000Z',
    ),
    range,
  )
  assert.equal(rows.length, 4)
  assert(rows.some(([a]) => iso(a) === '2026-03-09T21:00:00.000Z'))
  assert(!rows.some(([a]) => iso(a) === '2026-03-09T15:00:00.000Z'))
})

test('local date exclusions remove a timed series on that day without shifting across DST', () => {
  const rows = calendarFile(cal(every + '\nEXDATE;VALUE=DATE:20260309,20260323'), range)
  assert.deepEqual(
    rows.map(([a]) => iso(a)),
    ['2026-03-02T16:00:00.000Z', '2026-03-16T15:00:00.000Z'],
  )
})

test('calendar controls use full local weeks, recurring thresholds and selected dayparts', async () => {
  const opts = { weeks: 8, minutes: 60, days: 'weekdays', daypart: 'morning' }
  const longer = period(zone, now, opts)
  assert.equal((longer.end - longer.start) / hour, 56 * 24 - 1)
  const events = cal(start.replace('T120000', 'T110000') + '\nRRULE:FREQ=WEEKLY;COUNT=8')
  const checked = await examine([new File([events], 'plans.ics')], {
    source: 'calendarFile',
    zone,
    now,
    ...opts,
  })
  assert.equal(checked.weeks, 8)
  assert.equal(checked.required, 6)
  assert.equal(checked.items.length, 5)
  assert.equal(find(checked, 'Mon:morning').count, 8)
  assert(!checked.sparse)
  assert(!find(parseICalendar(events, period(zone, now, { ...opts, minutes: 90 })), 'Mon:morning'))
  const empty = summarizeBusy([], longer)
  assert(empty.empty && !empty.items.length && empty.weeks === 8)
  for (const bad of [{ weeks: 0 }, { weeks: 52 }, { minutes: 0 }, { days: 'bad' }, { daypart: 'night' }])
    assert.throws(() => period(zone, now, bad), /choice/)
})
