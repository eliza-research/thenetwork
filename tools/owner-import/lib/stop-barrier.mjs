// A STOP fences drafts immediately. Each independent erasure is safe to run more than once.
// Compare the durable carrier watermark too, in case the process died before writing a local marker.
export function createStopBarrier({ load, store, invalidate, drain, clear, revoke, report = () => {} }) {
  let generation = 0,
    pending = 0,
    running = false,
    latest = Promise.resolve(true)
  const valid = (ts) => Number.isSafeInteger(ts) && ts > 0
  const mark = (status, at) => JSON.stringify({ status, at })
  const settled = () => latest
  function stop(at) {
    if (!valid(at)) throw Error('stop')
    const id = ++generation
    pending = Math.max(at, pending)
    const timestamp = pending
    invalidate()
    const idle = drain()
    running = true
    latest = latest
      .then(async () => {
        let persisted = false,
          removed = false,
          revoked = false
        // Do not let a storage outage prevent an independent permission revocation.
        try {
          await store(mark('pending', timestamp))
          persisted = true
        } catch {}
        await idle
        const [a, b] = await Promise.allSettled([
          Promise.resolve().then(clear),
          Promise.resolve().then(revoke),
        ])
        removed = a.status === 'fulfilled'
        revoked = b.status === 'fulfilled'
        let complete = false
        if (removed && revoked) {
          try {
            await store(mark('complete', timestamp))
            complete = true
          } catch {}
        }
        if (id === generation && complete) pending = 0
        report({
          paused: true,
          pilotGrantsRevoked: revoked ? Number(b.value) : null,
          choicesCleared: removed,
          cleanupPending: !complete,
          markerPersisted: persisted || complete,
        })
        return complete && id === generation
      })
      .catch(() => false)
      .finally(() => {
        if (id === generation) running = false
      })
    return latest
  }
  async function recover(stopAt, paused) {
    if (stopAt !== 0 && !valid(stopAt)) throw Error('stop')
    if (paused && !stopAt) throw Error('stop')
    const before = generation
    const raw = await load()
    if (before !== generation) return latest
    const row = raw ? JSON.parse(raw) : null
    if (row && (!valid(row.at) || !['pending', 'complete'].includes(row.status))) throw Error('stop')
    if (pending || paused || row?.status === 'pending' || stopAt > (row?.at || 0))
      return stop(Math.max(stopAt, pending, row?.at || 0))
    return true
  }
  const retry = () => (pending ? (running ? latest : stop(pending)) : Promise.resolve(true))
  return { stop, recover, retry, settled, blocked: () => pending !== 0 }
}
