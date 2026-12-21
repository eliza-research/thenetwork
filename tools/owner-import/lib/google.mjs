import { CatalogSummary } from './signals.mjs'
import { decodeHeader } from './mail.mjs'
import { period, fromFreeBusy } from './times.mjs'

const scopeRoot = 'https://www.googleapis.com/auth/'
export const permission = Object.freeze({
  account: 'openid email',
  gmail: 'openid email ' + scopeRoot + 'gmail.metadata',
  calendar: 'openid email ' + scopeRoot + 'calendar.freebusy',
})
export const clientSyntax = /^[0-9]{5,20}-[a-z0-9]{12,100}\.apps\.googleusercontent\.com$/
export function validResponse(info, service, state) {
  if (
    !Object.hasOwn(permission, service) ||
    !info ||
    info.error ||
    typeof info.access_token !== 'string' ||
    info.access_token.length < 12 ||
    info.access_token.length > 8192 ||
    typeof info.token_type !== 'string' ||
    info.token_type.toLowerCase() !== 'bearer'
  )
    return false
  if (!state || info.state !== state) return false
  if (
    !Number.isFinite(Number(info.expires_in)) ||
    Number(info.expires_in) < 60 ||
    typeof info.scope !== 'string'
  )
    return false
  const expected = permission[service].split(' ')
  const scopes = new Set(
    info.scope
      .split(/\s+/)
      .filter(Boolean)
      .map((s) => (s === scopeRoot + 'userinfo.email' ? 'email' : s)),
  )
  return expected.every((s) => scopes.has(s)) && [...scopes].every((s) => expected.includes(s))
}
function oauth(gis, clientId, service, hint, signal) {
  if (!clientSyntax.test(clientId) || !Object.hasOwn(permission, service) || !gis?.initTokenClient)
    throw Error('registration')
  const state = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    let finished = false
    const complete = (result, failed) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (failed) reject(Error(failed))
      else resolve(result)
    }
    const cancel = () => complete(null, 'cancelled')
    const timer = setTimeout(() => complete(null, 'timeout'), 180000)
    if (signal.aborted) {
      cancel()
      return
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const request = gis.initTokenClient({
        client_id: clientId,
        scope: permission[service],
        include_granted_scopes: false,
        state,
        ...(hint ? { login_hint: hint, prompt: 'consent' } : { prompt: 'select_account' }),
        callback: (x) => {
          if (x?.error) {
            complete(null, x.error === 'access_denied' ? 'denied' : 'auth')
            return
          }
          if (!validResponse(x, service, state)) {
            complete(null, 'scope')
            return
          }
          complete({ token: x.access_token, seconds: Number(x.expires_in) })
        },
        error_callback: (e) => complete(null, e?.type === 'popup_failed_to_open' ? 'popup' : 'cancelled'),
      })
      request.requestAccessToken()
    } catch {
      complete(null, 'auth')
    }
  })
}
export async function readJSON(fetcher, endpoint, token, signal, init = {}) {
  const url = new URL(endpoint)
  if (
    ![
      'https://openidconnect.googleapis.com',
      'https://www.googleapis.com',
      'https://gmail.googleapis.com',
    ].includes(url.origin) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw Error('authority')
  const identity =
    url.origin === 'https://openidconnect.googleapis.com' && url.pathname === '/v1/userinfo'
  const cal = url.origin === 'https://www.googleapis.com' && url.pathname === '/calendar/v3/freeBusy'
  const mail =
    url.origin === 'https://gmail.googleapis.com' &&
    /^\/gmail\/v1\/users\/me\/messages(?:\/[A-Za-z0-9_-]{1,160})?$/.test(url.pathname)
  if (!(identity || cal || mail) || !!init.body !== cal) throw Error('authority')
  const controller = new AbortController(),
    abort = () => controller.abort()
  if (signal.aborted) throw Error('cancelled')
  signal.addEventListener('abort', abort, { once: true })
  const tid = setTimeout(abort, 18000)
  try {
    const headers = { Accept: 'application/json', Authorization: 'Bearer ' + token }
    if (cal) headers['Content-Type'] = 'application/json'
    const r = await fetcher(url.href, {
      method: cal ? 'POST' : 'GET',
      ...(cal ? { body: init.body } : {}),
      headers,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: controller.signal,
    })
    if (!r.ok) {
      try {
        await r.body?.cancel()
      } catch {}
      throw Error(
        r.status === 401
          ? 'googleExpired'
          : r.status === 403
            ? 'permission'
            : r.status === 429
              ? 'rate'
              : 'provider',
      )
    }
    if (Number(r.headers.get('content-length') || 0) > 2 * 1024 * 1024) throw Error('limit')
    const raw = await r.text()
    if (raw.length > 2 * 1024 * 1024) throw Error('limit')
    try {
      return JSON.parse(raw)
    } catch {
      throw Error('provider')
    }
  } finally {
    clearTimeout(tid)
    signal.removeEventListener('abort', abort)
  }
}
async function who(fetcher, token, signal) {
  const user = await readJSON(fetcher, 'https://openidconnect.googleapis.com/v1/userinfo', token, signal)
  if (
    !user ||
    user.email_verified !== true ||
    typeof user.email !== 'string' ||
    user.email.length > 320 ||
    !/^[^\s<>]+@[^\s<>]+$/.test(user.email) ||
    typeof user.sub !== 'string' ||
    !/^[A-Za-z0-9_-]{1,255}$/.test(user.sub)
  )
    throw Error('identity')
  return { id: user.sub, email: user.email }
}
export const mailboxNames = Object.freeze({
  INBOX: 'Inbox',
  STARRED: 'Starred',
  SENT: 'Sent',
  COMBINED: 'Inbox, Starred and Sent',
})
export const sampleLimits = Object.freeze([20, 50, 100, 250, 500, 1000])
async function mailDigest(fetcher, token, parameters, signal, progress, current) {
  const { mailbox, limit } = parameters
  if (
    typeof mailbox !== 'string' ||
    !Object.hasOwn(mailboxNames, mailbox) ||
    !sampleLimits.includes(limit)
  )
    throw Error('choice')
  const root = 'https://gmail.googleapis.com/gmail/v1/users/me/messages'
  const labels = mailbox === 'COMBINED' ? ['INBOX', 'STARRED', 'SENT'] : [mailbox]
  const queue = labels.map((label) => ({ label, seen: new Set(), cursor: null }))
  const unique = new Set()
  let pages = 0
  while (queue.length && unique.size < limit) {
    if (++pages > 60) throw Error('pagination')
    const pageSize = Math.min(100, Math.ceil((limit - unique.size) / queue.length))
    const folder = queue.shift()
    const query = new URLSearchParams({
      labelIds: folder.label,
      maxResults: String(pageSize),
      includeSpamTrash: 'false',
      fields: 'messages/id,resultSizeEstimate,nextPageToken',
    })
    if (folder.cursor) query.set('pageToken', folder.cursor)
    await current()
    const rows = await readJSON(fetcher, root + '?' + query, token, signal)
    if (signal.aborted) throw Error('cancelled')
    if (
      !rows ||
      typeof rows !== 'object' ||
      Array.isArray(rows) ||
      rows.error ||
      (rows.messages !== undefined &&
        (!Array.isArray(rows.messages) || rows.messages.length > pageSize)) ||
      (rows.resultSizeEstimate !== undefined &&
        (!Number.isSafeInteger(rows.resultSizeEstimate) || rows.resultSizeEstimate < 0))
    )
      throw Error('provider')
    for (const row of rows.messages ?? []) {
      if (typeof row?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(row.id)) throw Error('provider')
      unique.add(row.id)
    }
    const cursor = rows.nextPageToken
    if (cursor !== undefined) {
      if (
        typeof cursor !== 'string' ||
        !cursor ||
        cursor.length > 2048 ||
        /[\x00-\x20\x7f]/.test(cursor) ||
        folder.seen.has(cursor)
      )
        throw Error('provider')
      folder.cursor = cursor
      folder.seen.add(cursor)
      queue.push(folder)
    } else if (!folder.cursor && !rows.messages?.length && rows.resultSizeEstimate > 0)
      throw Error('provider')
  }
  const ids = [...unique]
  let processed = 0
  const catalog = new CatalogSummary()
  const fields = new URLSearchParams({
    format: 'metadata',
    metadataHeaders: 'Subject',
    fields: 'payload/headers',
  })
  async function readSubject(i) {
    if (signal.aborted) throw Error('cancelled')
    const row = await readJSON(fetcher, root + '/' + ids[i] + '?' + fields, token, signal)
    if (signal.aborted) throw Error('cancelled')
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      row.error ||
      (row.payload?.headers !== undefined && !Array.isArray(row.payload.headers))
    )
      throw Error('provider')
    const title = row.payload?.headers?.find((x) => String(x?.name).toLowerCase() === 'subject')?.value
    if (title !== undefined && typeof title !== 'string') throw Error('provider')
    if (title) catalog.sample(decodeHeader(title), 'm' + i, 'Gmail subjects', true)
    processed++
    progress(processed === ids.length ? 100 : Math.min(99, Math.round((processed * 100) / ids.length)))
  }
  for (let base = 0; base < ids.length; base += 4) {
    if (base % 16 === 0) await current()
    await Promise.all(ids.slice(base, base + 4).map((_, j) => readSubject(base + j)))
  }
  if (signal.aborted) throw Error('cancelled')
  return {
    source: 'gmail',
    ...catalog.finish(),
    messages: ids.length,
    mailbox,
    limited: queue.length > 0,
  }
}
async function calendarDigest(fetcher, token, parameters, signal) {
  const range = period(parameters.zone, parameters.now, parameters)
  const query = {
    timeMin: new Date(range.start).toISOString(),
    timeMax: new Date(range.end).toISOString(),
    timeZone: range.zone,
    items: [{ id: 'primary' }],
  }
  const body = await readJSON(fetcher, 'https://www.googleapis.com/calendar/v3/freeBusy', token, signal, {
    body: JSON.stringify(query),
  })
  return { source: 'calendar', ...fromFreeBusy(body, range) }
}
export function googleSession({
  clientId,
  gis,
  fetcher = fetch,
  canRead = async () => false,
  now = Date.now,
}) {
  let primary = null,
    inFlight = null,
    liveToken = null,
    activeService = null,
    validUntil = 0,
    epoch = 0
  const forget = () => {
    epoch++
    inFlight?.abort()
    inFlight = null
    primary = null
    liveToken = null
    activeService = null
    validUntil = 0
  }
  const reusable = (service) =>
    !!primary && !!liveToken && activeService === service && service !== 'account' && now() < validUntil
  async function connect(service, parameters = {}, progress = () => {}) {
    if (inFlight || !Object.hasOwn(permission, service)) throw Error('choice')
    if (service !== 'account' && !primary) throw Error('identity')
    const attempt = ++epoch,
      controller = (inFlight = new AbortController())
    const signal = controller.signal
    let end
    const current = async () => {
      if (attempt !== epoch || signal.aborted) throw Error('cancelled')
      const verified = await Promise.resolve()
        .then(canRead)
        .catch(() => false)
      if (attempt !== epoch || signal.aborted) throw Error('cancelled')
      if (!verified) throw Error('verify')
      if (now() >= end) throw Error('googleExpired')
    }
    try {
      // A second click in this tab can reuse only the same grant and account, for up to ten minutes.
      // Never refresh or read from Google without the person's explicit action.
      const grant = reusable(service) ? null : await oauth(gis, clientId, service, primary?.id, signal)
      const token = grant?.token ?? liveToken
      end = grant ? now() + Math.min(600000, (grant.seconds - 30) * 1000) : validUntil
      if (!token || now() >= end) throw Error('googleExpired')
      await current()
      const selected = await who(fetcher, token, signal)
      if (primary && selected.id !== primary.id) throw Error('account')
      await current()
      primary = selected
      liveToken = token
      activeService = service
      validUntil = end
      if (service === 'account') return { email: selected.email }
      const data =
        service === 'calendar'
          ? await calendarDigest(fetcher, token, parameters, signal)
          : await mailDigest(fetcher, token, parameters, signal, progress, current)
      await current()
      return data
    } catch (error) {
      if (signal.aborted || attempt !== epoch) throw Error('cancelled')
      if (error?.name === 'AbortError') throw Error('timeout')
      if (['googleExpired', 'permission', 'verify', 'account', 'identity'].includes(error?.message))
        forget()
      throw error
    } finally {
      controller.abort()
      if (attempt === epoch) inFlight = null
    }
  }
  function revoke() {
    if (!liveToken || inFlight) throw Error('identity')
    const previous = liveToken
    forget()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('revocation')), 15000)
      try {
        gis.revoke(previous, (value) => {
          clearTimeout(timer)
          if (value?.successful === true) resolve(true)
          else reject(Error('revocation'))
        })
      } catch {
        clearTimeout(timer)
        reject(Error('revocation'))
      }
    })
  }
  return {
    connect,
    forget,
    revoke,
    reusable,
    cancel: () => inFlight?.abort(),
    active: () => primary !== null,
  }
}
