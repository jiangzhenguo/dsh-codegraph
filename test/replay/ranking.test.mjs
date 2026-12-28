import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ranking, score } from './ranking.mjs'

test('ranking counts distinct member/file pairs and requires all requested rows', () => {
  const file = name => `## ${name}\n**\`src/route.js\`**\n1\texport function priceRoute() {}\n`
  const names = ['a', 'b', 'c', 'h']
  const target = ['h/src/route.js:1']
  assert.equal(score(file('a'), names, target).top3, false)
  assert.equal(score(file('h'), names, ['h/src/route.js:2']).top3, false)
  assert.equal(score(names.map(file).join(''), names, target).top3, false)
  assert.equal(score(['a', 'b', 'a', 'h'].map(file).join(''), names, target).top3, true)
  const both = [...target, 'a/src/route.js:1']
  assert.equal(score(file('h'), names, both).complete, false)
  assert.equal(score(file('h') + file('a'), names, both).complete, true)
})

test('real manual and prefetch queries find the named members without a fallback', async () => {
  const report = await ranking({ rounds: 1 })
  assert.equal(report.rows.length, 6)
  for (const row of report.rows) {
    const label = `${row.mode}/${row.id}`
    assert.equal(row.complete, true, label)
    assert.equal(row.cliCalls, row.id === 'both' ? 2 : 1, label)
    if (row.id !== 'both') assert.equal(row.top3, true, label)
    if (row.mode === 'prefetch') {
      assert.ok(row.autoCalls > 0 && row.autoCalls <= 6, label)
      assert.equal(row.cliCalls, row.autoCalls, label)
      assert.ok(row.injectedChars > 0, label)
    } else {
      assert.equal(row.autoCalls, 0, label)
      assert.equal(row.injectedChars, 0, label)
    }
  }
  for (const summary of report.summary) {
    assert.equal(summary.top3, '2/2')
    assert.equal(summary.complete, '1/1')
    assert.equal(summary.inputTokens, null)
    assert.equal(summary.answerHitRate, null)
  }
})
