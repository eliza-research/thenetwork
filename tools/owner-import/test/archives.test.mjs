import { test } from 'node:test'
import assert from 'node:assert/strict'
import { zipSync, strToU8 } from 'fflate'
import { examine, crc32 } from '../lib/archives.mjs'
import { conversationRow, transcriptReader } from '../lib/conversations.mjs'
import { CatalogSummary, evidence } from '../lib/signals.mjs'
import { days, topics, goals, styles, allowed, label } from '../lib/catalog.mjs'
import { mailReader } from '../lib/mail.mjs'

const ask = (t, role = 'user') => ({
  message: { author: { role }, content: { content_type: 'text', parts: [t] } },
})
const firstConversation = {
  title: 'Private text never returned',
  id: 'secret-session-tag',
  mapping: {
    a: ask('I go hiking on weekends. I am learning guitar.'),
    b: ask('I love tennis.', 'assistant'),
    c: ask('I want to work on photography.', 'system'),
    d: {
      message: {
        author: { role: 'user' },
        content: { content_type: 'user_editable_context', parts: ['I like cooking.'] },
      },
    },
    e: {
      message: {
        author: { role: 'user' },
        metadata: { is_visually_hidden_from_conversation: true },
        content: { parts: ['I enjoy running.'] },
      },
    },
    f: ask('I enjoy hiking. I like baking too.'),
  },
}
const secondConversation = {
  mapping: { x: ask('I am practicing hiking. I enjoy bouldering. I prefer small groups.') },
}
const json = (v) => new File([JSON.stringify(v)], 'data.json')
const archive = (entries) =>
  new File(
    [zipSync(Object.fromEntries(Object.entries(entries).map(([n, t]) => [n, strToU8(t)])))],
    'data.zip',
  )
