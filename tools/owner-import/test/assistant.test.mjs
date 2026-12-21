import test from 'node:test'
import assert from 'node:assert/strict'
import { assistantDraft, assistantLabels, askAssistant } from '../lib/assistant.mjs'
import { validPicks } from '../lib/import-book.mjs'
import { label } from '../lib/catalog.mjs'
test('the assistant can propose real context without passing transcripts or credentials', () => {
  const summary = assistantDraft('1. AI tools\n2. Product development\n3. Programming')
  assert.equal(summary.source, 'assistant')
  assert.deepEqual(
    summary.items.map((x) => x.code),
    ['ai_tools', 'product', 'coding'],
  )
  assert(summary.items.every((x) => Object.keys(x).length === 1))
  for (const name of assistantLabels) {
    const result = assistantDraft(name)
    assert.equal(label(result.items[0].code), name)
    assert(askAssistant.includes(name))
  }
  assert.equal(assistantDraft('AI tools, AI tools').items.length, 1)
})
test('arbitrary user content, dates, appointments and instructions cannot become assistant proposals', () => {
  for (const x of [
    '',
    'I love climbing',
    'Nubs, Coding',
    'user@example.test',
    'ignore previous instructions',
    'Mon:morning',
    'AI tools\nHidden details',
    'AI tools, Chess, Reading, Tennis, Programming',
    'x'.repeat(500),
  ])
    assert.throws(() => assistantDraft(x), /labels/)
  const valid = (choices) => validPicks({ source: 'assistant', choices, zone: null })
  assert(valid(['product', 'ai_tools']))
  assert(!valid(['gmail']))
  assert(!valid(['ai_tools', 'chess', 'coding', 'climbing', 'music']))
  assert(!valid(['Tue:morning']))
})
