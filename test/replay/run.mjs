import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, globSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { apply } from '../../lib/index.js'
import { subprocessService, testWorkspace } from '../cli.mjs'
import { answerHit, files, hasEvidence, indexedMembers, samples } from './samples.mjs'

const modes = ['files', 'core-off', 'core-on']

export function summarize(rows) {
  const values = key => rows.map(row => row[key]).filter(value => value != null)
  const sum = key => values(key).reduce((a, b) => a + b, 0)
  function percentiles(key) {
    const times = values(key).sort((a, b) => a - b)
    const rank = p => times[Math.ceil(times.length * p) - 1]
    return times.length ? { p50: rank(0.5), p95: rank(0.95) } : null
  }
  const answers = values('answerHit')
  return {
    count: rows.length, firstEvidenceMs: percentiles('firstEvidenceMs'), totalMs: percentiles('totalMs'),
    evidenceCount: values('firstEvidenceMs').length, cliCalls: sum('cliCalls'), autoCalls: sum('autoCalls'),
    injectedChars: sum('injectedChars'), falseInjections: rows.filter(row => row.falseInjection).length,
    inputTokens: values('inputTokens').length === rows.length ? sum('inputTokens') : null,
    answerHitRate: answers.length ? answers.filter(Boolean).length / answers.length : null
  }
}

export async function prepare(root, sources = files, members = indexedMembers) {
  for (const [path, source] of Object.entries(sources)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), source)
  }
  const exe = await subprocessService.resolveExecutable('codegraph')
  async function cli(...args) {
    const proc = subprocessService.spawn({ argv: [exe, ...args], cwd: root })
    const { exitCode } = await proc.done
    if (exitCode !== 0) throw new Error(proc.collected.stderr.readFrom().text)
    return proc.collected.stdout.readFrom().text.trim()
  }
  mkdirSync(join(root, 'workspace'))
  for (const member of members) {
    const path = join(root, member)
    await cli('init', '-y', path)
    if (!existsSync(join(path, '.codegraph/codegraph.db'))) throw new Error(`No index for ${member}`)
    const link = join(root, 'workspace', member)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(path, link, process.platform === 'win32' ? 'junction' : 'dir')
  }
  return cli('--version')
}

// A scripted grep → numbered read. The search term is fixed by the task, never by the expected lines.
function readMatches(cwd, term) {
  const members = basename(cwd) === 'workspace' ? indexedMembers.map(name => name + '/') : ['']
  const hits = []
  for (const prefix of members) {
    for (const file of globSync('src/*.js', { cwd: join(cwd, prefix) }).sort()) {
      const path = prefix + file.replaceAll('\\', '/')
      const source = readFileSync(join(cwd, path), 'utf8')
      if (!source.includes(term)) continue
      hits.push(source.trimEnd().split('\n').map((line, i) => `${path}:${i + 1}: ${line}`).join('\n'))
    }
  }
  return hits.join('\n\n')
}

export function makeAgent(cwd) {
  return {
    session: { header: { cwd } }, inbox: {},
    inject(message) { this.context = message.content[0].text }
  }
}

export async function pluginVersions(baseline) {
  const plugins = []
  if (baseline) {
    const previous = await import(pathToFileURL(resolve(baseline)))
    if (typeof previous.apply !== 'function') throw new Error('Baseline must export apply()')
    plugins.push(['baseline', previous.apply])
  }
  plugins.push(['candidate', apply])
  return plugins
}

