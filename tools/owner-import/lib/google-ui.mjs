import {
  interfaceFor,
  by,
  body,
  card,
  heading,
  small,
  select,
  field,
  element,
  link,
  explain,
  calendarControls,
  stillVerified,
  bar,
} from './ui-core.mjs'
import { googleSession, clientSyntax, mailboxNames, sampleLimits } from './google.mjs'
const clientId = document.querySelector('meta[name="google-client"]')?.content
const calendar = location.hash === '#calendar'
const source = calendar ? 'calendar' : 'gmail'
const name = calendar ? 'Google Calendar' : 'Gmail'
const accountLink = 'https://myaccount.google.com/connections'
let account, service
const alternate = () =>
  link(
    'Use a ' + (calendar ? 'calendar' : 'mail') + ' export instead',
    '/connect/imports#' + (calendar ? 'calendarFile' : 'mailFile'),
    'button',
  )
const switchLink = () =>
  link(
    calendar ? 'Try Gmail' : 'Try Google Calendar',
    '/connect/google#' + (calendar ? 'gmail' : 'calendar'),
    'button',
  )
const policy = () =>
  explain(
    'What does Google share?',
    body(
      'First, Google provides a verified email and account ID so this tab can keep your selection consistent. You can stop there. Each source asks separately.',
    ),
    body(
      calendar
        ? 'Free/busy permission lets this browser check busy times on your primary calendar. This test doesn’t ask for event details or permission to edit events.'
        : 'Google grants access to mail metadata, which can include headers and labels. This test requests message IDs and Subject headers in your chosen folder. No bodies, attachments or sending permission.',
    ),
    body(
      'Your browser keeps the Google token in memory while this page is open. Each check starts only when you ask. You can reuse the same permission here for ten minutes. No background sync or model training.',
    ),
    body(
      'Removing access stops future checks. Remove any choices you saved separately in Saved choices.',
    ),
    link('Google Account connections ↗', accountLink),
  )