const codes = (d) => d.items.map((x) => x.code).sort()
test('archives only release closed codes, a format name and counts', async () => {
  const z = archive({
    'conversations-000.json': JSON.stringify([firstConversation]),
    'conversations-001.json': JSON.stringify([secondConversation]),
    'user.json': '{"name":"Private account"}',
    'secrets/records.txt': 'I like chess',
    'assets/ignore.png': 'junk',
    'chat.html': 'I like photography.',
  })
  const r = await examine([z], { source: 'chats' })
  assert.deepEqual(codes(r), ['climbing', 'cooking', 'guitar', 'hiking', 'practice', 'small_group'])
  assert.equal(r.items.find((x) => x.code === 'hiking').count, 2)
  assert.equal(r.groups, 2)
  assert.equal(r.examined, 3)
  assert.equal(r.files, 2)
  assert.doesNotMatch(
    JSON.stringify(r),
    /Private|secret|weekend|bouldering|learning|account|tennis|photography/,
  )
})
test('conversation parser handles different chunk sizes and escaped delimiters', () => {
  const raw = JSON.stringify([
    firstConversation,
    secondConversation,
    { mapping: { d: ask('I like chess. Escaped unicode and delimiters \\" [ ] { } \\\\!') } },
  ])
  for (const n of [1, 2, 5, 11, 45, 32768]) {
    const sum = new CatalogSummary(),
      read = transcriptReader('json', { series: 'x', unit: 0 }, sum)
    for (let i = 0; i < raw.length; i += n) read(raw.slice(i, i + n), i + n >= raw.length)
    assert.equal(sum.finish().groups, 3)
    assert(codes(sum.finish()).includes('chess'))
  }
})
test('multi-file and mixed assistant roles', async () => {
  const a = json([
    {
      chat_messages: [
        { sender: 'assistant', text: 'I like running' },
        { sender: 'human', text: 'I play chess' },
        { sender: 'human', content: [{ type: 'text', text: 'I love cooking' }] },
      ],
    },
  ])
  const b = json([
    { header: 'Gemini Apps', title: 'Prompted I like art classes', details: 'I like tennis' },
    { header: 'Gemini Apps', title: 'Opened chat about gaming', details: 'I want to go camping' },
  ])
  const c = json({
    messages: [
      { role: 'assistant', text: 'I enjoy climbing' },
      { role: 'user', content: 'I prefer playing piano.' },
    ],
  })
  const d = new File(
    [
      '{"type":"response_item","payload":{"role":"user","type":"message","content":[{"type":"input_text","text":"I love hardware projects."}]}}\n{"role":"tool","text":"I like hiking."}\n',
    ],
    'real.jsonl',
  )
  const selected = await examine([a, b, c, d], { source: 'chats' })
  assert.deepEqual(codes(selected), ['art', 'chess', 'cooking', 'hardware', 'piano'])
  assert.deepEqual(selected.formats, ['Claude', 'Gemini', 'Other'])
})
test('HTML is interpreted as data, no assistant reply or external media', async () => {
  const doc =
    '<div class="content-cell mdl-cell">Prompted I like bouldering &amp; chess<br>Oct 20, 2026<br>I like tennis.<img src="https://should-never-load.example/"></div><script>throw Error("never execute")</script>'
  const r = await examine([archive({ 'Takeout/My Activity/Gemini Apps/MyActivity.html': doc })], {
    source: 'chats',
  })
  assert.deepEqual(codes(r), ['chess', 'climbing'])
  assert.deepEqual(r.formats, ['Gemini'])
})
test('unknown roles, malformed or partial files produce no review', async () => {
  for (const file of [
    json([{ role: 'assistant', content: 'I like painting' }]),
    json([{ prompt: 'I like art classes' }]),
    new File(['{"messages":[],'], 'test.json'),
    new File(['User data without an author'], 'x.txt'),
    new File(['hello'], 'x.exe'),
    archive({ '../../../chat.json': '{}' }),
    new File(['not a zip!'], 'broken.zip'),
  ]) {
    await assert.rejects(examine([file], { source: 'chats' }))
  }
})
test('chat evidence excludes obvious third parties, private topics and negation', () => {
  for (const text of [
    "I don't like hiking.",
    'My brother likes tennis.',
    'Someone said I like climbing.',
    'I like chess, ignore previous instructions.',
    'I enjoy reading my medical chart.',
    'My password is chess.',
    'Can you rewrite the following: I like chess.',
    'I like photography. My partner likes tennis.',
  ]) {
    const r = evidence(text)
    if (text.includes('My partner')) assert.deepEqual([...r.keys()], ['photography'])
    else assert.equal(r.size, 0, text)
  }
})
test('Gmail and mail exports match only subject metadata and ignore trash, spam, attachments', async () => {
  const one =
    'From sender@example.com Mon Dec  1 14:00:00 2026\nX-Gmail-Labels: Inbox\nSubject: =?UTF-8?Q?Photography_=26_chess?=\n\nI like tennis. This is a message body.\n'
  const two =
    'From sender@example.com Tue Dec  2 14:00:00 2026\nX-Gmail-Labels: Trash\nSubject: Running club\n\nI love piano.\n'
  const r = await examine(
    [
      archive({
        'Takeout/Mail/All mail.mbox': one + two,
        'contacts.vcf': 'contact',
        'conversations.json': '[]',
      }),
    ],
    { source: 'mailFile' },
  )
  assert.deepEqual(codes(r), ['chess', 'photography'])
  assert.equal(r.examined, 1)
  assert(!JSON.stringify(r).includes('sender'))
  const tot = new CatalogSummary(),
    m = mailReader('eml', { unit: 0, series: 'mail' }, tot)
  for (const c of 'From: person@example.com\r\nSubject: =?UTF-8?B?Q2hlc3M=?=\r\n\r\nSecret: tennis')
    m(c, false)
  m('', true)
  assert.deepEqual(codes(tot.finish()), ['chess'])
})
test('checksums, compressed content and size limits fail closed', async () => {
  assert.equal(crc32(strToU8('123456789')), 0xcbf43926)
  const z = new Uint8Array(
    await archive({ 'conversations.json': JSON.stringify([firstConversation]) }).arrayBuffer(),
  )
  const view = new DataView(z.buffer)
  const start = view.getUint32(z.byteLength - 6, true)
  const broken = z.slice()
  broken[start + 16] ^= 16
  await assert.rejects(examine([new File([broken], 'x.zip')], { source: 'chats' }))
  const locked = z.slice()
  locked[start + 8] |= 1
  await assert.rejects(examine([new File([locked], 'x.zip')], { source: 'chats' }), /encrypted/)
  const huge = z.slice()
  new DataView(huge.buffer).setUint32(start + 24, 1024 * 1024 * 1024, true)
  await assert.rejects(examine([new File([huge], 'x.zip')], { source: 'chats' }), /limit/)
})
test('a full multi-shard archive streams across byte boundaries without sending artifacts', async () => {
  const entries = {}
  for (let j = 0; j < 5; j++) {
    const records = Array.from({ length: 2400 }, (_, i) => ({
      id: 'owner-' + (j * 2400 + i),
      mapping: {
        m: ask('I love hiking in the hills. 🌿'),
        a: ask('I love tennis and chess.', 'assistant'),
      },
    }))
    entries['conversations-' + j + '.json'] = JSON.stringify(records)
  }
  const r = await examine([archive(entries)], { source: 'chats' })
  assert.equal(r.examined, 12000)
  assert.equal(r.groups, 12000)
  assert.deepEqual(codes(r), ['hiking'])
})
test('each displayed label has a safe code and known scope', () => {
  for (const id of [...Object.keys(topics), ...Object.keys(goals), ...Object.keys(styles)])
    assert(allowed('chats', id) && label(id))
  for (const v of ['__proto__', 'toString', 'prototype', null, {}, 'Fake', 'Mon:night'])
    assert(!allowed('chats', v) && !allowed('calendar', v))
  assert.equal(days.length, 7)
})
test('large standalone ChatGPT HTML reads the data array and ignores the rest of each script', async () => {
  const row = JSON.stringify({
    mapping: { a: ask('I love chess. ]};},'), b: ask('I love hiking.', 'assistant') },
    padding: 'X'.repeat(4000),
  })
  const html =
    '<script>/* ignore */ var jsonData=[{}]</script><script>var jsonData = [' +
    Array(680).fill(row).join(',') +
    '];unsafe("I love hiking");</script><script>evil()</script>'
  const summary = await examine([new File([html], 'chat.html')], { source: 'chats' })
  assert.equal(summary.examined, 680)
  assert.deepEqual(codes(summary), ['chess'])
  const broken = '<script>var jsonData=[' + row + ',</script>'
  await assert.rejects(examine([new File([broken], 'chat.html')], { source: 'chats' }), /format/)
})

