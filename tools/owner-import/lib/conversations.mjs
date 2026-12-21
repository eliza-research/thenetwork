import { Parser } from 'htmlparser2'

const personRoles = new Set(['user', 'human', 'me'])
const generated = (m) =>
  !!(
    m?.isMeta ||
    m?.is_meta ||
    m?.isSynthetic ||
    m?.isCompactSummary ||
    m?.isApiErrorMessage ||
    m?.isSidechain ||
    m?.isVisibleOnlyInTranscript ||
    m?.toolUseResult ||
    m?.metadata?.is_context_injection ||
    m?.metadata?.is_generated
  )
const context =
  /^\s*(?:#\s*AGENTS\.md instructions\b|<(?:environment_context|system-reminder|system-reminders|command-name|command-message|local-command-stdout|local-command-stderr|tool_result|tool_response|turn_aborted|app-context|permissions instructions|developer_instructions|agents_instructions|INSTRUCTIONS|send_user_message_question_reply)(?:\s[^>]*)?>)/i
function ownerText(value) {
  if (typeof value !== 'string' || context.test(value)) return ''
  // Preserve a typed request after standard editor context, never the generated preamble.
  const request = value.match(/^#(?:#)?\s*My request(?: for Codex)?:\s*$/im)
  if (
    request &&
    /^#(?:#)?\s*(?:Context from my IDE setup|Files mentioned by the user|Applications mentioned by the user|Active file)/im.test(
      value,
    )
  )
    return value.slice(request.index + request[0].length)
  if (/<(?:environment_context|system-reminder|INSTRUCTIONS|tool_result|app-context)>/i.test(value))
    return ''
  return value
}
const explicitUser = (m) =>
  m &&
  typeof m === 'object' &&
  !Array.isArray(m) &&
  !generated(m) &&
  personRoles.has(m.author?.role ?? m.role ?? m.sender ?? m.from) &&
  !m.metadata?.is_visually_hidden_from_conversation &&
  !m.metadata?.is_user_system_message &&
  !m.metadata?.is_generated &&
  !m.metadata?.is_context_injection &&
  !m.is_bot
function authored(m) {
  if (!explicitUser(m)) return ''
  if (m.content?.content_type && !['text', 'multimodal_text'].includes(m.content.content_type)) return ''
  if (typeof m.text === 'string' && m.text) return ownerText(m.text)
  if (typeof m.content === 'string') return ownerText(m.content)
  const parts = m.content?.parts ?? m.parts ?? m.content
  if (!Array.isArray(parts)) return ''
  return parts
    .map((x) =>
      typeof x === 'string'
        ? x
        : x && ['text', 'input_text'].includes(x.type) && typeof x.text === 'string'
          ? x.text
          : '',
    )
    .map(ownerText)
    .slice(0, 200)
    .join('\n')
}
const promptRE =
  /^\s*(?:Prompted|Asked(?: Gemini)?|You asked|You said|Your prompt|Du hast gefragt|Preguntaste|Vous avez demandé)\s*[:：]?\s+(.+)$/iu
function captureGemini(t, key, summary) {
  if (typeof t !== 'string') return false
  const prompt = t
    .split(/\n(?:Gemini said|Model|Assistant|Response):/i)[0]
    .trim()
    .replace(/\s+/g, ' ')
    .match(promptRE)?.[1]
  if (!prompt) return false
  summary.sample(prompt, key, 'Gemini')
  return true
}
export function conversationRow(x, scope, summary, depth = 0) {
  if (!x || generated(x) || typeof x !== 'object' || Array.isArray(x) || depth > 2) return false
  const group = scope.series + '-' + scope.unit++
  const take = (m, source, k = group) => {
    const text = authored(m)
    if (text) summary.sample(text, k, source)
    return !!text
  }
  if (x.mapping && typeof x.mapping === 'object' && !Array.isArray(x.mapping)) {
    let used = false
    for (const part of Object.values(x.mapping)) used = take(part?.message, 'ChatGPT') || used
    return used
  }
  if (Array.isArray(x.chat_messages)) {
    let used = false
    for (const m of x.chat_messages) used = take(m, 'Claude') || used
    return used
  }
  if (x.chunkedPrompt && Array.isArray(x.chunkedPrompt.chunks)) {
    let used = false
    for (const m of x.chunkedPrompt.chunks) used = take(m, 'Gemini') || used
    return used
  }
  if (
    (typeof x.header === 'string' && /^(?:Gemini(?: Apps)?|Bard)$/i.test(x.header)) ||
    (Array.isArray(x.products) &&
      x.products.some((p) => typeof p === 'string' && /^(?:Gemini(?: Apps)?|Bard)$/i.test(p))) ||
    (scope.gemini && typeof x.title === 'string')
  ) {
    return captureGemini(x.title, group, summary)
  }
  if (x.type === 'response_item' && x.payload?.type === 'message')
    return take(x.payload, 'Other', scope.series + '-session')
  if (x.type === 'user' && x.message?.role === 'user')
    return take(x.message, 'Claude', scope.series + '-session')
  if (Array.isArray(x.messages) || Array.isArray(x.turns)) {
    let used = false
    for (const m of x.messages ?? x.turns) used = take(m, scope.gemini ? 'Gemini' : 'Other') || used
    return used
  }
  if (Array.isArray(x.conversations) || Array.isArray(x.chats) || Array.isArray(x.items)) {
    let used = false
    for (const c of x.conversations ?? x.chats ?? x.items)
      used = conversationRow(c, scope, summary, depth + 1) || used
    return used
  }
  if (explicitUser(x)) return take(x, 'Other', scope.series + '-messages')
  return false
}
export function jsonReader(scope, summary, embedded = false) {
  let carry = '',
    array = false,
    started = false,
    complete = false,
    quoted = false,
    escape = false,
    depth = 0,
    pos = 0,
    expect = 'first'
  const emit = (raw) => {
    let x
    try {
      x = JSON.parse(raw)
    } catch {
      throw Error('format')
    }
    if (!x || typeof x !== 'object') throw Error('format')
    conversationRow(x, scope, summary)
  }
  return (input, final) => {
    if (complete && embedded) return
    carry += input
    if (carry.length > 48 * 1024 * 1024) throw Error('largeRecord')
    let start = 0
    for (; pos < carry.length; pos++) {
      const c = carry[pos]
      if (!started) {
        if (/\s/.test(c)) {
          start = pos + 1
          continue
        }
        started = true
        if (c === '[') {
          array = true
          start = pos + 1
          continue
        }
      }
      if (complete) {
        if (!/\s/.test(c)) throw Error('format')
        start = pos + 1
        continue
      }
      if (quoted) {
        if (escape) escape = false
        else if (c === '\\') escape = true
        else if (c === '"') quoted = false
        continue
      }
      if (!depth) {
        if (/\s/.test(c)) {
          start = pos + 1
          continue
        }
        if (array && c === ']' && expect !== 'row') {
          complete = true
          start = pos + 1
          if (embedded) {
            carry = ''
            return
          }
          continue
        }
        if (array && c === ',' && expect === 'delimiter') {
          expect = 'row'
          start = pos + 1
          continue
        }
        if (c !== '{' || expect === 'delimiter') throw Error('format')
        start = pos
      }
      if (c === '"') quoted = true
      else if (c === '[' || c === '{') {
        if (++depth > 200) throw Error('limit')
      } else if (c === '}' || c === ']') {
        if (--depth < 0) throw Error('format')
        if (!depth) {
          emit(carry.slice(start, pos + 1))
          start = pos + 1
          expect = 'delimiter'
          if (!array) complete = true
        }
      }
    }
    if (start) {
      carry = carry.slice(start)
      pos -= start
    }
    if (final && (!complete || depth || quoted || carry.trim())) throw Error('format')
  }
}
export function linesReader(use) {
  let tail = ''
  return (input, last) => {
    const block = (tail + input).split(/\r?\n/)
    tail = last ? '' : block.pop()
    if (tail.length > 4 * 1024 * 1024) throw Error('largeRecord')
    for (const row of block) use(row)
  }
}
export function transcriptReader(kind, scope, summary) {
  if (kind === 'json') return jsonReader(scope, summary)
  if (kind === 'jsonl' || kind === 'ndjson')
    return linesReader((line) => {
      if (!line.trim()) return
      let x
      try {
        x = JSON.parse(line)
      } catch {
        throw Error('format')
      }
      conversationRow(x, scope, summary)
    })
  if (kind === 'txt' || kind === 'md')
    return linesReader((line) => {
      const text = line.match(/^\s*(?:you|user|me|human|prompt)\s*[:：]\s+(.+)/i)?.[1]
      if (text) summary.sample(text, scope.series + '-text', 'Other')
    })
  if (kind === 'html' || kind === 'htm') {
    let content = 0,
      inCell = false,
      title = '',
      inScript = false,
      prefix = '',
      json = null,
      ignore = false,
      omit = false
    const parser = new Parser(
      {
        onopentag(tag, attrs) {
          if (tag === 'script') {
            inScript = true
            prefix = ''
            json = null
            ignore = false
            return
          }
          if (tag === 'style') {
            omit = true
            return
          }
          if (omit || inScript) return
          if (tag === 'div' && /\bcontent-cell\b/.test(attrs.class || '')) {
            inCell = true
            content = 1
            title = ''
          } else if (inCell && tag === 'div') content++
          if (inCell && tag === 'br' && title.trim()) {
            captureGemini(title, scope.series + '-' + scope.unit++, summary)
            inCell = false
          }
        },
        ontext(t) {
          if (omit) return
          if (inScript) {
            if (ignore) return
            if (json) {
              json(t, false)
              return
            }
            // Read a JSON array only at the start of the ChatGPT export script. No script, markup or URL is executed.
            prefix += t
            const head = prefix.slice(0, 4096).match(/^\s*(?:(?:var|let|const)\s+)?jsonData\s*=\s*\[/)
            if (head) {
              json = jsonReader(scope, summary, true)
              json(prefix.slice(head[0].length - 1), false)
              prefix = ''
            } else if (prefix.length >= 4096) {
              ignore = true
              prefix = ''
            }
            return
          }
          if (inCell && title.length < 4000) title += t.slice(0, 4000 - title.length)
        },
        onclosetag(tag) {
          if (tag === 'style') omit = false
          if (tag === 'script') {
            if (json) json('', true)
            inScript = false
            prefix = ''
            json = null
            ignore = false
          }
          if (tag === 'div' && inCell && --content === 0) {
            captureGemini(title, scope.series + '-' + scope.unit++, summary)
            inCell = false
          }
        },
      },
      { decodeEntities: true },
    )
    return (text, last) => (last ? parser.end(text) : parser.write(text))
  }
  throw Error('format')
}
