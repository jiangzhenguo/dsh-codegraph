import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'

import * as plugin from '../lib/index.js'

const PROJECT_ROOT = process.cwd()
const WORKSPACE_TMP = resolve('.tmp')
mkdirSync(WORKSPACE_TMP, { recursive: true })
// Run this isolated test process from .tmp: findIndexRoot must not walk into
// the checkout root, whose real index belongs to the project under test.
process.chdir(WORKSPACE_TMP)
const TMP_ROOT_ABS = mkdtempSync(join(WORKSPACE_TMP, 'frontload-'))
const TMP_ROOT = relative(process.cwd(), TMP_ROOT_ABS)
after(() => {
  process.chdir(PROJECT_ROOT)
  rmSync(TMP_ROOT_ABS, { recursive: true, force: true })
})

let sequence = 0

const tick = () => new Promise((resolve) => setImmediate(resolve))
const settle = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) await tick()
}

function makeProject(name) {
  const project = join(TMP_ROOT, `${name}-${++sequence}`)
  mkdirSync(project, { recursive: true })
  return project
}

function addIndex(project) {
  mkdirSync(join(project, '.codegraph'), { recursive: true })
  writeFileSync(join(project, '.codegraph', 'codegraph.db'), 'test-index')
}

function createWorkspace(aliases = Array.from({ length: 8 }, (_, i) => `member-${i}`)) {
  const workspace = makeProject('workspace')
  const realRoot = resolve(workspace, 'real')
  mkdirSync(realRoot, { recursive: true })
  for (const [i, alias] of aliases.entries()) {
    const real = resolve(realRoot, `repo-${i}`)
    mkdirSync(real, { recursive: true })
    addIndex(real)
    symlinkSync(real, join(workspace, alias), process.platform === 'win32' ? 'junction' : 'dir')
  }
  return workspace
}

function createHarness({ autoOutput } = {}) {
  const calls = []
  const tools = []
  const listeners = new Map()
  const subprocess = {
    async resolveExecutable() {
      return 'codegraph'
    },
    spawn({ argv, cwd, signal }) {
      const call = {
        argv,
        cwd,
        signal,
        stdout: '',
        stderr: '',
        finish: undefined
      }
      const done = new Promise((resolve) => {
        call.finish = ({ exitCode = 0, stdout = '', stderr = '' } = {}) => {
          call.stdout = stdout
          call.stderr = stderr
          resolve({ exitCode })
        }
      })
      calls.push(call)
      if (autoOutput) queueMicrotask(() => call.finish(autoOutput(call)))
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: call.stdout }) },
          stderr: { readFrom: () => ({ text: call.stderr }) }
        }
      }
    }
  }
  const ctx = {
    tools: { register(tool) { tools.push(tool) } },
    systemPrompt: { section() { return () => {} } },
    on(event, handler) {
      const entries = listeners.get(event) || []
      entries.push(handler)
      listeners.set(event, entries)
      return () => {
        const current = listeners.get(event) || []
        listeners.set(event, current.filter((candidate) => candidate !== handler))
      }
    },
    get(name) {
      return name === 'subprocess' ? subprocess : undefined
    }
  }
  plugin.apply(ctx, { surface: 'full', guideSearch: false, frontload: true })
  return {
    calls,
    tools,
    inserted: listeners.get('agent/inbox/inserted')?.[0],
    emit(event, payload) {
      for (const handler of listeners.get(event) || []) handler(payload)
    }
  }
}

function makeAgent(cwd, id = `agent-${++sequence}`) {
  const injected = []
  const agent = {
    id,
    session: { header: { cwd } },
    inbox: { nextTurn: [] },
    inject(message) { injected.push(message) }
  }
  return { agent, injected }
}

