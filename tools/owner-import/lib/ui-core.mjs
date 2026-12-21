import { calendarOptions } from './times.mjs'
import { emptyResultCode, explanations } from './empty-results.mjs'
import {
  allowed,
  calendarSource,
  chatSource,
  describeWindow,
  label,
  sourceNames,
  sourceValid,
  validateZone,
} from './catalog.mjs'

export const by = (id) => document.getElementById(id)
export function element(tag, options = {}, ...parts) {
  const item = document.createElement(tag)
  for (const [key, value] of Object.entries(options)) {
    if (key === 'class') item.className = value
    else if (key === 'on') item.addEventListener('click', value)
    else if (key === 'hidden') item.hidden = !!value
    else item.setAttribute(key, value)
  }
  item.append(...parts.filter((x) => x !== null && x !== undefined))
  return item
}
export const small = (t) => element('small', {}, t)
export const body = (t) => element('p', {}, t)
export const heading = (t) => element('h2', {}, t)
export const card = (...args) => element('div', { class: 'card stack' }, ...args)
export const bar = (...args) => element('div', { class: 'actions' }, ...args)
export function link(text, href, cls = '') {
  const external = href.startsWith('https://')
  return element(
    'a',
    { href, class: cls, ...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {}) },
    text,
  )
}
export const explain = (name, ...children) =>
  element('details', {}, element('summary', {}, name), ...children)
export function select(name, options) {
  const el = element('select', { id: name })
  for (const [value, title] of options) el.append(element('option', { value }, title))
  return el
}
export const field = (name, control) =>
  element('label', { class: 'field', for: control.id }, name, control)
export function zoneSelect() {
  const detected = Intl.DateTimeFormat().resolvedOptions().timeZone
  const all = Intl.supportedValuesOf?.('timeZone') ?? []
  const names = [...new Set([detected, 'UTC', ...all])].filter((x) => typeof x === 'string' && x)
  return select(
    'zone',
    names.map((x) => [x, x.replaceAll('_', ' ')]),
  )
}
export function calendarControls() {
  const zone = zoneSelect()
  const captions = {
    all: 'Every day',
    weekdays: 'Weekdays',
    weekends: 'Weekends',
    any: 'Any time from 8 am to 9 pm',
    morning: 'Morning, 8 am to noon',
    afternoon: 'Afternoon, noon to 5 pm',
    evening: 'Evening, 5 to 9 pm',
  }
  const controls = Object.fromEntries(
    Object.entries(calendarOptions).map(([key, values]) => [
      key,
      select(
        key,
        values.map((x) => [String(x), captions[x] ?? x + ' ' + key]),
      ),
    ]),
  )
  return {
    fields: [
      field('Suggest times in', zone),
      field('Look ahead', controls.weeks),
      field('Time needed', controls.minutes),
      field('Days to check', controls.days),
      field('Time of day', controls.daypart),
    ],
    read: () => ({
      zone: zone.value,
      weeks: Number(controls.weeks.value),
      minutes: Number(controls.minutes.value),
      days: controls.days.value,
      daypart: controls.daypart.value,
    }),
  }
}
export const formatTime = (t) =>
  new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(t)
