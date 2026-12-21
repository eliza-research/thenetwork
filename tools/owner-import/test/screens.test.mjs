import { test } from 'node:test'
import assert from 'node:assert/strict'
import { importScreens, sourcePage } from '../lib/pages.mjs'
const nonce = 'A'.repeat(28)
const clientId = '11233445566-valid1234567890.apps.googleusercontent.com'
const shell =
  '<html><head><style nonce="=NONCE="></style></head><body><main><header><span id="state">Private test</span></header><p>omitted</p>'
const url = '/connect/'
test('file and provider origins stay partitioned, the worker has no network permissions', async () => {
  const view = importScreens({ shell, clientId })
  assert(view.available)
  for (const name of ['google', 'imports']) {
    const r = view.render(url + name, nonce)
    const html = await r.text()
    const csp = r.headers.get('content-security-policy')
    assert(
      html.includes('nonce="' + nonce + '"') && !html.includes('=NONCE=') && !html.includes('omitted'),
    )
    assert(
      !csp.includes('unsafe') &&
        csp.includes("default-src 'none'") &&
        csp.includes("frame-ancestors 'none'"),
    )
    assert(r.headers.get('cache-control').includes('no-store'))
    assert(!html.includes('localStorage') && !html.includes('sessionStorage'))
    if (name === 'google') {
      assert(html.includes(clientId) && html.includes('https://accounts.google.com/gsi/client'))
      assert(!html.includes('type="file"') && !html.includes('reader.js'))
      assert(csp.includes('calendar/v3/freeBusy') && !csp.includes('calendar/v3/events'))
      assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups')
    } else {
      assert(
        !html.includes(clientId) &&
          !html.includes('googleapis.com') &&
          !html.includes('accounts.google.com/gsi/client'),
      )
      assert(
        csp.includes("worker-src 'self'") &&
          csp.includes("connect-src 'self'") &&
          !csp.includes('https:'),
      )
    }
  }
  const worker = view.render('/connect/reader.js')
  assert(worker.headers.get('content-security-policy').includes("connect-src 'none'"))
  assert.equal(worker.headers.get('x-content-type-options'), 'nosniff')
  assert((await worker.text()).length < 330000)
})
test('missing registration fails closed and unlisted resources are never served', async () => {
  const view = importScreens({ shell, clientId: 'invalid"><script>' })
  assert.equal(view.available, false)
  const page = await view.render('/connect/google', nonce).text()
  assert(!page.includes('gsi/client') && !page.includes('google-client" content'))
  assert.equal(sourcePage('/connect/google?code=bad'), false)
  for (const path of [
    '/connect/export.zip',
    '/connect/tokens',
    '/connect/file.js',
    '/connect/../../package.json',
  ])
    assert.throws(() => view.render(path, nonce))
  assert.throws(() => view.render('/connect/imports', '<invalid>'))
  assert.throws(() => importScreens({ shell: shell.replace('<header>', '<script>') }))
})