function reset() {
  service?.forget()
  service = undefined
  account = undefined
  by('account').hidden = true
  by('account').replaceChildren()
}
let showRevokeReminder = false
function showAccount() {
  const area = by('account')
  if (!account || !service?.active()) {
    area.hidden = true
    return
  }
  if (showRevokeReminder) {
    showRevokeReminder = false
    // Keep the current review and any pending one-time explanation intact until confirmation.
    area.replaceChildren(
      card(
        heading('Remove Google access?'),
        body(account.email),
        body(
          'This revokes Gmail and Calendar permissions for this staging app. It also cancels a pending explanation in this tab. Saved choices are separate.',
        ),
        ui.button(
          'Revoke Google access',
          'revoke',
          async () => {
            ui.working('Removing Google access…')
            const [access, sharing] = await Promise.allSettled([
              Promise.resolve().then(() => service.revoke()),
              ui.cancelCheck(),
            ])
            reset()
            const warning =
              sharing.status === 'rejected'
                ? small(
                    'Canceling the shared explanation could not be confirmed. It expires within five minutes or when you sign out.',
                  )
                : null
            if (access.status === 'rejected' || !access.value) {
              ui.show(
                'Check Google access',
                'This tab cleared the account. Google hasn’t confirmed removal. Check Google Account connections to finish.',
                warning,
                link('Check Google access ↗', accountLink, 'button primary'),
                alternate(),
              )
              return
            }
            ui.show(
              'Google access removed',
              'Google confirmed revocation. You can also remove any saved choices here.',
              warning,
              link('See saved choices', '/connect/imports#manage', 'button primary'),
              link('All options', '/connect', 'button'),
            )
          },
          'danger',
        ),
        ui.button('Keep access', 'keepAccess', () => {}),
      ),
    )
    area.hidden = false
    by('keepAccess').focus()
    return
  }
  const change = ui.button(
    'Change account',
    'changeAccount',
    async () => {
      await ui.cancelCheck()
      reset()
      start()
    },
    'flat',
  )
  const remove = ui.button(
    'Revoke Google access',
    'askRevoke',
    () => {
      showRevokeReminder = true
    },
    'flat danger',
  )
  area.replaceChildren(
    card(
      element('div', { class: 'mini' }, small('Google account in this tab'), account.email),
      element('div', { class: 'row' }, change, remove),
    ),
  )
  area.hidden = false
}
function configure() {
  const times = calendar ? calendarControls() : null
  const folder = calendar ? null : select('folder', Object.entries(mailboxNames))
  const limit = calendar
    ? null
    : select(
        'limit',
        sampleLimits.map((n) => [String(n), n + ' messages']),
      )
  const detail = calendar
    ? 'Look for openings in at least three out of four weeks on your primary calendar. Nothing gets booked.'
    : 'Choose which recent subjects to check. Bigger selections take longer. Each message counts once, even if it appears in several folders.'
  const title = calendar ? 'Find time for plans' : 'Look for your interests'
  const authorize = ui.button(
    calendar ? 'Check free time' : 'Check Gmail subjects',
    'authorize',
    async () => {
      const options = calendar
        ? { ...times.read(), now: Date.now() }
        : { mailbox: folder.value, limit: Number(limit.value) }
      ui.working('Checking ' + name + '…', () => service?.cancel())
      const results = await service.connect(source, options, ui.meter)
      ui.suggest(results, start)
    },
    'primary',
  )
  ui.show(
    title,
    detail,
    card(
      heading(calendar ? 'Primary calendar' : 'Gmail'),
      ...(calendar ? times.fields : [field('Folder', folder), field('Up to', limit)]),
      small(
        service.reusable(source)
          ? 'You can run another check in this tab with your recent permission. You may need to reconnect if that permission expires.'
          : calendar
            ? 'Google will ask for free/busy access. No event names, notes, locations or guests.'
            : 'Google will ask for metadata access. This browser requests only IDs and subjects. Spam and Trash are excluded.',
      ),
      authorize,
    ),
    small('You’ll see suggestions on this device first. Nothing is automatically saved.'),
    policy(),
    alternate(),
  )
}
function start() {
  if (account && service?.active()) return configure()
  if (!clientSyntax.test(clientId) || !ui.snapshot().google) {
    ui.show(
      'Try a file instead',
      'Google sign-in isn’t configured for this test. You can get suggestions on this device from an export.',
      alternate(),
    )
    return
  }
  const choose = ui.button(
    'Choose Google account',
    'linkGoogle',
    async () => {
      const gis = window.google?.accounts?.oauth2
      if (!gis?.initTokenClient) throw Error('registration')
      service = googleSession({ clientId, gis, canRead: stillVerified })
      ui.working('Choose your account in the Google window…', () => service?.cancel())
      account = await service.connect('account')
      configure()
    },
    'primary',
  )
  ui.show(
    'Connect ' + name,
    calendar
      ? 'Spot recurring openings without sharing event details.'
      : 'Find interests in recent subject lines without sharing your inbox.',
    card(
      heading('Choose your account'),
      body(
        'Use the account invited to Eliza Network Staging. Google shares your email and account ID with this tab first.',
      ),
      choose,
      small(
        calendar
          ? 'You’ll decide separately whether to check free time.'
          : 'You’ll decide separately whether to check Gmail metadata.',
      ),
    ),
    small('One check at a time. No background sync.'),
    policy(),
    alternate(),
    switchLink(),
  )
  if (!window.google?.accounts?.oauth2) {
    choose.disabled = true
    const update = () => {
      if (!choose.isConnected) return
      choose.disabled = false
      if (!window.google?.accounts?.oauth2)
        ui.notice('Google sign-in didn’t load. Open in Safari or try a file instead.', true)
    }
    if (document.readyState === 'complete') update()
    else {
      addEventListener('load', update, { once: true })
      setTimeout(() => {
        if (choose.disabled) update()
      }, 12000)
    }
  }
}
const ui = interfaceFor({ start, reset, always: showAccount })
void ui.open()