async function submit(harness, agent, text, { append = false } = {}) {
  const message = {
    id: `message-${++sequence}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }]
  }
  if (append) agent.inbox.nextTurn.push(message)
  else agent.inbox.nextTurn = [message]
  harness.inserted({ agent, message })
  await tick()
  return message
}

function exploreText(name) {
  return `how does ${name} work?`
}

function usefulResult() {
  return 'Found 1 symbols across 1 files\n\n`src/main.ts:1`\nfunction main() {}'
}

function assertSignals(calls) {
  assert.ok(calls.length > 0)
  assert.ok(calls.every((call) => call.signal instanceof AbortSignal), 'every CLI call receives an AbortSignal')
}

test('frontload retries after unindexed and failed or empty results, but deduplicates success', async () => {
  const harness = createHarness()
  const project = makeProject('retry')
  const { agent, injected } = makeAgent(project)
  const text = exploreText('retryFlow')

  await submit(harness, agent, text)
  assert.equal(harness.calls.length, 0, 'an unindexed project is a silent no-op')

  addIndex(project)
  await submit(harness, agent, text)
  assert.equal(harness.calls.length, 1, 'the same text can retry after indexing')
  harness.calls[0].finish({ stdout: usefulResult() })
  await settle()
  assert.equal(injected.length, 1, 'a useful result is injected')

  await submit(harness, agent, text)
  assert.equal(harness.calls.length, 1, 'a successful prompt is deduplicated')
  assertSignals(harness.calls)

  for (const [label, result] of [
    ['CLI error', { exitCode: 1, stderr: 'temporary failure' }],
    ['empty output', { stdout: '' }],
    ['no relevant code', { stdout: 'No relevant code found for "retryFlow"' }]
  ]) {
    const project2 = makeProject(label.replaceAll(' ', '-'))
    addIndex(project2)
    const next = makeAgent(project2, `agent-${label}`)
    const retryText = `who calls retryFlow after ${label}?`
    await submit(harness, next.agent, retryText)
    const first = harness.calls.at(-1)
    first.finish(result)
    await settle()
    assert.equal(next.injected.length, 0, `${label} is not injected`)
    await submit(harness, next.agent, retryText)
    assert.equal(harness.calls.filter((call) => call.argv.includes('explore') && call.cwd === project2).length, 2, `${label} can retry immediately`)
    harness.calls.at(-1).finish({ stdout: usefulResult() })
    await settle()
  }
  assertSignals(harness.calls)
})

test('frontload coalesces concurrent duplicate prompts and bounds multi-repo probes', async () => {
  const workspace = createWorkspace()
  const harness = createHarness()
  const { agent, injected } = makeAgent(workspace)
  const duplicate = exploreText('concurrentFlow')
  await submit(harness, agent, duplicate)
  const first = harness.calls.length
  await submit(harness, agent, duplicate, { append: true })
  assert.equal(harness.calls.length, first, 'concurrent duplicate text creates one request')
  harness.calls[0].finish({ stdout: '' })
  await settle(8)
  assert.equal(injected.length, 0, 'empty exploration is not injected')

  const budgetHarness = createHarness({
    autoOutput(call) {
      if (call.argv.includes('query')) return { stdout: '[]' }
      if (call.argv.includes('explore')) return { stdout: '' }
      return { stdout: '{}' }
    }
  })
  const beforeTokens = budgetHarness.calls.length
  const tokenPrompt = 'alphaBeta betaGamma gammaDelta deltaEpsilon epsilonZeta'
  await submit(budgetHarness, makeAgent(workspace, 'token-agent').agent, tokenPrompt)
  await settle(8)
  const tokenCalls = budgetHarness.calls.slice(beforeTokens)
  assert.equal(tokenCalls.length, 0, 'tokens alone never launch cross-repo probes')

  const beforeExplore = budgetHarness.calls.length
  await submit(budgetHarness, makeAgent(workspace, 'explore-agent').agent, exploreText('emptyWorkspace'))
  await settle(8)
  const exploreCalls = budgetHarness.calls.slice(beforeExplore)
  assert.equal(exploreCalls.length, 6, 'empty structural exploration stops at six members')
  assertSignals([...harness.calls, ...budgetHarness.calls])
})

test('frontload prioritizes named members in prompt order before a large same-file hit', async () => {
  const workspace = createWorkspace()
  for (const [prompt, expected] of [
    ['谁调用了 member-7 仓中的 main？', ['member-7']],
    ['Who calls main in member-7/src/main.ts and member-6\\src\\main.ts?', ['member-7', 'member-6']]
  ]) {
    const harness = createHarness({ autoOutput: ({ cwd }) => ({
      stdout: usefulResult() + (basename(cwd) === 'member-0' ? 'x'.repeat(13000) : '')
    }) })
    const { agent, injected } = makeAgent(workspace)
    await submit(harness, agent, prompt)
    assert.deepEqual(harness.calls.map(c => basename(c.cwd)), expected)
    assert.ok(harness.calls.length <= 6)
    assert.equal(injected.length, 1)
    const body = injected[0].content[0].text
    assert.ok(body.includes(expected.map(name => `## ${name}\n${usefulResult()}`).join('\n\n')))
  }
})

