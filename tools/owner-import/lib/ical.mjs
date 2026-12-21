import ICAL from 'ical.js'
import { zonedInstant, zonedParts, summarizeBusy } from './times.mjs'
import { validateZone } from './catalog.mjs'

const maxEvents = 30000
const maxRepeats = 100000
function skip(c) {
  return (
    c.getFirstPropertyValue('status')?.toUpperCase() === 'CANCELLED' ||
    c.getFirstPropertyValue('transp')?.toUpperCase() === 'TRANSPARENT'
  )
}
function instant(d, zone) {
  if (!d || !d.year || d.year < 1800 || d.year > 2300) throw Error('coverage')
  return d.zone?.tzid === 'UTC' ? d.toUnixTime() * 1000 : zonedInstant(d, zone)
}
function expandCalendar(cal, range, out, budget) {
  const sourceZone = cal.getFirstPropertyValue('x-wr-timezone') || range.zone
  const events = cal.getAllSubcomponents('vevent')
  const overrides = new Map()
  const zones = new Set()
  function zoneFor(property, fallback) {
    if (property?.getFirstValue()?.zone?.tzid === 'UTC') return 'UTC'
    const zone = property?.getParameter('tzid') || fallback
    if (!zones.has(zone)) {
      if (zones.size >= 75 || !validateZone(zone)) throw Error('zone')
      zones.add(zone)
    }
    return zone
  }
  function add(start, end, z1, z2) {
    const lo = instant(start, z1),
      hi = instant(end, z2)
    if (hi < lo) throw Error('coverage')
    if (hi > range.start && lo < range.end && lo !== hi) {
      if (out.length >= 60000) throw Error('limit')
      out.push([lo, hi])
    }
  }
  function one(ev, fallback) {
    if (skip(ev)) return
    if (!ev.hasProperty('dtstart')) throw Error('coverage')
    const event = new ICAL.Event(ev, { exceptions: [] })
    const z1 = zoneFor(ev.getFirstProperty('dtstart'), fallback)
    add(event.startDate, event.endDate, z1, zoneFor(ev.getFirstProperty('dtend'), z1))
  }
  if (events.length > maxEvents) throw Error('limit')
  for (const ev of events) {
    const recurrence = ev.getFirstProperty('recurrence-id')
    if (!recurrence) continue
    if (recurrence.getParameter('range')) throw Error('frequency')
    const key = ev.getFirstPropertyValue('uid')
    if (!key) throw Error('coverage')
    if (!overrides.has(key)) overrides.set(key, [])
    overrides.get(key).push(ev)
  }
  for (const ev of events) {
    if (ev.hasProperty('recurrence-id')) continue
    const uid = ev.getFirstPropertyValue('uid')
    const changes = overrides.get(uid) || []
    overrides.delete(uid)
    if (skip(ev)) continue
    if (!ev.hasProperty('dtstart')) throw Error('coverage')
    const z1 = zoneFor(ev.getFirstProperty('dtstart'), sourceZone)
    const z2 = zoneFor(ev.getFirstProperty('dtend'), z1)
    const excluded = new Set()
    const dates = new Set()
    const day = (d) => d.year * 10000 + d.month * 100 + d.day
    const omit = (value, zone) => {
      if (value.isDate) dates.add(day(value))
      else excluded.add(instant(value, zone))
    }
    // Compare exceptions as real instants. A cancelled instance does not need a DTSTART.
    for (const replacement of changes) {
      const key = replacement.getFirstProperty('recurrence-id')
      omit(key.getFirstValue(), zoneFor(key, z1))
      one(replacement, z1)
    }
    for (const property of ev.getAllProperties('exdate')) {
      const z = zoneFor(property, z1)
      for (const value of property.getValues()) omit(value, z)
    }
    ev.removeAllProperties('exdate')
    const event = new ICAL.Event(ev, { exceptions: [] })
    if (!event.isRecurring()) {
      if (!dates.has(day(event.startDate)) && !excluded.has(instant(event.startDate, z1)))
        add(event.startDate, event.endDate, z1, z2)
      continue
    }
    // Expand recurrence in the DTSTART wall clock, including UTC cutoffs on the other side of a DST change.
    const local = (date, zone) => {
      if (date.isDate || zone === z1) return date
      const parts = zonedParts(instant(date, zone), z1)
      return new ICAL.Time({ ...parts, isDate: false }, event.startDate.zone)
    }
    for (const property of ev.getAllProperties('rdate')) {
      const zone = zoneFor(property, z1)
      const times = property.getValues()
      if (times.some((x) => !(x instanceof ICAL.Time))) throw Error('frequency')
      property.setValues(times.map((t) => local(t, zone)))
    }
    for (const rule of ev.getAllProperties('rrule')) {
      const r = rule.getFirstValue()
      if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(r?.freq) || r.interval <= 0)
        throw Error('frequency')
      if (r.until?.zone?.tzid === 'UTC' && z1 !== 'UTC') {
        r.until = local(r.until, 'UTC')
        rule.setValue(r)
      }
    }
    const walker = event.iterator()
    const oldest = new Date(range.start).getUTCFullYear() - 2
    let time
    while ((time = walker.next())) {
      if (++budget.used > maxRepeats) throw Error('limit')
      if (time.year < oldest) continue
      const at = instant(time, z1)
      if (at >= range.end + 172800000) break
      if (dates.has(day(time)) || excluded.has(at)) continue
      const details = event.getOccurrenceDetails(time)
      add(details.startDate, details.endDate, z1, z2)
    }
  }
  for (const list of overrides.values()) for (const ev of list) one(ev, sourceZone)
}
export function calendarFile(text, range) {
  if (typeof text !== 'string' || text.length > 25000000 || !/^BEGIN:VCALENDAR\s*$/im.test(text))
    throw Error('format')
  const filtered = text
    .replace(/\r?\n[ \t]/g, '')
    .split(/\r?\n/g)
    .filter((line) =>
      /^(?:BEGIN:(?:VCALENDAR|VEVENT)|END:(?:VCALENDAR|VEVENT)|(?:VERSION|PRODID|X-WR-TIMEZONE|UID|DTSTART|DTEND|DURATION|TRANSP|STATUS|RRULE|RDATE|EXDATE|RECURRENCE-ID)[:;])/i.test(
        line,
      ),
    )
  if (filtered.length > 350000 || filtered.some((l) => l.length > 8000)) throw Error('limit')
  const trimmed = []
  let event = false
  for (const line of filtered) {
    if (/^BEGIN:VEVENT$/i.test(line)) {
      if (event) throw Error('format')
      event = true
    }
    if (event || /^(?:BEGIN:VCALENDAR|END:VCALENDAR|X-WR-TIMEZONE:|PRODID:|VERSION:)/i.test(line))
      trimmed.push(line)
    if (/^END:VEVENT$/i.test(line)) event = false
  }
  if (event) throw Error('format')
  try {
    const parsed = ICAL.parse(trimmed.join('\r\n') + '\r\n')
    const calendars = Array.isArray(parsed[0]) ? parsed : [parsed]
    const out = [],
      budget = { used: 0 }
    for (const data of calendars) {
      const cal = new ICAL.Component(data)
      if (cal.name !== 'vcalendar') throw Error('format')
      expandCalendar(cal, range, out, budget)
    }
    return out
  } catch (e) {
    throw Error(['zone', 'limit', 'frequency', 'coverage'].includes(e.message) ? e.message : 'format')
  }
}
export function parseICalendar(text, range) {
  return summarizeBusy(calendarFile(text, range), range)
}