export const count = (v, s, p = s + 's') => v.toLocaleString() + ' ' + (v === 1 ? s : p)
const describe = (x) => x.words.join(' · ') + (x.zone ? ' (' + x.zone.replaceAll('_', ' ') + ')' : '')
const messages = {
  labels:
    'Choose up to four exact labels from the list. Leave out the conversation and any explanations.',
  verify: 'Your phone session ended. Verify again to continue.',
  stale: 'This review has expired or changed. Check saved choices before starting again.',
  invalid: 'These choices couldn’t be verified. Start a new review.',
  coverage: 'There’s incomplete time information. Try a current calendar with its full time zone.',
  zone: 'That time zone wasn’t recognized or has an ambiguous time. Choose another calendar or use Google Calendar.',
  cancelled: 'Canceled. Nothing from this attempt was added.',
  frequency:
    'This export repeats events more often than once a day. Try connecting Google Calendar directly.',
  limit: 'This selection is too large to check safely. Choose fewer or smaller files.',
  largeRecord:
    'A conversation or line in this export is too large. Try a smaller export or a labeled transcript.',
  noMessages:
    'No supported user messages or subjects were found. Check the export or try a labeled transcript.',
  zip: 'This ZIP is incomplete or unsupported. Unzip it on your device and choose the relevant files.',
  encrypted: 'This archive is locked. Unlock it on your device first.',
  missing: 'No supported files for this source were found inside the ZIP. Check the type and try again.',
  format: 'This format couldn’t be read. Check the file type or try a fresh export.',
  popup: 'Allow pop-ups for this site and try again.',
  denied: 'Google access was declined. You can try again or use an export.',
  scope:
    'The permissions returned by Google didn’t match this request. Check what you allowed and try again.',
  account:
    'Google returned a different account. Choose the same one or clear this session and start again.',
  identity: 'Choose a Google account with a verified email first.',
  timeout: 'The request timed out. Try a smaller selection or start again.',
  auth: 'Google couldn’t confirm that account. Use the Google account invited to this private test.',
  provider: 'Google couldn’t complete the preview. Try again or choose a file from your device.',
  registration:
    'Google sign-in isn’t available in this browser right now. Try reloading, opening in Safari or using a file.',
  permission: 'Google didn’t allow that request. Check the selected account, access and test invitation.',
  rate: 'There have been too many requests. Give it a minute before trying again.',
  expired: 'That session is no longer active. Reload and sign in again.',
  revocation:
    'The local session was cleared. Check Google Account connections to finish removing access.',
  choice: 'Choose a supported option before continuing.',
  connection: 'This test could not confirm the result. Check saved choices before retrying.',
}
async function request(endpoint, body) {
  const post = body !== undefined
  const r = await fetch('/connect/' + endpoint, {
    method: post ? 'POST' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    ...(post
      ? {
          headers: { 'Content-Type': 'application/json', 'X-Staging-Action': 'member' },
          body: JSON.stringify(body),
        }
      : {}),
  })
  const result = await r.json().catch(() => ({}))
  if (!r.ok || result.error)
    throw Error(
      Object.hasOwn(messages, result.error) ? result.error : r.status === 403 ? 'verify' : 'connection',
    )
  return result
}
export const stillVerified = async () => {
  try {
    return (await request('status')).verified === true
  } catch {
    return false
  }
}
const send = (body) => request('picks', body)
export function interfaceFor({ start, reset = () => {}, always = () => {} }) {
  const content = by('content'),
    busy = by('busy'),
    cancel = by('cancelWork'),
    progress = by('progress')
  let pending = false,
    closed = false,
    book,
    activeCancel,
    epoch = 0,
    timeout
  const snapshot = () => book
  by('saved').addEventListener('click', (ev) => {
    if (location.pathname === '/connect/imports' && location.hash === '#manage') {
      ev.preventDefault()
      void run(manage)
    }
  })
  function notice(text = '', bad = false) {
    if (closed) return
    by('notice').textContent = text
    by('notice').classList.toggle('problem', bad)
    if (bad) by('notice').focus()
  }
  function show(title, desc, ...nodes) {
    if (closed) return
    clearTimeout(timeout)
    by('title').textContent = title
    document.title = title + ' · The Network'
    by('desc').textContent = desc
    content.replaceChildren(...nodes.filter(Boolean))
    notice()
    by('title').focus({ preventScroll: true })
    scrollTo(0, 0)
  }
  function working(text, cancelAction) {
    activeCancel = cancelAction
    by('working').textContent = text
    progress.removeAttribute('value')
    busy.hidden = false
    cancel.hidden = !cancelAction
    content.hidden = true
    by('account').hidden = true
  }
  function meter(n) {
    progress.value = Math.max(0, Math.min(100, n))
  }
  cancel.addEventListener('click', () => {
    cancel.hidden = true
    activeCancel?.()
  })
  // Revoke the visible page too, including when a STOP arrives through iMessage.
  let checking = false
  const watchdog = setInterval(checkMembership, 30000)
  addEventListener('focus', checkMembership)
  document.addEventListener('visibilitychange', checkMembership)
  async function checkMembership() {
    if (closed || checking || !book) return
    checking = true
    try {
      if (!(await stillVerified())) lock()
    } finally {
      checking = false
    }
  }
  function lock() {
    if (closed) return
    activeCancel?.()
    reset()
    book = undefined
    clearInterval(watchdog)
    clearTimeout(timeout)
    busy.hidden = true
    content.hidden = false
    content.inert = false
    by('logout').hidden = true
    by('account').replaceChildren()
    by('account').hidden = true
    by('state').textContent = 'Private test'
    const again = element(
      'button',
      { type: 'button', class: 'primary', on: () => location.reload() },
      'Verify this browser',
    )
    show('Verify your phone again', 'The session ended. Start again in this browser.', again)
    closed = true
    epoch++
  }
  async function run(action) {
    if (closed || pending) return
    pending = true
    const mark = epoch
    notice()
    content.inert = true
    by('account').inert = true
    by('logout').disabled = true
    try {
      await action()
    } catch (e) {
      if (mark !== epoch || closed) return
      const why = e?.message
      if (why === 'verify' || why === 'expired') {
        lock()
      } else if (['googleExpired', 'permission', 'account', 'identity'].includes(why)) {
        reset()
        await start()
        notice(
          why === 'googleExpired'
            ? 'Google access expired. Choose your Google account again.'
            : messages[why],
          true,
        )
      } else if (why === 'stale') {
        show(
          'Review expired',
          messages.stale,
          link('See saved choices', '/connect/imports#manage', 'button primary'),
          button('Start over', 'restart', () => location.reload()),
        )
      } else notice(Object.hasOwn(messages, why) ? messages[why] : messages.connection, true)
    } finally {
      activeCancel = null
      pending = false
      if (mark === epoch && !closed) {
        busy.hidden = true
        content.hidden = false
        content.inert = false
        by('account').inert = false
        by('logout').disabled = false
        always()
      }
    }
  }
  function button(text, id, action, cls = '') {
    return element('button', { type: 'button', id, class: cls, on: () => run(action) }, text)
  }
  async function refresh() {
    const received = await send({ action: 'list' })
    if (closed) throw Error('verify')
    book = received
    return book
  }
  function policy(row) {
    return small(
      'Until ' + formatTime(row.until) + (row.zone ? ' · ' + row.zone.replaceAll('_', ' ') : ''),
    )
  }
  function details(row) {
    return card(
      heading(row.name),
      element('ul', {}, ...row.words.map((x) => element('li', {}, x))),
      policy(row),
    )
  }
  function review(draft, edit) {
    const remove = draft.removing
    const discard = async () => {
      await send({ action: 'discard', id: draft.id })
      if (remove) await manage()
      else
        show(
          'Discarded',
          'Your saved choices are unchanged.',
          button('Start again', 'again', begin, 'primary'),
          link('Back to options', '/connect', 'button'),
        )
    }
    const approve = async () => {
      working(remove ? 'Removing choices…' : 'Checking the saved result…')
      let result
      try {
        result = await send({ action: 'confirm', id: draft.id })
        await refresh()
      } catch (e) {
        if (['stale', 'verify'].includes(e.message)) throw e
        show(
          'Check your saved choices',
          'The result couldn’t be confirmed. Check before you retry.',
          button('Check saved choices', 'refresh', manage, 'primary'),
        )
        return
      }
      const row = book.rows.find((v) => v.source === draft.source)
      if (
        !result.recorded ||
        result.version !== book.version ||
        (remove
          ? !!row
          : !row ||
            row.until !== draft.until ||
            row.zone !== draft.zone ||
            JSON.stringify(row.choices) !== JSON.stringify(draft.choices))
      )
        throw Error('stale')
      if (remove) {
        show(
          'Choices removed',
          draft.name +
            ' will no longer shape your private plans. Google permissions are managed separately.',
          button('See saved choices', 'viewSaved', manage, 'primary'),
          link('All options', '/connect', 'button'),
        )
        return
      }
      show(
        'Saved for your plans',
        'Text PLAN FOR ME in your private Eliza thread to try it. MY PREFERENCES shows the choices you saved.',
        details(row),
        link('Add another source', '/connect', 'button primary'),
        button('Manage saved choices', 'viewSaved', manage),
      )
    }
    show(
      remove ? 'Remove these choices?' : 'Review your choices',
      remove
        ? 'This clears these suggestions from your private test profile. Other sources and Google access stay as they are.'
        : 'Eliza can use just these choices for your own plans in this test. They won’t start introductions or book anything.',
      details(draft),
      draft.previous && card(heading('This replaces'), body(describe(draft.previous))),
      small('This review expires at ' + formatTime(draft.validUntil) + '.'),
      button(
        remove ? 'Remove these choices' : 'Save these choices',
        'approve',
        approve,
        remove ? 'danger' : 'primary',
      ),
      bar(
        edit
          ? button('Edit', 'edit', async () => {
              await send({ action: 'discard', id: draft.id })
              edit()
            })
          : null,
        button(remove ? 'Keep choices' : 'Discard', 'discard', discard),
      ),
    )
    timeout = setTimeout(
      () => {
        if (!pending && by('approve')) {
          by('approve').disabled = true
          notice('This review has expired. Check your saved choices.', true)
        }
      },
      Math.max(0, draft.validUntil - Date.now() + 100),
    )
  }
  async function manage() {
    working('Checking saved choices…')
    await refresh()
    const rows = book.rows.map((row) => {
      const block = details(row)
      block.append(
        button(
          'Remove ' + row.name,
          'remove-' + row.source,
          async () => {
            review(await send({ action: 'forget', source: row.source, version: book.version }))
          },
          'flat danger',
        ),
      )
      return block
    })
    const hasDirect = book.google
    show(
      'Saved choices',
      rows.length
        ? 'These help Eliza suggest plans in your private test. You can remove each source separately.'
        : 'You haven’t saved any imported choices here. Your other profile details stay separate.',
      ...rows,
      link('Add a source', '/connect', 'button primary'),
      hasDirect && link('Manage Google access ↗', 'https://myaccount.google.com/connections', 'button'),
    )
  }
  let sharedId = null
  async function cancelCheck() {
    if (!sharedId) return false
    const id = sharedId
    const canceled = await send({ action: 'cancelCheck', id })
    if (sharedId === id) sharedId = null
    return canceled.discarded
  }
  async function anotherCheck(startAgain) {
    await cancelCheck()
    return startAgain()
  }
  function explainByText(summary) {
    const code = emptyResultCode(summary)
    if (!code) return null
    const { source, text } = explanations[code]
    const prompt = 'What did you learn from my ' + (source === 'calendar' ? 'calendar' : 'Gmail') + '?'
    const panel = card(
      heading('Ask Eliza about this check'),
      body(text),
      small(
        'Share only this explanation for one reply in your private thread. It expires in five minutes or when you sign out. Nothing is added to your profile.',
      ),
      button('Share for one reply', 'shareCheck', async () => {
        const result = await send({ action: 'shareCheck', code })
        if (result.source !== source || result.text !== text || !result.id) throw Error('connection')
        sharedId = result.id
        const cancel = button('Cancel sharing', 'cancelCheck', async () => {
          const canceled = await cancelCheck()
          panel.replaceChildren(body(canceled ? 'Sharing canceled.' : 'This reply is no longer pending.'))
        })
        panel.replaceChildren(
          heading('Text Eliza on your private line'),
          body(prompt),
          small(
            'Available once until ' +
              formatTime(result.until) +
              '. Starting another check here or changing accounts cancels it.',
          ),
          cancel,
        )
      }),
    )
    return panel
  }
  function suggest(summary, again, restored = [], retention = 'short') {
    const { source, items, zone } = summary
    const calendar = calendarSource(source),
      chats = chatSource(source)
    if (
      !sourceValid(source) ||
      (calendar && !validateZone(zone)) ||
      !Array.isArray(items) ||
      items.some((x) => !allowed(source, x.code))
    )
      throw Error('format')
    const assistant = source === 'assistant'
    const max = calendar ? 7 : assistant ? 4 : 12
    const total = calendar
      ? count(summary.examined, 'busy period')
      : chats
        ? count(summary.examined, 'user message')
        : count(summary.examined, 'subject line')
    const how = assistant
      ? 'Your assistant proposed these topics. Keep only those you want Eliza to use in your private plans.'
      : calendar
        ? 'Looked at ' +
          total +
          ' over ' +
          summary.weeks +
          ' weeks in ' +
          zone.replaceAll('_', ' ') +
          '. These times had a gap of at least ' +
          summary.minutes +
          ' minutes in ' +
          summary.required +
          ' or more weeks.' +
          (summary.sparse
            ? ' Fewer than half the weeks had any events. Check these suggestions carefully.'
            : '')
        : chats
          ? 'Checked ' +
            total +
            ' from ' +
            count(summary.groups, 'conversation') +
            '. These are suggestions based on your words.'
          : 'Checked ' +
            total +
            '. ' +
            (summary.limited ? 'There are more messages beyond your selection. ' : '') +
            'Keep only your own interests.'
    if (source === 'gmail' && summary.messages === 0) {
      const folder = {
        STARRED: 'Starred',
        INBOX: 'Inbox',
        SENT: 'Sent',
        COMBINED: 'Inbox, Starred or Sent',
      }[summary.mailbox]
      show(
        'No messages in ' + folder,
        'Google connected successfully. There are no messages to check in your selection. Nothing was saved.',
        button('Try another folder', 'again', () => anotherCheck(again), 'primary'),
        explainByText(summary),
        link('Use your assistant instead', '/connect#agent', 'button'),
      )
      return
    }
    if (!items.length) {
      show(
        'No suggestions this time',
        calendar
          ? summary.empty
            ? 'No busy periods were found for the next ' +
              summary.weeks +
              ' weeks. We won’t assume you’re free.'
            : 'No ' +
              summary.minutes +
              '-minute opening fit your selection in at least ' +
              summary.required +
              ' of ' +
              summary.weeks +
              ' weeks.'
          : 'Checked ' +
              total +
              ' without finding a supported interest or goal. ' +
              (summary.limited ? 'You can check more messages or choose a different folder. ' : '') +
              'No choices were saved.',
        button('Try a different selection', 'again', () => anotherCheck(again), 'primary'),
        explainByText(summary),
        link('Choose by hand', '/connect#' + (calendar ? 'calendar' : 'agent'), 'button'),
      )
      return
    }
    const checks = element('fieldset', { id: 'suggestions', 'aria-label': 'Suggestions' })
    const boxes = []
    for (const { code, count: n } of items) {
      const box = element('input', { type: 'checkbox', value: code, name: 'option' })
      box.checked = restored.includes(code)
      const subtitle = assistant
        ? 'Suggested by your assistant'
        : calendar
          ? n + ' of ' + summary.weeks + ' weeks'
          : count(n, chats ? 'conversation' : 'subject')
      checks.append(
        element(
          'label',
          {},
          box,
          element('span', {}, calendar ? describeWindow(code) : label(code), small(subtitle)),
        ),
      )
      boxes.push(box)
    }
    const duration = select('duration', [
      ['short', '30 minutes'],
      ['pilot', 'Until this test ends · ' + formatTime(book.expires)],
    ])
    duration.value = retention
    const selected = () => boxes.filter((x) => x.checked).map((x) => x.value)
    const preview = button(
      'Review choices',
      'preview',
      async () => {
        const choices = selected()
        if (!choices.length || choices.length > max) throw Error('choice')
        const draft = await send({
          action: 'preview',
          source,
          choices,
          zone: calendar ? zone : null,
          retention: duration.value,
          version: book.version,
        })
        review(draft, () => suggest(summary, again, choices, duration.value))
      },
      'primary',
    )
    const update = () => {
      const n = selected().length
      preview.textContent = n ? 'Review ' + count(n, 'choice') : 'Review choices'
      preview.disabled = !n || n > max
      for (const box of boxes) box.disabled = !box.checked && n >= max
    }
    checks.addEventListener('change', update)
    update()
    show(
      calendar ? 'When works for you?' : 'What feels like you?',
      how,
      small(
        (chats ? summary.formats.join(', ') : sourceNames[source]) +
          (summary.files ? ' · ' + count(summary.files, 'supported file') : '') +
          ' · Pick up to ' +
          max +
          '.',
      ),
      checks,
      field('Keep these choices for', duration),
      small(
        'Review shares just your selected labels and source' +
          (calendar ? ' with the time zone' : '') +
          ' for a five-minute preview. You decide whether to save.',
      ),
      preview,
      button(assistant ? 'Edit topic list' : 'Start over', 'again', () => anotherCheck(again)),
    )
  }
  async function begin() {
    working('Checking your phone session…')
    await refresh()
    await start()
  }
  by('logout').addEventListener('click', () =>
    run(async () => {
      reset()
      working('Signing out…')
      try {
        await request('logout', {})
      } catch {
        show(
          'Sign-out not confirmed',
          'Try again or close this browser.',
          link('Back to options', '/connect', 'button'),
        )
        return
      }
      location.replace('/connect')
    }),
  )
  addEventListener('pagehide', () => {
    clearInterval(watchdog)
    closed = true
    epoch++
    clearTimeout(timeout)
    activeCancel?.()
    reset()
    content.replaceChildren()
    by('account').replaceChildren()
    by('notice').textContent = ''
    book = undefined
  })
  addEventListener('pageshow', (e) => {
    if (e.persisted) location.reload()
  })
  addEventListener('hashchange', () => location.reload())
  return {
    cancelCheck,
    show,
    notice,
    manage,
    suggest,
    working,
    meter,
    button,
    snapshot,
    open: () => run(begin),
  }
}
