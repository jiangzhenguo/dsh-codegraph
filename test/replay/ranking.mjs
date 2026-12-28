import { mkdirSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { apply } from '../../lib/index.js'
import { testWorkspace } from '../cli.mjs'
import { makeAgent, mount, prepare, summarize } from './run.mjs'
import { evidenceFiles } from './samples.mjs'

// All eight indexes expose the same symbol, relative path and line. Only the member disambiguates them.
const members = [...'abcdefgh']
const sources = Object.fromEntries(members.map(name => [`${name}/src/route.js`,
  `export function priceRoute(quote) {\n  return '${name === 'a' ? 'x'.repeat(9600) : name}' + quote.title\n}\n`]))
const cases = [
  { id: 'last', cwd: 'workspace', targets: ['h'] },
  { id: 'first', cwd: 'reordered', targets: ['h'] },
  { id: 'both', cwd: 'workspace', targets: ['h', 'g'] }
]

export function score(text, aliases, expected) {
  const files = evidenceFiles(text, aliases)
  const order = [...files.keys()]
  const ranks = expected.map(location => {
    const [path, line] = location.split(':')
    return files.get(path)?.has(line) ? order.indexOf(path) + 1 : null
  })
  const complete = ranks.every(rank => rank !== null)
  return { ranks, complete, top3: ranks.length === 1 ? complete && ranks[0] <= 3 : null }
}

export async function ranking({ baseline, rounds = 2 } = {}) {
  const root = testWorkspace()
  const cli = await prepare(root, sources, members)
  // Rename the other links, not merely their creation order: h moves from last to first.
  const aliases = { workspace: members, reordered: [...'ijklmnoh'] }
  mkdirSync(join(root, 'reordered'))
  for (const [i, name] of members.entries()) {
    symlinkSync(join(root, name), join(root, 'reordered', aliases.reordered[i]), process.platform === 'win32' ? 'junction' : 'dir')
  }
  const plugins = []
  if (baseline) {
    const previous = await import(pathToFileURL(resolve(baseline)))
    if (typeof previous.apply !== 'function') throw new Error('Baseline must export apply()')
    plugins.push(['baseline', previous.apply])
  }
  plugins.push(['candidate', apply])
  const rows = [], summary = []
  for (const [version, install] of plugins) {
    for (const mode of ['manual', 'prefetch']) {
      const auto = mode === 'prefetch'
      const query = mount(auto ? 'core-on' : 'core-off', install)
      for (let round = 1; round <= rounds; round++) {
        const batch = []
        for (const { id, cwd, targets } of cases) {
          const agent = makeAgent(join(root, cwd))
          const sample = { id, prompt: `请列出 ${targets.join(' 和 ')} 仓中 priceRoute 的源码定义行。`, term: 'priceRoute' }
          const start = performance.now()
          const { text, ...counts } = await query(agent, sample, { fallback: !auto })
          const totalMs = Math.round(performance.now() - start)
          const result = score(text, aliases[cwd], targets.map(name => `${name}/src/route.js:1`))
          batch.push({ version, mode, round, id, ...counts, totalMs, ...result })
        }
        rows.push(...batch)
        const { totalMs, cliCalls, injectedChars, inputTokens, answerHitRate } = summarize(batch)
        const singles = batch.filter(row => row.top3 !== null), multi = batch.filter(row => row.top3 === null)
        summary.push({ version, mode, phase: round === 1 ? 'cold' : 'hot', totalMs, cliCalls, injectedChars,
          inputTokens, answerHitRate, top3: `${singles.filter(row => row.top3).length}/${singles.length}`,
          complete: `${multi.filter(row => row.complete).length}/${multi.length}` })
      }
    }
  }
  return { cli, node: process.version, summary, rows }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { baseline: { type: 'string' } } })
  console.log(JSON.stringify(await ranking(values), null, 2))
}
