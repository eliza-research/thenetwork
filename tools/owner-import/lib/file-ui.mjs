import { label } from './catalog.mjs'
import {
  interfaceFor,
  by,
  body,
  card,
  field,
  small,
  link,
  explain,
  calendarControls,
  element,
  heading,
  stillVerified,
} from './ui-core.mjs'
import { assistantDraft, assistantLabels, askAssistant } from './assistant.mjs'
const uploads = {
  chats: {
    title: 'Use your AI chats',
    desc: 'Choose your own exports. This browser looks for interests and goals in your messages and skips assistant replies.',
    accept: '.zip,.json,.jsonl,.ndjson,.html,.htm,.md,.txt',
    formats: 'ChatGPT or Claude ZIP and JSON, Gemini activity, Codex JSONL and labeled transcripts.',
  },
  mailFile: {
    title: 'Use a mail export',
    desc: 'Look for interests in email subject lines on this device. The file stays here.',
    accept: '.zip,.mbox,.eml',
    formats: 'A Gmail Takeout ZIP, MBOX mailbox or individual EML files.',
  },
  calendarFile: {
    title: 'Use a calendar export',
    desc: 'Look for recurring free times in the dates you choose. Only busy periods matter. Event details stay here.',
    accept: '.zip,.ics,.ical',
    formats: 'Choose one or more iCalendar files or a calendar ZIP.',
  },
}
const mode = location.hash.slice(1)
const source = Object.hasOwn(uploads, mode) ? mode : 'chats'
const config = uploads[source]
const via = source === 'mailFile' ? 'gmail' : 'calendar'
const formats = { ChatGPT: 'chatgpt', Claude: 'claude', Gemini: 'gemini', Other: 'other' }
let cancelReader
function stop() {
  cancelReader?.()
}
function read(files, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker('/connect/reader.js', { name: 'Private file analysis' })
    let finished = false
    const timer = setTimeout(() => finish(null, 'timeout'), 240000)
    let stalled
    const heartbeat = () => {
      clearTimeout(stalled)
      stalled = setTimeout(() => finish(null, 'timeout'), 35000)
    }
    heartbeat()
    function finish(summary, why) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearTimeout(stalled)
      worker.terminate()
      cancelReader = undefined
      if (why) reject(Error(why))
      else resolve(summary)
    }
    cancelReader = () => finish(null, 'cancelled')
    worker.onerror = (e) => {
      e.preventDefault()
      finish(null, 'format')
    }
    worker.onmessageerror = () => finish(null, 'format')
    worker.onmessage = ({ data }) => {
      if (data.error) return finish(null, data.error)
      if (data.summary) return finish(data.summary)
      if (Number.isFinite(data.progress)) {
        heartbeat()
        ui.meter(data.progress)
      }
    }
    try {
      worker.postMessage({ source, ...options, files })
    } catch {
      finish(null, 'format')
    }
  })
}
const instructions = () =>
  explain(
    'How do I get my files?',
    source === 'chats'
      ? body(
          'Choose an export from your own account. ZIP files can stay zipped. For text, start each of your messages with “User” followed by a colon. Lines without a speaker label are skipped.',
        )
      : body(
          'In Takeout, select only the mail or calendars you want to review here. Choose a ZIP export.',
        ),
    source === 'chats'
      ? link(
          'ChatGPT export guide ↗',
          'https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data',
        )
      : null,
    source === 'chats' ? element('br') : null,
    source === 'chats'
      ? link(
          'Claude export guide ↗',
          'https://support.claude.com/en/articles/9450526-export-your-claude-data',
        )
      : null,
    source === 'chats' ? element('br') : null,
    link(
      source === 'chats'
        ? 'Gemini activity in Google Takeout ↗'
        : 'Get your data with Google Takeout ↗',
      'https://takeout.google.com/',
    ),
    body(
      'Up to 64 files at once, with up to 768 MiB of supported content after decompression. Some formats, languages, nested ZIP files and very large conversations may be skipped or require a smaller export.',
    ),
  )
