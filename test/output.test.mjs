import assert from 'node:assert/strict'
import test from 'node:test'
import { fitJson } from '../lib/output.js'

function fitted(payload, budget) {
  const text = fitJson(payload, budget)
  assert.ok(text.length <= budget, `${text.length} > ${budget}`)
  return JSON.parse(text)
}

test('ordinary JSON keeps its shape, including at the exact limit', () => {
  for (const input of [[], [{ name: 'foo' }], { initialized: false }, null]) {
    assert.deepEqual(fitted(input, JSON.stringify(input).length), input)
  }
})

test('an oversized single hit cannot produce a broken or apparently empty result', () => {
  const text = fitJson([{ name: 'x'.repeat(201000) }])
  assert.ok(text.length <= 200000)
  assert.deepEqual(JSON.parse(text), { items: [], truncated: { kept: 0, dropped: 1 } })
})

test('array budget includes escaping, delimiters and truncation counts', () => {
  const hits = Array.from({ length: 110 }, (_, i) => ({ i, name: '🚀中文\n"\\' }))
  const expected = { items: hits.slice(0, 10), truncated: { kept: 10, dropped: 100 } }
  const exact = JSON.stringify(expected).length
  assert.deepEqual(fitted(hits, exact), expected)
  assert.deepEqual(fitted(hits, exact - 1).items, hits.slice(0, 9))
})

test('workspace lists retain their labels, member errors and other metadata', () => {
  const errors = [{ member: 'api', error: 'index unavailable' }]
  const rows = Object.freeze([{ id: 1 }, { id: 2, description: 'y'.repeat(500) }])
  for (const field of ['files', 'hits', 'projects', 'results', 'targets', 'affectedTests']) {
    const payload = Object.freeze({ workspace: 'ws', errors, [field]: rows })
    const result = fitted(payload, 200)
    assert.equal(result.workspace, 'ws')
    assert.deepEqual(result.errors, errors)
    assert.deepEqual(result[field], [rows[0]])
    assert.equal(result.truncated.kept, 1)
    assert.equal(result.truncated.dropped, 1)
  }
})

test('relationship queries shrink the result list before its targets', () => {
  const targets = [{ name: 'foo' }]
  for (const field of ['callers', 'callees', 'affected']) {
    const result = fitted({ targets, truncated: true, [field]: ['x'.repeat(500)] }, 180)
    assert.deepEqual(result.targets, targets)
    assert.deepEqual(result[field], [])
    assert.equal(result.truncated.upstream, true)
  }
})

test('oversized metadata falls back to an explicit notice, preserving errors when possible', () => {
  const huge = 'x'.repeat(500)
  const errors = [{ member: 'web', error: 'failed' }]
  assert.deepEqual(fitted({ files: [], workspace: huge, errors }, 100), { truncated: true, errors })
  assert.deepEqual(fitted({ hits: [1], errors: [huge] }, 60), { truncated: true, errorCount: 1 })
  assert.deepEqual(fitted({ detail: huge }, 18), { truncated: true })
  assert.throws(() => fitJson({ detail: huge }, 17), RangeError)
})