test('long named hits share 12000 characters including headings, separators and truncation notices', async () => {
  const workspace = createWorkspace()
  for (const names of [['member-7'], ['member-7', 'member-6']]) {
    const harness = createHarness({ autoOutput: () => ({ stdout: usefulResult() + 'x'.repeat(13000) }) })
    const { agent, injected } = makeAgent(workspace)
    await submit(harness, agent, `Who calls main in ${names.join(' and ')}?`)
    assert.deepEqual(harness.calls.map(c => basename(c.cwd)), names)
    const text = injected[0].content[0].text
    const body = text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n</codegraph_context>'))
    assert.ok(body.length <= 12000)
    for (const name of names) assert.ok(body.includes(`## ${name}\n${usefulResult()}`))
    assert.equal(body.match(/truncated/g).length, names.length)
  }
})

test('frontload ignores member substrings and shares a single deadline even for a named miss', async (t) => {
  const names = ['alpha', 'beta', 'delta', 'gamma', 'lambda', 'omega', 'api', 'app']
  const orders = []
  for (const [aliases, prompt] of [
    [names, 'Who calls main?'],
    [names.toReversed(), 'Who calls apiClient from wrapper in api-old?']
  ]) {
    const harness = createHarness({ autoOutput: () => ({ stdout: 'No relevant code found' }) })
    const { agent, injected } = makeAgent(createWorkspace(aliases))
    await submit(harness, agent, prompt)
    assert.equal(injected.length, 0)
    assert.equal(harness.calls.length, 6)
    orders.push(harness.calls.map(c => basename(c.cwd)))
  }
  assert.deepEqual(orders[1], orders[0])

  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const harness = createHarness({ autoOutput() {
    now += 45001
    return { stdout: 'Found 0 symbols' }
  } })
  const { agent, injected } = makeAgent(createWorkspace(names))
  await submit(harness, agent, 'Who calls main in omega?')
  assert.deepEqual(harness.calls.map(c => basename(c.cwd)), ['omega'])
  assert.equal(injected.length, 0)
})

test('frontload drops stale slow results after replacement, disposal, or directory change', async () => {
  const harness = createHarness()
  const firstProject = makeProject('stale-first')
  const secondProject = makeProject('stale-second')
  addIndex(firstProject)
  addIndex(secondProject)

  const replacement = makeAgent(firstProject, 'replacement-agent')
  await submit(harness, replacement.agent, exploreText('oldPrompt'))
  const oldReplacement = harness.calls.at(-1)
  await submit(harness, replacement.agent, exploreText('newPrompt'))
  oldReplacement.finish({ stdout: usefulResult() })
  await settle()
  assert.equal(replacement.injected.length, 0, 'a replaced prompt cannot inject a stale result')
  harness.calls.at(-1).finish({ stdout: '' })
  await settle()

  const disposed = makeAgent(firstProject, 'disposed-agent')
  await submit(harness, disposed.agent, exploreText('disposedPrompt'))
  const oldDisposed = harness.calls.at(-1)
  harness.emit('agent/disposed', { agent: disposed.agent })
  oldDisposed.finish({ stdout: usefulResult() })
  await settle()
  assert.equal(disposed.injected.length, 0, 'a disposed agent cannot receive a late result')

  const moved = makeAgent(firstProject, 'moved-agent')
  await submit(harness, moved.agent, exploreText('movedPrompt'))
  const oldMoved = harness.calls.at(-1)
  moved.agent.session.header.cwd = secondProject
  oldMoved.finish({ stdout: usefulResult() })
  await settle()
  assert.equal(moved.injected.length, 0, 'a directory change invalidates a late result')
  assertSignals(harness.calls)
})

