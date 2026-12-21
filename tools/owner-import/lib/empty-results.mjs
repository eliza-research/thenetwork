// The browser can offer a limited, prewritten explanation. This is never a provider attestation,
// calendar availability, an agent grant or a persistent preference.
export const explanations = Object.freeze({
  calendarBlank: {
    source: 'calendar',
    text: 'Your browser found no busy periods on the primary calendar in the dates you checked. I won’t assume you’re free.',
  },
  calendarIrregular: {
    source: 'calendar',
    text: 'Your browser found no recurring opening that fit the times and duration you checked.',
  },
  mailUnused: {
    source: 'gmail',
    text: 'Your browser found no messages in the Gmail selection you checked.',
  },
  mailNoMatch: {
    source: 'gmail',
    text: 'The Gmail subjects you checked didn’t suggest an interest to save.',
  },
})
export function emptyResultCode(summary) {
  if (!summary || !Array.isArray(summary.items) || summary.items.length) return null
  if (summary.source === 'calendar') return summary.empty ? 'calendarBlank' : 'calendarIrregular'
  if (summary.source === 'gmail') return summary.messages === 0 ? 'mailUnused' : 'mailNoMatch'
  return null
}
export function emptyResultStore({ now, expires, random }) {
  const pending = new Map()
  const sweep = () => {
    for (const [s, item] of pending) if (now() >= item.until) pending.delete(s)
  }
  function offer(key, code, sessionExpiry) {
    if (
      !key ||
      typeof code !== 'string' ||
      !Object.hasOwn(explanations, code) ||
      !Number.isSafeInteger(sessionExpiry)
    )
      return { error: 'invalid' }
    const start = now()
    const until = Math.min(start + 300000, sessionExpiry, expires)
    if (now() >= until) return { error: 'verify' }
    const { source, text } = explanations[code]
    const id = random()
    pending.set(source, { key, code, id, start, until })
    return { id, source, text, until }
  }
  function discard(key, id) {
    for (const [source, item] of pending) {
      if (item.key === key && item.id === id) {
        pending.delete(source)
        return { discarded: true }
      }
    }
    return { discarded: false }
  }
  function take(source, requestedAt) {
    sweep()
    const item = pending.get(source)
    if (
      !item ||
      !Number.isSafeInteger(requestedAt) ||
      requestedAt <= item.start ||
      requestedAt >= item.until
    )
      return null
    pending.delete(source)
    return { text: explanations[item.code].text, until: item.until }
  }
  function endSession(key) {
    for (const [source, item] of pending) if (item.key === key) pending.delete(source)
  }
  return {
    offer,
    discard,
    take,
    endSession,
    sweep,
    remove: (source) => pending.delete(source),
    clear: () => pending.clear(),
  }
}
