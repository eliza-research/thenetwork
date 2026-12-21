import { build } from 'esbuild'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const dest = new URL('dist/', import.meta.url)
await mkdir(dest, { recursive: true })
const notices = new Map()
for (const [target, entry] of Object.entries({
  reader: 'analyze-worker',
  google: 'google-ui',
  imports: 'file-ui',
})) {
  const result = await build({
    entryPoints: ['lib/' + entry + '.mjs'],
    bundle: true,
    minify: true,
    platform: 'browser',
    format: 'iife',
    target: ['safari16', 'chrome109', 'firefox110'],
    legalComments: 'inline',
    charset: 'utf8',
    metafile: true,
    write: false,
  })
  const body = result.outputFiles[0].text
  assert(body.length < 326000 && JSON.stringify(body).length < 450000)
  if (target !== 'reader') assert(!/<\/script/i.test(body))
  if (target === 'reader') assert(!/\b(?:fetch|XMLHttpRequest|WebSocket|importScripts)\s*\(/.test(body))
  if (target === 'imports')
    assert(!body.includes('googleapis.com') && !body.includes('accounts.google.com/gsi/'))
  await writeFile(new URL(target + '.js', dest), body)
  console.log(target, Buffer.byteLength(body), 'bytes')
  for (const [file, details] of Object.entries(Object.values(result.metafile.outputs)[0].inputs)) {
    if (!file.includes('node_modules/') || !details.bytesInOutput) continue
    const root = resolve(
      file.slice(0, file.lastIndexOf('node_modules/') + 'node_modules/'.length) +
        file.split('node_modules/').at(-1).split('/')[0],
    )
    const pkg = JSON.parse(await readFile(root + '/package.json', 'utf8'))
    const title = pkg.name + ' ' + pkg.version
    if (notices.has(title)) continue
    const source =
      pkg.name === 'ical.js'
        ? 'Unmodified source available at https://registry.npmjs.org/ical.js/-/ical.js-' +
          pkg.version +
          '.tgz\n'
        : ''
    notices.set(title, source + (await readFile(root + '/LICENSE', 'utf8')))
  }
}
const terms = Array.from(notices.keys())
  .sort()
  .map((title) => title + '\n\n' + notices.get(title))
  .join('\n\n')
assert(terms.includes('ical.js') && terms.includes('htmlparser2') && terms.includes('fflate'))
await writeFile(new URL('notices.txt', dest), terms)
