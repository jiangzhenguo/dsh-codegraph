import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { testWorkspace } from '../cli.mjs'
import { makeAgent, mount, pluginVersions, prepare } from './run.mjs'
import { evidenceFiles } from './samples.mjs'

const definition = 'export function priceRoute() { return 1 }\n'
const caller = definition + 'export function invoice() { return priceRoute() }\n'
const both = ['web/api/src/route.js:2', 'mobile/api/src/route.js:2']
const workspaces = [
  {
    members: ['a', 'b'],
    sources: { 'a/src/route.js': definition, 'b/src/route.js': caller },
    cases: [
      ['article', 'Who calls a shared priceRoute?', ['b/src/route.js:2']],
      ['definition', '只看 a 仓的 priceRoute 定义', ['a/src/route.js:1']],
      ['source', '只看 a 仓的 priceRoute 源码定义', ['a/src/route.js:1']]
    ]
  },
  {
    members: ['web/api', 'mobile/api'],
    sources: { 'web/api/src/route.js': caller, 'mobile/api/src/route.js': caller },
    cases: [
      ['path', '只看 web/api 的 priceRoute 调用方', [both[0]]],
      ['leaf', '查找 api 的 priceRoute 调用方', both],
      ['across', '跨仓找出 priceRoute 的所有调用方，包括 web/api', both]
    ]
  }
]

export async function scope({ baseline } = {}) {
  const plugins = await pluginVersions(baseline)
  const rows = []
  let cli
  for (const { members, sources, cases } of workspaces) {
    const root = testWorkspace()
    cli = await prepare(root, sources, members)
    const cwd = join(root, 'workspace')
    for (const [version, install] of plugins) {
      for (const mode of ['manual', 'prefetch']) {
        const auto = mode === 'prefetch'
        for (const [id, prompt, expected] of cases) {
          const visited = []
          const query = mount(auto ? 'core-on' : 'core-off', install, argv => {
            visited.push(relative(cwd, argv[argv.indexOf('--path') + 1]).replaceAll('\\', '/'))
          })
          const { text, ...counts } = await query(makeAgent(cwd), { id, prompt, term: 'priceRoute' }, { fallback: !auto })
          const actual = [...evidenceFiles(text, members)].flatMap(([path, lines]) => [...lines].map(line => `${path}:${line}`))
          const skipped = members.filter(name => !visited.includes(name))
          rows.push({ version, mode, id, prompt, expected, actual, visited, skipped,
            skipReason: !visited.length ? 'not triggered' : skipped.length ? 'early stop' : null,
            complete: expected.every(line => actual.includes(line)), ...counts })
        }
      }
    }
  }
  return { cli, node: process.version, rows }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { baseline: { type: 'string' } } })
  console.log(JSON.stringify(await scope(values), null, 2))
}
