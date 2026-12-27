import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerHit, files, hasEvidence, samples } from './samples.mjs'

test('each expected location exists in scope; follow-ups stay in the same session', () => {
  assert.equal(new Set(samples.map(s => s.id)).size, samples.length)
  for (const [i, sample] of samples.entries()) {
    if (sample.followUp) assert.equal(samples[i - 1].cwd, sample.cwd)
    if (sample.term) assert.ok(sample.prompt.includes(sample.term))
    assert.equal(Boolean(sample.term), sample.expected.length > 0)
    for (const location of sample.expected) {
      const [file, line] = location.split(':')
      const key = sample.cwd === 'workspace' ? file : `${sample.cwd}/${file}`
      assert.ok(files[key]?.split('\n')[line - 1]?.trim(), location)
    }
  }
})

test('answerHit requires every reference; empty lists cannot score', () => {
  const expected = ['src/entry.js:4', 'src/route.js:4']
  for (const answer of [
    'src/entry.js:4; src/route.js:4',
    'src/entry.js#L4 and src/route.js:4',
    'src\\entry.js:4, src\\route.js:4',
    'see [entry](src/entry.js#L4) and [route](src/route.js#L4)',
  ]) assert.equal(answerHit(answer, expected), true, answer)
  for (const answer of [
    'src/entry.js:4', 'src/entry.js:4, src/route.js:5', 'src/entry.js:14, src/route.js:4',
    'line 4 is likely in src/entry.js or src/route.js', 'wrong/path/src/entry.js:4, src/route.js:4', 'src/entry.js:4, other/file.js:4',
  ]) assert.equal(answerHit(answer, expected), false, answer)
  for (const answer of ['', 'src/entry.js:4', '4', '明天去哪里吃饭？']) assert.equal(answerHit(answer, []), false)
})

test('answerHit handles exact cross-repository references and multiple same-file lines', () => {
  const expected = ['alpha/src/date.js:4', 'beta/src/calendar.js:4']
  assert.equal(answerHit('alpha/src/date.js:4, beta/src/calendar.js:4', expected), true)
  assert.equal(answerHit('alpha\\src\\date.js:4, beta\\src\\calendar.js:4', expected), true)
  assert.equal(answerHit('alpha/src/date.js:4', expected), false)
  assert.equal(answerHit('src/date.js:4, src/calendar.js:4', expected), false)
  assert.equal(answerHit('src/entry.js:4 src/entry.js:6', ['src/entry.js:4', 'src/entry.js:6']), true)
  assert.equal(answerHit('src/entry.js:4', ['src/entry.js:4', 'src/entry.js:6']), false)
  assert.equal(answerHit('[entry](dir/src/entry.js#L4)', ['src/entry.js:4']), false)
})

test('evidence comes from the correct numbered row, not a reference, another file or another repo', () => {
  const inline = 'src/entry.js:1: export function fetchQuote(id) {\nsrc/entry.js:4: export function formatQuote(quote) {'
  assert.ok(hasEvidence(inline, 'src/entry.js:4'))
  assert.ok(!hasEvidence(inline, 'src/entry.js:14'))
  const explore = ['## alpha', '**`src/entry.js`** — formatQuote', '```javascript', '4\texport function formatQuote(quote) {', '```',
    '## beta', '**`src/pricing.js`**', '```javascript', '5\texport function priceRoute(quote) {', '```'].join('\n')
  assert.ok(hasEvidence(explore, 'alpha/src/entry.js:4'))
  assert.ok(hasEvidence(explore, 'beta/src/pricing.js:5'))
  assert.ok(!hasEvidence(explore, 'beta/src/entry.js:4'))
  assert.ok(!hasEvidence(explore, 'alpha/src/entry.js:5'))
  assert.ok(!hasEvidence('Where is src/entry.js:4?\n4\tanything', 'src/entry.js:4'))
})