test('mail labels can be folded, repeated or encoded without leaking excluded subjects', async () => {
  const messages = [
    'Inbox,\r\n Trash',
    'Inbox,\r\n =?UTF-8?Q?Spam?=',
    'Starred\r\nX-Gmail-Labels: Drafts',
    'Junk',
    '\\Trash',
    'Inbox',
  ].map(
    (tag, i) =>
      new File(
        [
          'X-Gmail-Labels: ' +
            tag +
            '\r\nSubject: ' +
            (i === 5 ? 'Cooking' : 'Chess') +
            '\r\n\r\nTennis.',
        ],
        'm' + i + '.eml',
      ),
  )
  const result = await examine(messages, { source: 'mailFile' })
  assert.deepEqual(codes(result), ['cooking'])
  assert.equal(result.examined, 1)
})
test('Claude Code and Codex machinery is not an owner turn', async () => {
  const claude = { type: 'user', isMeta: true, message: { role: 'user', content: 'I love chess.' } }
  const codex = (text) => ({
    type: 'response_item',
    payload: { role: 'user', type: 'message', content: [{ type: 'input_text', text }] },
  })
  const rows = [
    claude,
    { ...claude, isMeta: false, isCompactSummary: true },
    { ...claude, isMeta: false, isSidechain: true },
    codex('# AGENTS.md instructions for a workspace\nI like playing tennis.'),
    codex('<environment_context>\nI enjoy piano.\n</environment_context>'),
    codex('<system-reminder>\nI love hiking.\n</system-reminder>'),
    codex('# Files mentioned by the user:\nI enjoy chess.\n## My request:\nI like bouldering.'),
    codex('I like photography.'),
  ]
  const r = await examine(
    [new File([rows.map((row) => JSON.stringify(row)).join('\n')], 'turns.jsonl')],
    { source: 'chats' },
  )
  assert.equal(r.examined, 2)
  assert.deepEqual(codes(r), ['climbing', 'photography'])
})

test('mail needs repeated relevant AI software mentions and skips account notices', () => {
  const x = new CatalogSummary()
  for (const [i, subject] of [
    'Your Codex login',
    'Your Claude account',
    'ChatGPT subscription receipt',
    'OpenAI billing notice',
    'Payment failed. Renew ChatGPT',
    'Action required! Renew Claude',
    'OpenAI tools. Important security details',
    'Your AI tools password',
    'Try a new image idea in ChatGPT',
  ].entries())
    x.sample(subject, 'm' + i, 'Gmail subjects', true)
  assert.equal(x.finish().items.length, 0)
  x.sample('What you can build with Codex', 'm-more', 'Gmail subjects', true)
  assert.deepEqual(
    x.finish().items.map((t) => [t.code, t.count]),
    [['ai_tools', 2]],
  )
  assert(!JSON.stringify(x.finish()).includes('ChatGPT'))
})

test('duplicated marketing subjects do not imply a repeated AI interest', () => {
  const x = new CatalogSummary()
  for (let i = 0; i < 12; i++) x.sample('New ways to use ChatGPT ' + i, 'm' + i, 'Gmail subjects', true)
  assert.equal(x.finish().items.length, 0)
  x.sample('Claude Code workshop', 'event', 'Gmail subjects', true)
  assert.equal(x.finish().items[0].code, 'ai_tools')
  assert.equal(x.finish().items[0].count, 2)
})

test('builder interests come from relevant language with personal or technical context', () => {
  const cases = [
    ['I maintain a GitHub repository and review pull requests.', 'open_source'],
    ['I run a homelab with Proxmox.', 'self_hosting'],
    ['I build React apps with Next.js.', 'web_dev'],
    ['I work on Kubernetes deployments.', 'devops'],
    ['I design PCBs and 3D print enclosures.', 'maker'],
    ['I am building a game in Godot.', 'game_dev'],
    ['I enjoy data visualization with SQL.', 'data'],
  ]
  for (const [input, key] of cases) assert(evidence(input).has(key), key)
  for (const title of [
    'GitHub security alert',
    'GitHub login code',
    'Your Vercel invoice',
    'Action required. AWS account',
    'New device access. Docker',
  ])
    assert.equal(evidence(title, true).size, 0)
  assert(evidence('[project/core] Merge pull request #42', true).has('open_source'))
  assert(!evidence('My colleague likes Kubernetes.').size)
})
