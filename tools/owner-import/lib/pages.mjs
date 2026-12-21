import { readFileSync } from 'node:fs'
import { clientSyntax } from './google.mjs'
const asset = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')
const pages = new Set(['/connect/imports', '/connect/google'])
export const sourcePage = (path) => pages.has(path)
const security = (token, google) => {
  const nonce = "'nonce-" + token + "'"
  const gis = 'https://accounts.google.com/gsi/'
  return [
    "default-src 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    'script-src ' + nonce + (google ? ' ' + gis + 'client' : ''),
    'style-src ' + nonce + (google ? ' ' + gis + 'style' : ''),
    "img-src 'self' data:",
    "connect-src 'self'" +
      (google
        ? ' ' +
          gis +
          ' https://openidconnect.googleapis.com/v1/userinfo https://gmail.googleapis.com/gmail/v1/users/me/messages https://gmail.googleapis.com/gmail/v1/users/me/messages/ https://www.googleapis.com/calendar/v3/freeBusy https://oauth2.googleapis.com/revoke'
        : ''),
    google ? 'frame-src ' + gis : "worker-src 'self'",
  ].join('; ')
}
const response = (body, mime, headers = {}) =>
  new Response(body, {
    headers: {
      'content-type': mime + '; charset=utf-8',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "default-src 'none'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      ...headers,
    },
  })
export function importScreens({ shell, clientId }) {
  const initial = shell.split('</header>')[0] + '</header>'
  if (!initial.includes('=NONCE=') || !initial.includes('<main>') || initial.includes('<script'))
    throw Error('template')
  const root = initial
    .replace('</style>', () => asset('screen.css') + '</style>')
    .replace('id="state">Private test', 'id="state">Phone verified')
  const layout = asset('screen.html')
  const scripts = { google: asset('../dist/google.js'), imports: asset('../dist/imports.js') }
  const reader = asset('../dist/reader.js'),
    credits = asset('../dist/notices.txt')
  const available = typeof clientId === 'string' && clientSyntax.test(clientId)
  function render(path, nonce) {
    if (path === '/connect/reader.js') return response(reader, 'application/javascript')
    if (path === '/connect/credits') return response(credits, 'text/plain')
    if (!sourcePage(path) || !/^[a-z0-9_-]{22,86}$/i.test(nonce)) throw Error('route')
    const google = path === '/connect/google'
    const program = scripts[google ? 'google' : 'imports']
    const sdk =
      google && available
        ? '<script defer nonce="' + nonce + '" src="https://accounts.google.com/gsi/client"></script>'
        : ''
    const meta = google && available ? '<meta name="google-client" content="' + clientId + '">' : ''
    const page =
      root.replaceAll('=NONCE=', nonce).replace('</head>', meta + sdk + '</head>') +
      layout +
      '</main><script nonce="' +
      nonce +
      '">' +
      program +
      '</script></body></html>'
    return response(page, 'text/html', {
      'content-security-policy': security(nonce, google && available),
      'cross-origin-opener-policy': google ? 'same-origin-allow-popups' : 'same-origin',
    })
  }
  return { render, available }
}
