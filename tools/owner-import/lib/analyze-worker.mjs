import { examine } from './archives.mjs'
const known = new Set([
  'choice',
  'zone',
  'format',
  'limit',
  'largeRecord',
  'coverage',
  'frequency',
  'zip',
  'encrypted',
  'noMessages',
  'missing',
])
self.onmessage = async (e) => {
  const { files, source, zone, weeks, minutes, days, daypart } = e.data || {}
  try {
    const summary = await examine(files, {
      source,
      zone,
      weeks,
      minutes,
      days,
      daypart,
      now: Date.now(),
      progress: (n) => self.postMessage({ progress: n }),
    })
    self.postMessage({ summary })
  } catch (error) {
    self.postMessage({ error: known.has(error?.message) ? error.message : 'format' })
  } finally {
    self.close()
  }
}
