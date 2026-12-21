import { linesReader } from './conversations.mjs'

export function decodeHeader(original) {
  if (typeof original !== 'string') return ''
  return original
    .slice(0, 4096)
    .replace(/(\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?\s]{1,40})\?([qb])\?([^?]*)\?=/gi, (all, charset, form, body) => {
      try {
        const raw =
          form.toLowerCase() === 'b'
            ? atob(body)
            : body
                .replace(/_/g, ' ')
                .replace(/=([a-f0-9]{2})/gi, (s, n) => String.fromCharCode(parseInt(n, 16)))
        return new TextDecoder(charset, { fatal: true }).decode(
          Uint8Array.from(raw, (d) => d.charCodeAt(0)),
        )
      } catch {
        return ''
      }
    })
    .replace(/\s+/g, ' ')
    .trim()
}
export function mailReader(kind, scope, summary) {
  const mbox = kind === 'mbox'
  let header = !mbox,
    key = '',
    title = '',
    labels = '',
    ignore = false,
    headerCount = 0
  const flush = () => {
    if (
      labels.length > 4096 ||
      (labels &&
        decodeHeader(labels)
          .split(',')
          .some((x) =>
            /^(?:spam|trash|drafts?|chats?|deleted|junk|\\trash|\\junk|\\draft|\\spam)$/i.test(
              x.trim().replace(/^"|"$/g, ''),
            ),
          ))
    )
      ignore = true
    if (header && !ignore && title)
      summary.sample(decodeHeader(title), scope.series + '-' + scope.unit++, 'Email subjects', true)
    header = false
    key = ''
    title = ''
    labels = ''
    ignore = false
    headerCount = 0
  }
  const read = linesReader((line) => {
    if (mbox && /^From \S+ .*(?:19|20)\d\d(?:\s|$)/.test(line)) {
      flush()
      header = true
      return
    }
    if (!header) return
    if (!line) {
      flush()
      return
    }
    if (++headerCount > 4096) {
      header = false
      return
    }
    if (/^[ \t]/.test(line)) {
      if (key === 'x-gmail-labels' && labels.length <= 4096) labels += ' ' + line.trim().slice(0, 4097)
      if (key === 'subject') title = (title + ' ' + line.trim()).slice(0, 4096)
      return
    }
    const m = /^([A-Za-z0-9-]{1,70}):\s*(.*)$/.exec(line)
    key = m ? m[1].toLowerCase() : ''
    if (key === 'subject') title = m[2].slice(0, 4096)
    if (key === 'x-gmail-labels' && labels.length <= 4096)
      labels += (labels ? ',' : '') + m[2].slice(0, 4097)
  })
  return (s, last) => {
    read(s, last)
    if (last) flush()
  }
}