test('only structural questions trigger automatic exploration', async () => {
  const project = makeProject('gate')
  addIndex(project)
  const { agent } = makeAgent(project)
  const harness = createHarness()
  for (const text of ['明天去哪里吃饭？', 'Where is lunch today?', 'how does a bicycle work?', 'Locate the fetchQuote definition.']) {
    await submit(harness, agent, text)
  }
  assert.equal(harness.calls.length, 0)
  await submit(harness, agent, 'Trace fetchQuote in checkout')
  assert.equal(harness.calls.length, 1)
  harness.calls[0].finish({ stdout: usefulResult() })
  await settle()
})

test('database and WAL changes bypass dedup; unrelated metadata does not', async () => {
  const project = makeProject('index-change')
  addIndex(project)
  const db = join(project, '.codegraph', 'codegraph.db')
  const harness = createHarness({ autoOutput: () => ({ stdout: usefulResult() }) })
  const { agent, injected } = makeAgent(project)
  const repeat = () => submit(harness, agent, exploreText('indexVersionFlow'))
  await repeat()
  writeFileSync(`${db}-shm`, 'transient reader state')
  writeFileSync(`${db}-wal`, '')
  await repeat()
  assert.equal(injected.length, 1)
  writeFileSync(db, 'a new database')
  await repeat()
  writeFileSync(`${db}-wal`, 'committed pages')
  await repeat()
  await repeat()
  assert.equal(injected.length, 3)
  harness.emit('agent/disposed', { agent })
  await repeat()
  assert.equal(injected.length, 4, 'disposal clears previous successes')
  assert.equal(harness.calls.length, 4)
})

test('stale results cannot inject or delete a replacement reservation', async () => {
  const project = makeProject('index-pending')
  addIndex(project)
  const db = join(project, '.codegraph', 'codegraph.db')
  const harness = createHarness()
  const { agent, injected } = makeAgent(project)
  const repeat = () => submit(harness, agent, exploreText('pendingIndexFlow'))
  await repeat()
  writeFileSync(db, 'second')
  harness.calls[0].finish({ stdout: usefulResult() })
  await settle()
  assert.equal(injected.length, 0)
  await repeat()
  writeFileSync(db, 'third')
  await repeat()
  harness.calls[1].finish({ stdout: usefulResult() })
  await settle()
  await repeat()
  assert.equal(harness.calls.length, 3)
  harness.calls[2].finish({ stdout: usefulResult() })
  await settle()
  assert.equal(injected.length, 1)
})

test('a changed member or a newly indexed member refreshes the whole workspace', async () => {
  const workspace = createWorkspace()
  const db = join(workspace, 'member-1', '.codegraph', 'codegraph.db')
  const harness = createHarness({ autoOutput: () => ({ stdout: usefulResult() }) })
  const { agent, injected } = makeAgent(workspace)
  const repeat = () => submit(harness, agent, exploreText('memberFlow'))
  await repeat()
  await repeat()
  assert.equal(injected.length, 1)
  writeFileSync(db, 'updated member')
  await repeat()
  rmSync(db)
  await repeat()
  assert.equal(injected.length, 3)
  assert.doesNotMatch(injected.at(-1).content[0].text, /## member-1/)
  addIndex(join(workspace, 'member-1'))
  await repeat()
  assert.equal(injected.length, 4)
  assert.match(injected.at(-1).content[0].text, /## member-1/)
})