function assistantSheet(initial = '') {
  const draft = element('textarea', {
    id: 'assistantLabels',
    rows: '3',
    maxlength: '360',
    autocomplete: 'off',
    spellcheck: 'false',
    autocorrect: 'off',
    placeholder: 'One label per line',
  })
  draft.value = initial
  const copy = ui.button('Copy prompt for my assistant', 'copyAssistant', async () => {
    try {
      await navigator.clipboard.writeText(askAssistant)
      ui.notice('Copied. Ask your assistant in a conversation you want to use.')
    } catch {
      const show = by('requestText')
      show.open = true
      ui.notice('Select and copy the prompt below.')
    }
  })
  const prompt = explain(
    'Read the prompt and supported labels',
    body(askAssistant.split('\\n')[0]),
    body(assistantLabels.join(' · ')),
  )
  prompt.id = 'requestText'
  const preview = ui.button(
    'Check suggested topics',
    'checkAssistant',
    async () => {
      const summary = assistantDraft(draft.value)
      if (!(await stillVerified())) throw Error('verify')
      draft.value = ''
      const labels = summary.items.map((item) => label(item.code)).join('\n')
      ui.suggest(summary, () => assistantSheet(labels))
    },
    'primary',
  )
  ui.show(
    'Use a chat you already have',
    'Your assistant can suggest topics from context it can see. You don’t need to upload a chat or give it access to your inbox.',
    card(
      heading('Ask for a short list'),
      body('Skip this step if your assistant already has the list.'),
      copy,
      prompt,
    ),
    card(
      heading('Review a draft'),
      field('Up to four supported labels', draft),
      small('Use labels only. Keep personal details and the original messages in your chat.'),
      preview,
    ),
    link('Use a chat export instead', '/connect/imports#chats', 'button'),
  )
}
async function start() {
  if (mode === 'assistant') return assistantSheet()
  if (mode === 'manage') return ui.manage()
  const picker = element('input', { type: 'file', multiple: '', id: 'files', accept: config.accept })
  const times = source === 'calendarFile' ? calendarControls() : null
  const preview = async (files) => {
    const selection = times?.read()
    if (!files.length) throw Error('choice')
    let cancelled = false
    const cancel = () => {
      cancelled = true
      stop()
    }
    ui.working('Checking on this device…', cancel)
    let done
    try {
      if (!(await stillVerified())) throw Error('verify')
      if (cancelled) throw Error('cancelled')
      done = await read(files, selection)
    } finally {
      picker.value = ''
      if (text) text.value = ''
      files.length = 0
      check.disabled = true
    }
    if (!(await stillVerified())) throw Error('verify')
    if (cancelled) throw Error('cancelled')
    if (source === 'chats' && done.formats?.length === 1)
      done.source = formats[done.formats[0]] ?? 'chats'
    ui.suggest(done, start)
  }
  const check = ui.button('Find suggestions', 'scan', () => preview(Array.from(picker.files)), 'primary')
  check.disabled = true
  picker.addEventListener('change', () => {
    check.disabled = !picker.files?.length
  })
  const text =
    source === 'chats'
      ? element('textarea', {
          id: 'transcript',
          maxlength: '400000',
          autocomplete: 'off',
          spellcheck: 'false',
          autocorrect: 'off',
          autocapitalize: 'off',
          placeholder: 'User: I enjoy photography.\nAssistant: …',
        })
      : null
  const paste = text
    ? explain(
        'Or paste a labeled transcript',
        field('Only lines marked User, You, Human, Me or Prompt are considered', text),
        ui.button('Check this transcript', 'scanText', () => {
          if (!text.value.trim()) throw Error('choice')
          return preview([new File([text.value], 'selection.txt', { type: 'text/plain' })])
        }),
      )
    : null
  ui.show(
    config.title,
    config.desc,
    card(
      heading('Select an export'),
      body(config.formats),
      field('Your files', picker),
      ...(times?.fields ?? []),
      check,
    ),
    small('No uploads. Only choices you select go to a private review.'),
    paste,
    instructions(),
    source === 'chats'
      ? link('Use a chat without an export', '/connect/imports#assistant', 'button')
      : link('Use Google instead', '/connect/google#' + via, 'button'),
  )
}
const ui = interfaceFor({ start, reset: stop })
void ui.open()
