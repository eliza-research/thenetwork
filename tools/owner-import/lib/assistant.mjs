import { keys, label } from './catalog.mjs'
const norm = (s) => s.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
const dictionary = new Map(keys.map((k) => [norm(label(k)), k]))
export const assistantLabels = keys.map((k) => label(k))
export const askAssistant =
  'Use only the conversations and memories I have chosen that you can see. Suggest one to four topics that describe what I like doing or want to do. Use only exact labels from this list, one per line. Skip uncertain topics. No quotes, names, account data, email, calendar or personal details. Do not contact anyone. If you cannot find a fit, say so.\n\n' +
  assistantLabels.join(', ')
// Accept labels only. Never turn arbitrary prose, account data or a chat log into an agent-authored claim.
export function assistantDraft(raw) {
  if (typeof raw !== 'string' || raw.length > 360) throw Error('labels')
  const parts = raw
    .split(/[\n,]/)
    .map((s) => norm(s.replace(/^\s*(?:[-*•]|\d{1,2}[.)])\s+/, '')))
    .filter(Boolean)
  if (!parts.length || parts.length > 4) throw Error('labels')
  const codes = parts.map((p) => dictionary.get(p))
  if (codes.some((k) => !k)) throw Error('labels')
  return {
    source: 'assistant',
    items: [...new Set(codes)].map((code) => ({ code })),
    examined: parts.length,
  }
}
