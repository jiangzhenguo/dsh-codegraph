import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scope } from './scope.mjs'

test('real scoped queries distinguish hints from requests to stop at one member', async () => {
  const { rows } = await scope()
  assert.equal(rows.length, 12)
  const visits = {
    article: ['a', 'b'], definition: ['a'], source: ['a'], path: ['web/api'],
    leaf: ['mobile/api', 'web/api'], across: ['web/api', 'mobile/api']
  }
  for (const row of rows) {
    const label = `${row.mode}/${row.id}`
    const auto = row.mode === 'prefetch'
    // A definition alone doesn't start prefetch. The source variant does.
    const inactive = auto && row.id === 'definition'
    assert.deepEqual(row.visited, inactive ? [] : visits[row.id], label)
    assert.equal(row.autoCalls, auto ? row.cliCalls : 0, label)
    assert.equal(row.complete, !inactive, label)
  }
})
