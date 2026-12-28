import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replay, summarize } from './run.mjs'
import { samples } from './samples.mjs'

test('summary uses nearest ranks, excludes non-code answers and never invents missing measurements', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    totalMs: 20 - i, firstEvidenceMs: i < 2 ? i : null, cliCalls: 1, autoCalls: 0, injectedChars: 2,
    inputTokens: 3, answerHit: i < 2 ? i === 0 : null
  }))
  const summary = summarize(rows)
  assert.deepEqual(summary.totalMs, { p50: 10, p95: 19 })
  assert.deepEqual(summary.firstEvidenceMs, { p50: 0, p95: 1 })
  assert.equal(summary.inputTokens, 60)
  assert.equal(summary.answerHitRate, 0.5)
  assert.equal(summary.cliCalls, 20)
  assert.equal(summary.injectedChars, 40)
  const missing = summarize([{ ...rows[2], inputTokens: null }])
  assert.equal(missing.firstEvidenceMs, null)
  assert.equal(missing.answerHitRate, null)
  assert.equal(missing.inputTokens, null)
})

test('a real offline replay shares fixtures, routes unindexed prompts to files and reports no synthetic tokens', async () => {
  const report = await replay({ rounds: 2 })
  assert.equal(report.rows.length, samples.length * 3 * 2)
  assert.equal(report.summary.length, 6)
  assert.ok(report.rows.some(row => row.injectedChars > 0))
  assert.ok(report.rows.some(row => row.mode === 'core-off' && row.cliCalls > 0))
  for (const row of report.rows) {
    const sample = samples.find(s => s.id === row.id)
    assert.equal(row.inputTokens, null)
    assert.equal(row.answerHit, null)
    if (row.mode !== 'core-on') assert.equal(row.injectedChars, 0)
    if (sample.expected.length) assert.notEqual(row.firstEvidenceMs, null, `${row.mode}/${row.id}`)
    if (row.mode === 'files' || sample.cwd === 'unindexed' || !sample.term) assert.equal(row.cliCalls, 0)
    assert.ok(row.autoCalls <= 6)
  }
  const serialized = JSON.stringify(report)
  for (const sample of samples) assert.ok(!serialized.includes(sample.prompt))
})