export function mount(mode, install = apply, onSpawn) {
  const tools = {}, events = {}, calls = []
  const subprocess = {
    ...subprocessService,
    spawn(spec) {
      onSpawn?.(spec.argv)
      const proc = subprocessService.spawn(spec)
      calls.push(proc.done)
      return proc
    }
  }
  if (mode !== 'files') install({
    tools: { register(tool) { tools[tool.name] = tool } },
    on(event, handle) { events[event] = handle },
    get(name) { if (name === 'subprocess') return subprocess }
  }, { guideSearch: false, frontload: mode === 'core-on' })

  return async (agent, sample, { fallback = true } = {}) => {
    calls.length = 0
    const message = { id: sample.id, role: 'user', content: [{ type: 'text', text: sample.prompt }] }
    agent.inbox.nextTurn = [message]
    events['agent/inbox/inserted']?.({ agent, message })
    // Drain the fire-and-forget listener, including probes that schedule another CLI call.
    let autoCalls = 0
    if (mode === 'core-on') {
      await setImmediate()
      while (autoCalls < calls.length) {
        await calls[autoCalls++]
        await setImmediate()
      }
    }
    const injected = agent.context || ''
    let text = injected
    if (fallback && !text && sample.term) {
      // Index availability is fixed at setup. CLI status can walk out of an unindexed fixture.
      text = mode === 'files' || sample.cwd === 'unindexed'
        ? readMatches(agent.session.header.cwd, sample.term)
        : await tools.codegraph_explore.execute({ query: sample.prompt }, { agent, signal: AbortSignal.timeout(60000) })
    }
    for (const call of calls) {
      if ((await call).exitCode !== 0) throw new Error(`CLI failed: ${mode}/${sample.id}`)
    }
    return { text, autoCalls, cliCalls: calls.length, injectedChars: injected.length }
  }
}

// No network or model dependency in the default run. Count the tokens actually evaluated, not characters.
async function localModel(modelPath) {
  const { getLlama, LlamaChatSession, LlamaLogLevel } = await import('node-llama-cpp')
  const llama = await getLlama({ gpu: false, build: 'never', skipDownload: true, logLevel: LlamaLogLevel.error })
  const model = await llama.loadModel({ modelPath: resolve(modelPath) })
  const context = await model.createContext({ contextSize: 4096 })
  const sequence = context.getSequence()
  let session
  return {
    async ask(sample, text) {
      if (!sample.followUp) {
        session?.dispose({ disposeSequence: false })
        await sequence.clearHistory()
        session = new LlamaChatSession({
          contextSequence: sequence,
          systemPrompt: 'Use the source evidence. Reply only with the requested file:line references, one per line. Include the repository prefix for multiple repositories. For non-code questions reply NONE.'
        })
      }
      const meter = sequence.tokenMeter
      const before = meter.getState()
      const answer = await session.prompt(`${text}\n\n${sample.prompt}`, { temperature: 0, seed: 1, maxTokens: 64 })
      return { inputTokens: meter.diff(before).usedInputTokens, answer }
    },
    async dispose() { await llama.dispose() }
  }
}

export async function replay({ rounds, model }) {
  if (!Number.isSafeInteger(rounds) || rounds < 2) throw new Error('--rounds requires an integer >= 2')
  const root = testWorkspace()
  const cli = await prepare(root)
  const llm = model ? await localModel(model) : null
  const rows = [], summary = []
  const queries = new Map()
  try {
    for (let round = 1; round <= rounds; round++) {
      const phase = round === 1 ? 'cold' : 'hot'
      for (const mode of modes) {
        let agent, query
        for (const sample of samples) {
          if (!sample.followUp) {
            const key = `${mode}/${sample.id}`
            if (round === 1) queries.set(key, mount(mode))
            query = queries.get(key)
            agent = makeAgent(join(root, sample.cwd))
          }
          agent.context = ''
          const start = performance.now()
          const { text, ...counts } = await query(agent, sample)
          const elapsed = () => Number((performance.now() - start).toFixed(3))
          const received = elapsed()
          const result = await llm?.ask(sample, text)
          rows.push({
            mode, phase, round, id: sample.id, ...counts, totalMs: elapsed(),
            firstEvidenceMs: sample.expected.some(location => hasEvidence(text, location)) ? received : null,
            falseInjection: !sample.term && counts.injectedChars > 0,
            inputTokens: result?.inputTokens ?? null,
            answerHit: result && sample.expected.length ? answerHit(result.answer, sample.expected) : null
          })
        }
      }
    }
  } finally {
    await llm?.dispose()
  }
  for (const phase of ['cold', 'hot']) {
    for (const mode of modes) {
      summary.push({ mode, phase, ...summarize(rows.filter(row => row.mode === mode && row.phase === phase)) })
    }
  }
  return {
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    fixtures: createHash('sha256').update(JSON.stringify({ files, samples })).digest('hex'),
    node: process.version, cli, model: model ? basename(model) : null, rounds, summary, rows
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    rounds: { type: 'string', default: '2' }, model: { type: 'string' }
  } })
  const report = await replay({ rounds: Number(values.rounds), model: values.model })
  console.log(JSON.stringify(report, null, 2))
}
