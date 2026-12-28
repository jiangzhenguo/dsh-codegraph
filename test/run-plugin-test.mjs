// dsh-codegraph runtime test harness
// Loads the installed plugin's actual lib/index.js, mounts stub cordis
// services (tools/subprocess/shell), calls apply(), and exercises every
// registered tool against the real `codegraph` CLI on a real test project.
//
// The plugin imports `defineTool` from @deepseek-ai/dsh-tools and
// `createUserMessage` from @deepseek-ai/dsh-llm. Those are REAL peer
// dependencies, not stubs: resolution goes through node_modules, so whichever
// DSH version the harness installs is the version whose argument validation,
// Config schema, and message factory the plugin is exercised against. That is
// what makes this suite a cross-version gate — see section 0 below.
import assert from 'node:assert/strict'
import { runProc, subprocessService, testWorkspace } from './cli.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { existsSync, readFileSync, realpathSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import semver from 'semver'

const __dirname = dirname(fileURLToPath(import.meta.url))

// --- locate the installed plugin -----------------------------------------
const profileNodeModules = process.env.CG_PROFILE_NM
const pluginRoot = profileNodeModules
  ? resolve(profileNodeModules, existsSync(join(profileNodeModules, '@jiangzhenguo/dsh-codegraph'))
    ? '@jiangzhenguo/dsh-codegraph' : 'dsh-codegraph')
  : join(__dirname, '..')
// pathToFileURL, not a bare path: on Windows `pluginRoot` is an absolute
// `D:\…` path and the ESM loader rejects it (ERR_UNSUPPORTED_ESM_URL_SCHEME).
const plugin = await import(pathToFileURL(join(pluginRoot, 'lib/index.js')).href)

const shellService = {
  resolve({ command, workdir }) {
    return { command, workdir }
  },
  async run(spec) {
    const r = await runProc(['/bin/bash', '-c', spec.command], spec.workdir)
    return { exitCode: r.exitCode, stdout: { text: r.stdout }, stderr: { text: r.stderr } }
  }
}

// --- stub cordis context --------------------------------------------------
const registeredTools = []
const promptSections = []
const listeners = []

const ctx = {
  tools: {
    register(tool) {
      registeredTools.push(tool)
    }
  },
  systemPrompt: {
    section(sec) {
      promptSections.push(sec)
      return () => {}
    }
  },
  on(event, handler) {
    listeners.push({ event, handler })
    return () => {}
  },
  get(name) {
    if (name === 'subprocess') return subprocessService
    if (name === 'shell') return shellService
    return undefined
  }
}

// --- apply the plugin ------------------------------------------------------
const fixture = { path: testWorkspace() }
const sessionCwd = join(fixture.path, 'cg-test-proj')

// The fixture project MUST exist on disk before any tool runs.
//
// The plugin spawns the CLI with `cwd: <project root>`, defaulting to the
// session cwd. `spawn` with a directory that does not exist fails with
// ENOENT — and Node reports that error against the COMMAND path
// ("spawn /path/to/codegraph ENOENT"), not the cwd, so it reads exactly like a
// missing binary. That misdirection cost real debugging time on CI, where the
// runner starts with a clean /tmp and tests 5-13 all ran before `init` had
// created the directory. A real session cwd always exists, so this is purely a
// fixture-setup concern: create the project up front.
function ensureFixtureProject() {
  const files = {
    'src/math.ts': [
      'export function multiply(a: number, b: number): number {',
      '  return a * b',
      '}',
      '',
      'export function double(x: number): number {',
      '  return multiply(x, 2)',
      '}',
      '',
      'export function add(a: number, b: number): number {',
      '  return a + b',
      '}',
      ''
    ].join('\n'),
    'src/index.ts': [
      "import { double, add } from './math'",
      '',
      'export function main(): number {',
      '  return double(21) + add(1, 2)',
      '}',
      ''
    ].join('\n')
  }
  mkdirSync(join(sessionCwd, 'src'), { recursive: true })
  for (const [rel, body] of Object.entries(files)) {
    const target = join(sessionCwd, rel)
    // Leave an existing index/source alone on a re-run, but make sure the
    // tree is present either way.
    if (!existsSync(target)) writeFileSync(target, body)
  }
}
ensureFixtureProject()

// A second fixture INSIDE the session cwd, addressed by its bare name. This is
// the shape that shipped broken in 1.2.2: the name reached spawn() as a cwd and
// was resolved against the harness process's own cwd, not the session's.
const REL_PROJECT = 'cg-rel-proj'
const relProjectDir = join(sessionCwd, REL_PROJECT)
// A name that must never exist under the session workspace; see section 13d.
const MISSING_PROJECT = 'cg-no-such-proj-xyz'
mkdirSync(join(relProjectDir, 'src'), { recursive: true })
if (!existsSync(join(relProjectDir, 'src/rel.ts'))) {
  writeFileSync(join(relProjectDir, 'src/rel.ts'), 'export function relFn(x: number): number {\n  return x + 1\n}\n')
}

function makeExec() {
  const aborted = { value: false }
  let signal
  const ctrl = new AbortController()
  return {
    agent: { session: { header: { cwd: sessionCwd } } },
    signal: ctrl.signal,
    abort() {
      aborted.value = true
      ctrl.abort()
    }
  }
}

function results() {
  let pass = 0
  let fail = 0
  return {
    ok(label, detail) {
      pass++
      console.log(`  ✅ ${label}${detail ? ' — ' + detail : ''}`)
    },
    bad(label, detail) {
      fail++
      console.log(`  ❌ ${label}${detail ? ' — ' + detail : ''}`)
    },
    get tally() {
      return { pass, fail }
    }
  }
}

let pass = 0
let fail = 0
const ok = (l, d) => { pass++; console.log(`  ✅ ${l}${d ? ' — ' + d : ''}`) }
const bad = (l, d, e) => { fail++; console.log(`  ❌ ${l}${d ? ' — ' + d : ''}${e ? '\n     ↳ ' + e : ''}`) }
const call = async (name, args) => {
  const tool = registeredTools.find((t) => t.name === name)
  if (!tool) throw new Error(`tool not registered: ${name}`)
  const exec = makeExec()
  const raw = await tool.execute(args, exec)
  exec.abort()
  return raw
}

console.log('\n=== 0) installed DSH version + compatibility gate ===')
{
  const pluginRequire = createRequire(realpathSync(join(pluginRoot, 'lib/index.js')))
  const toolsVersion = pluginRequire('@deepseek-ai/dsh-tools/package.json').version
  const llmVersion = pluginRequire('@deepseek-ai/dsh-llm/package.json').version
  if (toolsVersion === llmVersion) ok(`plugin resolves dsh-tools and dsh-llm ${toolsVersion}`)
  else bad('plugin resolves mismatched peers', `tools=${toolsVersion}, llm=${llmVersion}`)

  // Newer DSH checks engines.dsh, older hosts check the peers. Match DSH's
  // prerelease semantics, including the lower bound within the 0.4 line.
  const manifest = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
  const declaredRanges = [
    ['engines.dsh', manifest.engines.dsh],
    ...Object.entries(manifest.peerDependencies).filter(([n]) => n === '@deepseek-ai/dsh' || n.startsWith('@deepseek-ai/dsh-'))
  ]
  const releases = ['0.1.5-rc.3', '0.2.0-rc.2', '0.3.0-rc.1', '0.4.0-rc.1']
  for (const peer of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-llm']) {
    for (const version of releases) {
      if (semver.satisfies(version, manifest.peerDependencies[peer])) ok(`npm accepts ${peer}@${version}`)
      else bad(`npm rejects ${peer}@${version}`)
    }
  }
  const accepts = (range, version) => semver.satisfies(version, range, { includePrerelease: true })
  for (const version of new Set([...releases, '0.2.0', '0.2.5', '0.3.0', '0.4.0', toolsVersion])) {
    const blocked = declaredRanges.filter(([, range]) => !accepts(range, version)).map(([n]) => n)
    if (blocked.length === 0) ok(`declared ranges admit DSH ${version} (install gate passes)`)
    else bad(`declared ranges REJECT DSH ${version} — \`dsh plugin add\` would hard-fail the install`, blocked.join(', '))
  }
  for (const version of ['0.4.0-alpha.3', '0.5.0-alpha.1', '0.5.0']) {
    if (declaredRanges.some(([, range]) => accepts(range, version))) bad(`unexpected support for DSH ${version}`)
    else ok(`declared ranges exclude DSH ${version}`)
  }
}

console.log('\n=== 1) plugin.apply mounts (surface: full — exercises every tool) ===')
try {
  plugin.apply(ctx, { surface: 'full', frontload: true })
  ok('apply(ctx) did not throw')
} catch (e) {
  bad('apply(ctx) threw', null, e.message)
  process.exit(1)
}

console.log('\n=== 1b) default surface is "core": only status/init/sync/explore register ===')
{
  const coreTools = []
  const coreSections = []
  const ctxCore = {
    tools: { register(t) { coreTools.push(t) } },
    systemPrompt: { section(s) { coreSections.push(s); return () => {} } },
    on() { return () => {} },
    get(n) { return n === 'subprocess' ? subprocessService : n === 'shell' ? shellService : undefined }
  }
  plugin.apply(ctxCore)
  const coreNames = coreTools.map((t) => t.name).sort()
  const expected = ['codegraph_explore', 'codegraph_init', 'codegraph_status', 'codegraph_sync']
  if (JSON.stringify(coreNames) === JSON.stringify(expected)) {
    ok('core surface registers exactly status/init/sync/explore', coreNames.join(', '))
  } else {
    bad('core surface should register exactly 4 tools', `got [${coreNames.join(', ')}]`)
  }
  const mentioned = new Set([
    ...coreSections.flatMap((s) => [...String(s.text || '').matchAll(/codegraph_[a-z]+/g)].map((m) => m[0])),
    ...coreTools.flatMap((t) => [...String(t.description || '').matchAll(/codegraph_[a-z]+/g)].map((m) => m[0]))
  ])
  const unknown = [...mentioned].filter((name) => !coreNames.includes(name))
  if (unknown.length === 0) ok('core guidance and descriptions mention only registered tools')
  else bad('core guidance/descriptions mention unregistered tools', unknown.join(', '))
  if (coreSections.find((s) => s.name === 'tool:codegraph')) ok('core surface still injects the prompt guidance')
  else bad('core surface must still inject tool:codegraph section')
}

console.log('\n=== 2) systemPrompt guidance injected (prefer codegraph for code search) ===')
const cg = promptSections.find((s) => s.name === 'tool:codegraph')
if (cg) {
  ok(`injected section "tool:codegraph"`, `order=${cg.order}, text.length=${cg.text.length}`)
  if (cg.order < 100) ok(`order ${cg.order} < 100 → renders before grep/glob/read`, null)
  else bad('order should be < 100 (before read=100/grep=104)', `got ${cg.order}`)
  if (/codegraph_status/.test(cg.text) && /codegraph_explore/.test(cg.text) && /INSTEAD of grep\/glob\/read/.test(cg.text)) {
    ok('guidance is imperative: MUST use explore INSTEAD of grep/glob/read, names status/explore')
  } else {
    bad('guidance text should instruct codegraph_* usage (status/explore, imperative)')
  }
  if (/Anti-patterns/.test(cg.text) && /not indexed/.test(cg.text)) ok('guidance carries anti-patterns + unindexed stop rule')
  else bad('guidance should carry anti-patterns and the unindexed stop rule')
  if (!/codegraph_query|codegraph_node|codegraph_callers/.test(cg.text)) ok('guidance names only core-surface tools')
  else bad('guidance should name only core-surface tools (query/node/callers are full-surface)')
} else {
  bad('no "tool:codegraph" systemPrompt section injected')
}

console.log('\n=== 3) config: guideSearch:false registers tools without the prompt guidance ===')
const tools2 = []
const sections2 = []
const ctx2 = {
  tools: { register(t) { tools2.push(t) } },
  systemPrompt: { section(s) { sections2.push(s); return () => {} } },
  on() { return () => {} },
  get(n) { return n === 'subprocess' ? subprocessService : n === 'shell' ? shellService : undefined }
}
plugin.apply(ctx2, { guideSearch: false, surface: 'full' })
if (tools2.length === 13) ok('13 tools registered with guideSearch:false (untouched)')
else bad('tools should still register with guideSearch:false', `got ${tools2.length}`)
if (sections2.find((s) => s.name === 'tool:codegraph')) {
  bad('guideSearch:false must NOT inject tool:codegraph section')
  ok(`  ...still registered`, sections2[0] ? `sections=${sections2.length} (${sections2[0].name})` : 'no sections')
} else {
  ok('guideSearch:false skips the tool:codegraph prompt section', `sections=${sections2.length}`)
}

console.log('\n=== 4) tool registration (surface: full → expect 13 codegraph_* tools) ===')
const names = registeredTools.map((t) => t.name).sort()
const codeTools = names.filter((n) => n.startsWith('codegraph_'))
console.log('   registered:', names.join(', '))
if (codeTools.length === 13) ok(`13 codegraph_* tools registered`, codeTools.join(', '))
else bad(`expected 13 codegraph_* tools, got ${codeTools.length}`, null)

console.log('\n=== 4b) ToolDefinition shape matches the DSH tool contract ===')
{
  // defineTool is the REAL one from the installed dsh-tools, so a definition
  // that survives this block is a definition the registry accepts.
  const probe = registeredTools.find((t) => t.name === 'codegraph_status')
  for (const field of ['name', 'description', 'parameters', 'output', 'execute']) {
    if (probe[field] !== undefined) ok(`definition exposes "${field}"`)
    else bad(`definition missing required DSH field "${field}"`)
  }
  if (typeof probe.execute === 'function') ok('execute is a function')
  else bad('execute must be a function')

  // output.render is the Native projection; it receives the RAW call args,
  // which may be malformed (0.3.x validates before execute but the projection
  // still sees unvalidated values on replay). It must not throw and must
  // return blocks.
  try {
    const blocks = probe.output.render({}, 'status-text')
    if (Array.isArray(blocks) && blocks[0]?.type === 'text' && blocks[0].text === 'status-text') {
      ok('output.render returns ContentBlock[] for a plain string value')
    } else {
      bad('output.render should return [{type:"text", text}]', JSON.stringify(blocks))
    }
  } catch (e) {
    bad('output.render threw', null, e.message)
  }
  try {
    const blocks = probe.output.render({}, undefined)
    if (Array.isArray(blocks)) ok('output.render tolerates a non-string value (no throw)')
    else bad('output.render should always return an array')
  } catch (e) {
    bad('output.render must not throw on malformed input', null, e.message)
  }

  // presentCall must return a ToolCallView discriminated by `card`. Since
  // 0.2.0 this is a union ('generic' | 'terminal' | 'diff'), so an untagged
  // object is not a valid view; 0.3.x also drops the view for invalid logged
  // arguments (returns undefined) rather than failing the replay.
  try {
    const view = probe.presentCall({})
    if (view && view.card === 'terminal') ok('presentCall returns a tagged terminal ToolCallView (card: "terminal")')
    else bad('presentCall must return a card-tagged view', JSON.stringify(view))
    if (view && typeof view.title === 'string' && view.title.length > 0) ok('terminal view carries a non-empty title (the command line)')
    else bad('terminal view needs a non-empty title')
  } catch (e) {
    bad('presentCall threw', null, e.message)
  }

  // timeoutMs is optional metadata; when declared it must be a positive number.
  const withTimeout = registeredTools.filter((t) => t.timeoutMs !== undefined)
  if (withTimeout.length > 0 && withTimeout.every((t) => typeof t.timeoutMs === 'number' && t.timeoutMs > 0)) {
    ok(`${withTimeout.length} tools declare a positive timeoutMs budget`)
  } else if (withTimeout.length === 0) {
    ok('no tool declares timeoutMs (optional)')
  } else {
    bad('timeoutMs must be a positive number when declared')
  }
}

function simulatedPlugin(failPath, explore) {
  const tools = []
  const commands = []
  const sub = {
    async resolveExecutable() { return 'codegraph' },
    spawn({ argv }) {
      const command = argv[1]
      const pathFlag = argv.indexOf('--path')
      const target = pathFlag >= 0 ? argv[pathFlag + 1] : argv[argv.length - 1]
      commands.push({ command, target, argv: [...argv] })
      const result = command === 'explore' ? explore(target) : undefined
      const failed = result === null || (failPath !== undefined && realpathSync(target) === realpathSync(failPath))
      const text = result ?? (failed
        ? ''
        : command === 'status'
          ? JSON.stringify({ initialized: existsSync(join(target, '.codegraph', 'codegraph.db')), projectPath: target })
          : JSON.stringify({ command, target, hits: [{ name: 'multiply', filePath: 'src/math.ts', startLine: 1 }], detail: 'x'.repeat(2200) }))
      const collected = {
        stdout: { readFrom: () => ({ text }) },
        stderr: { readFrom: () => ({ text: failed ? 'simulated member failure' : '' }) }
      }
      return { collected, done: Promise.resolve({ exitCode: failed ? 1 : 0 }) }
    }
  }
  plugin.apply({
    tools: { register(tool) { tools.push(tool) } },
    get(name) { return name === 'subprocess' ? sub : undefined }
  }, { guideSearch: false, frontload: false, surface: 'full' })
  return { tools, commands }
}

console.log('\n=== 5) codegraph_status (unindexed, simulated CLI) ===')
{
  // Real CLI status can report the enclosing checkout's index, even 12 levels up.
  const { tools, commands } = simulatedPlugin()
  const status = JSON.parse(await tools.find(t => t.name === 'codegraph_status').execute({}, makeExec()))
  assert.equal(status.initialized, false)
  assert.equal(status.projectPath, sessionCwd)
  assert.equal(commands.length, 1)
  ok('unindexed status targets the fixture, not a parent index')
}

console.log('\n=== 6) codegraph_init (bootstrap the index) ===')
try {
  const out = await call('codegraph_init', {})
  console.log('   init output:', String(out).slice(0, 200))
  ok('codegraph_init ran')
} catch (e) {
  bad('codegraph_init', null, e.message)
}

console.log('\n=== 7) codegraph_status (indexed) ===')
try {
  const status = JSON.parse(await call('codegraph_status', {}))
  assert.equal(status.initialized, true)
  assert.equal(realpathSync(status.projectPath), realpathSync(sessionCwd))
  ok('real CLI reports the initialized fixture', status.projectPath)
} catch (e) {
  bad('codegraph_status after init', null, e.message)
}

console.log('\n=== 8) codegraph_query("multiply") ===')
try {
  const q = String(await call('codegraph_query', { search: 'multiply' }))
  console.log('   query:', q.slice(0, 260))
  ok('codegraph_query ran')
} catch (e) {
  bad('codegraph_query', null, e.message)
}

console.log('\n=== 9) codegraph_node("add") ===')
try {
  const n = String(await call('codegraph_node', { name: 'add' }))
  console.log('   node:', n.slice(0, 280))
  ok('codegraph_node ran')
} catch (e) {
  bad('codegraph_node', null, e.message)
}

console.log('\n=== 10) relation direction: main → double → multiply ===')
for (const [direction, expected] of [['callers', 'main'], ['callees', 'multiply']]) {
  const name = `codegraph_${direction}`
  const args = { symbol: 'double' }
  // Old CLIs can return no edges; verify dispatch even when the graph is empty.
  const { tools, commands } = simulatedPlugin()
  await tools.find(t => t.name === name).execute(args, makeExec())
  assert.deepEqual(commands.map(c => [c.command, c.argv.at(-1)]), [[direction, 'double']])
  const result = JSON.parse(await call(name, args))
  const edges = result[direction] ?? result
  if (Array.isArray(edges) && edges.length) assert.ok(edges.some(edge => edge.name === expected), `${direction}(double) must include ${expected}`)
  ok(`${direction}(double) dispatches the correct command`, `${edges.length ?? 0} edges`)
}

console.log('\n=== 11) codegraph_explore("math utilities") ===')
try {
  const ex = String(await call('codegraph_explore', { query: 'math utilities', maxFiles: 2 }))
  console.log('   explore:', ex.slice(0, 280))
  ok('codegraph_explore ran')
} catch (e) {
  bad('codegraph_explore', null, e.message)
}

console.log('\n=== 12) codegraph_files ===')
try {
  const f = String(await call('codegraph_files', {}))
  console.log('   files:', f.slice(0, 200))
  ok('codegraph_files ran')
} catch (e) {
  bad('codegraph_files', null, e.message)
}

console.log('\n=== 13) path arg override (point at test project explicitly) ===')
try {
  const s = String(await call('codegraph_status', { path: sessionCwd }))
  console.log('   status(path):', s.slice(0, 200))
  ok('codegraph_status with explicit path')
} catch (e) {
  bad('codegraph_status with explicit path', null, e.message)
}

console.log('\n=== 13b) RELATIVE path arg resolves against the session workspace ===')
// The caller only knows the session cwd, so `path: '<rel>'` must mean
// "<session cwd>/<rel>". It must NOT be handed to spawn() as a cwd: spawn
// resolves that against the HOST process's cwd (not the session's), and when
// the directory is missing there the failure surfaces as
// `spawn <codegraph> ENOENT` — which reads exactly like a missing binary.
// This is the regression that shipped as 1.2.2.
try {
  // The fixture nests inside the session project, and the CLI bubbles `status`
  // up to the nearest indexed ancestor, so it needs its own index before it can
  // report itself. Indexing it through a RELATIVE path exercises the same fix
  // on the init path.
  const initOut = String(await call('codegraph_init', { path: REL_PROJECT }))
  console.log('   init(rel):', initOut.slice(0, 160))
  const s = String(await call('codegraph_status', { path: REL_PROJECT }))
  const parsed = JSON.parse(s)
  // Compare RESOLVED paths: the CLI echoes a native (backslash) path on
  // Windows while the fixture is built from POSIX-style pieces.
  if (resolve(parsed.projectPath) === resolve(relProjectDir)) {
    ok('relative path resolved to sessionCwd/<rel>', parsed.projectPath)
  } else {
    bad('relative path did not resolve against the session cwd', `expected ${resolve(relProjectDir)}, got ${parsed.projectPath}`)
  }
  if (isAbsolute(parsed.projectPath)) ok('reported projectPath is absolute')
  else bad('reported projectPath must be absolute', parsed.projectPath)
} catch (e) {
  bad('codegraph_status with RELATIVE path', null, e.message)
}

console.log('\n=== 13c) relative path with NO session cwd (guarded resolve, no TypeError) ===')
// `resolve(undefined, p)` throws a TypeError, so the guarded branch in
// lib/index.js must fall back to resolving against the host cwd. That path is
// Use an indexed fixture: status on an unindexed host cwd can report its parent instead.
try {
  const t = registeredTools.find((x) => x.name === 'codegraph_status')
  const s = String(await t.execute({ path: relative(process.cwd(), sessionCwd) }, {
    agent: { session: { header: {} } },
    signal: new AbortController().signal
  }))
  const parsed = JSON.parse(s)
  if (isAbsolute(parsed.projectPath) && resolve(parsed.projectPath) === resolve(sessionCwd)) {
    ok('no session cwd → relative path resolves against the host cwd', parsed.projectPath)
  } else {
    bad('relative path without session cwd resolved unexpectedly', `got ${parsed.projectPath}`)
  }
} catch (e) {
  bad('relative path without session cwd must still work', null, e.message)
}

console.log('\n=== 13d) a MISSING path errors with the path, not a phantom ENOENT binary ===')
// Resolving the path fixes the silent misdirection only for directories that
// exist. A typo'd name still reaches spawn() as a `cwd`, and Node reports that
// as `spawn <codegraph> ENOENT` — blaming the binary for a directory problem.
// The plugin must name the offending path itself.
try {
  await call('codegraph_status', { path: MISSING_PROJECT })
  bad('missing path must be rejected before spawning', 'call resolved without an error')
} catch (e) {
  const msg = String(e.message || e)
  if (/ENOENT.*spawn|spawn .*ENOENT/.test(msg) === false && msg.includes('does not exist')) {
    ok('missing path reported as a path problem', msg.slice(0, 120))
  } else {
    bad('missing path should name the directory, not the binary', msg)
  }
  if (msg.includes(MISSING_PROJECT)) ok('error message names the offending relative path')
  else bad('error message must quote the path that failed', msg)
}

console.log('\n=== 14) codegraph_sync ===')
try {
  const s = String(await call('codegraph_sync', {}))
  console.log('   sync:', (s || '(no output)').slice(0, 200))
  ok('codegraph_sync ran')
} catch (e) {
  bad('codegraph_sync', null, e.message)
}

console.log('\n=== 15) codegraph_impact(multiply) & codegraph_affected ===')
try {
  const im = String(await call('codegraph_impact', { symbol: 'multiply', depth: 1 }))
  console.log('   impact:', im.slice(0, 220))
  ok('codegraph_impact ran')
} catch (e) {
  bad('codegraph_impact', null, e.message)
}
try {
  const af = String(await call('codegraph_affected', { files: ['src/math.ts'] }))
  console.log('   affected:', af.slice(0, 220))
  ok('codegraph_affected ran')
} catch (e) {
  bad('codegraph_affected', null, e.message)
}

console.log('\n=== 16) error path: no path, no session cwd ===')
try {
  const t = registeredTools.find((x) => x.name === 'codegraph_status')
  await t.execute({}, { agent: { session: { header: {} } }, signal: new AbortController().signal })
  bad('expected throw with no cwd & no path')
} catch (e) {
  ok('throws when no session cwd and no path', e.message.slice(0, 80))
}

console.log('\n=== 17) remaining tools registered & present ===')
for (const t of ['codegraph_index', 'codegraph_uninit']) {
  const present = !!registeredTools.find((x) => x.name === t)
  if (present) ok(`registered ${t}`)
  else bad(`MISSING ${t}`)
}

// --- front-load (prompt-hook) tests ---------------------------------------
// The plugin registered an 'agent/inbox/inserted' listener on the main ctx
// (frontload explicitly enabled). Drive it with fake agents and observe what
// gets steered into the turn.

const frontloadHandlers = listeners.filter((l) => l.event === 'agent/inbox/inserted')

function makeAgent(cwd, promptText, id) {
  const message = {
    id,
    role: 'user',
    content: [{ type: 'text', text: promptText }],
    source: { kind: 'user' }
  }
  const steered = []
  const agent = {
    session: { header: { cwd } },
    inbox: { nextTurn: [message] },
    steer(m) { steered.push(m) }
  }
  return { agent, message, steered }
}

async function waitForSteer(steered, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (steered.length > 0) return true
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

console.log('\n=== 18) frontload listener registered when explicitly enabled ===')
if (frontloadHandlers.length === 1) ok('one agent/inbox/inserted listener registered')
else bad('expected exactly 1 frontload listener', `got ${frontloadHandlers.length}`)

console.log('\n=== 19) frontload: structural zh prompt on indexed project → steered context ===')
let frontloadedAgent
let frontloadedMessages
{
  const { agent, message, steered } = makeAgent(sessionCwd, 'multiply 的调用流程是怎样的？谁会调用它？', 'fl-1')
  frontloadedAgent = agent
  frontloadedMessages = steered
  for (const h of frontloadHandlers) h.handler({ agent, message })
  const fired = await waitForSteer(steered, 30000)
  if (!fired) {
    bad('frontload did not steer anything for a structural prompt')
  } else {
    const text = steered[0].content.map((b) => b.text).join('\n')
    if (text.includes('<codegraph_context') && text.includes('multiply')) {
      ok('steered <codegraph_context> with explore output', `len=${text.length}`)
    } else {
      bad('steered message missing <codegraph_context> or explore content', text.slice(0, 120))
    }
    if (steered[0].role === 'user' && steered[0].id) ok('steered message is a valid user message (id + role)')
    else bad('steered message malformed')
    // 0.2.0 shape: UserMessage is frozen and carries a merge-extensible source
    // tag. LOAD-BEARING: the kind must NOT be 'user' — the Chat UI prints a
    // kind:'user' message in full as a human bubble, which would paste the
    // whole explore dump into the transcript. Every DSH-native injection uses
    // `plugin:<name>`, so this one collapses into an injected-context row.
    if (steered[0].source && steered[0].source.kind === 'plugin:dsh-codegraph') ok('steered message is tagged plugin:dsh-codegraph (0.2.0 MessageSourceMap shape)')
    else bad('steered message must carry the plugin source kind', JSON.stringify(steered[0].source))
    if (steered[0].source && steered[0].source.kind !== 'user') ok('injected context does not claim source.kind === "user" (renders as collapsed row, not a bubble)')
    else bad('injected context must not be tagged as a user message', JSON.stringify(steered[0].source))
    if (Object.isFrozen(steered[0])) ok('steered message is frozen (0.2.0 createUserMessage freezes before publication)')
    else bad('steered message should be frozen by createUserMessage')
    if (Array.isArray(steered[0].content) && steered[0].content.length > 0) ok('steered message content is a ContentBlock[] array')
    else bad('steered message content must be a non-empty ContentBlock array')
  }
}

console.log('\n=== 19b) frontload: same prompt re-sent (GUI retry / step re-park) → deduped, no 2nd injection ===')
{
  const { message } = makeAgent(sessionCwd, 'multiply 的调用流程是怎样的？谁会调用它？', 'fl-1b')
  const before = frontloadedMessages.length
  frontloadedAgent.inbox.nextTurn = [message]
  for (const h of frontloadHandlers) h.handler({ agent: frontloadedAgent, message })
  await new Promise((resolve) => setImmediate(resolve))
  if (frontloadedMessages.length === before) ok('identical prompt within 10min is deduped (no duplicate <codegraph_context>)')
  else bad('re-sent prompt should not front-load a duplicate')
}

console.log('\n=== 19c) frontload: repeat after a real index sync ===')
{
  const path = join(sessionCwd, 'src/math.ts')
  writeFileSync(path, readFileSync(path, 'utf8').replace('return a * b', 'const product = a * b\n  return product'))
  await call('codegraph_sync', {})
  frontloadedMessages.length = 0
  const message = { ...frontloadedAgent.inbox.nextTurn[0], id: 'fl-1c' }
  frontloadedAgent.inbox.nextTurn = [message]
  for (const h of frontloadHandlers) h.handler({ agent: frontloadedAgent, message })
  if (await waitForSteer(frontloadedMessages, 30000) && frontloadedMessages[0].content[0].text.includes('const product')) {
    ok('identical prompt sees the newly synchronized source')
  } else bad('frontload should refresh evidence after sync')
}

console.log('\n=== 20) frontload: non-structural prompt → silent no-op ===')
{
  const { agent, message, steered } = makeAgent(sessionCwd, 'fix this typo please', 'fl-2')
  for (const h of frontloadHandlers) h.handler({ agent, message })
  const fired = await waitForSteer(steered, 8000)
  if (!fired) ok('no injection for a non-structural prompt')
  else bad('non-structural prompt should not front-load', steered[0].content[0].text.slice(0, 80))
}

console.log('\n=== 21) frontload: unindexed project → silent no-op ===')
{
  const { agent, message, steered } = makeAgent(fixture.path, 'multiply 的调用流程是怎样的？', 'fl-3')
  for (const h of frontloadHandlers) h.handler({ agent, message })
  const fired = await waitForSteer(steered, 8000)
  if (!fired) ok('no injection when no .codegraph/ index is reachable')
  else bad('unindexed project should not front-load')
}

console.log('\n=== 22) frontload: does not re-trigger on its own output / non-user sources ===')
{
  const { agent, message, steered } = makeAgent(sessionCwd, '<codegraph_context>…prior injection…</codegraph_context>', 'fl-4')
  for (const h of frontloadHandlers) h.handler({ agent, message })
  const fired1 = await waitForSteer(steered, 5000)
  const rpc = makeAgent(sessionCwd, 'multiply 的调用流程是怎样的？', 'fl-5')
  rpc.message.source = { kind: 'rpc' }
  for (const h of frontloadHandlers) h.handler({ agent: rpc.agent, message: rpc.message })
  const fired2 = await waitForSteer(rpc.steered, 5000)
  if (!fired1 && !fired2) ok('own output and non-user sources are ignored')
  else bad(`loop-guard failed (marker=${fired1}, rpc=${fired2})`)
}

console.log('\n=== 23) config: frontload:false registers no listener ===')
{
  const listeners3 = []
  const ctx3 = {
    tools: { register() {} },
    systemPrompt: { section() { return () => {} } },
    on(event, handler) { listeners3.push({ event, handler }); return () => {} },
    get(n) { return n === 'subprocess' ? subprocessService : n === 'shell' ? shellService : undefined }
  }
  plugin.apply(ctx3)
  assert.equal(listeners3.some(l => l.event === 'agent/inbox/inserted'), false)
  ok('default Core does not start automatic queries')
  plugin.apply(ctx3, { frontload: false })
  if (!listeners3.some((l) => l.event === 'agent/inbox/inserted')) ok('frontload:false skips the inbox listener')
  else bad('frontload:false must NOT register the inbox listener')
}

console.log('\n=== 24) no executor mounted: apply must NOT throw (lazy resolution), execute errors with hint ===')
{
  const tools4 = []
  const ctx4 = {
    tools: { register(t) { tools4.push(t) } },
    systemPrompt: { section() { return () => {} } },
    on() { return () => {} },
    get() { return undefined } // neither subprocess nor shell
  }
  try {
    plugin.apply(ctx4, { surface: 'full' })
    ok('apply() mounts without any executor service (boot-order safe)')
  } catch (e) {
    bad('apply() must not throw when executors are missing', null, e.message)
  }
  const statusTool = tools4.find((t) => t.name === 'codegraph_status')
  if (!statusTool) {
    bad('codegraph_status should still register without executors')
  } else {
    try {
      await statusTool.execute({}, makeExec())
      bad('execute should throw the executor hint when no executor is mounted')
    } catch (e) {
      if (/subprocess|shell/.test(e.message)) ok('execute throws the executor hint', e.message.slice(0, 70))
      else bad('execute threw an unexpected error', null, e.message)
    }
  }
}

console.log('\n=== 25) DSH 0.4: active directory, shell execution and context injection ===')
{
  const tools = []
  const requests = []
  let onPrompt
  const shell = {
    program: { dialect: 'pwsh' },
    resolve(request) { return request },
    async execute(spec) {
      requests.push(spec)
      return { async result() { return { exitCode: 0, stdout: { text: 'multiply' } } } }
    }
  }
  const workingDirectory = { get: session => session.current, host: session => session.host }
  plugin.apply({
    tools: { register(tool) { tools.push(tool) } },
    on(event, handler) { if (event === 'agent/inbox/inserted') onPrompt = handler },
    get(name) { return { shell, workingDirectory }[name] }
  }, { guideSearch: false, frontload: true })
  const { agent, message, steered } = makeAgent(fixture.path, 'Who calls multiply?', 'current')
  agent.session.current = sessionCwd
  const exec = { agent, signal: new AbortController().signal }
  const explore = tools.find(t => t.name === 'codegraph_explore')
  assert.equal(await explore.execute({ query: "user's flow", path: REL_PROJECT }, exec), 'multiply')
  assert.equal(requests[0].workdir, relProjectDir)
  assert.ok(requests[0].command.endsWith("'user''s flow'"))
  assert.equal(requests[0].signal, exec.signal)
  ok('shell.execute uses result(), the active session directory and PowerShell quoting')

  const injected = []
  agent.inject = m => injected.push(m)
  onPrompt({ agent, message })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests[1].workdir, sessionCwd)
  assert.equal(injected[0].source.kind, 'plugin:dsh-codegraph')
  assert.equal(steered.length, 0)
  ok('frontload uses inject without waking a new turn')

  agent.session.host = { id: 'remote', cwd: '/remote' }
  await assert.rejects(explore.execute({ query: 'multiply' }, exec), /local execution host/)
  assert.equal(requests.length, 2)
  ok('a remote session cannot query the local checkout')

  delete agent.session.host
  delete shell.execute
  delete shell.program
  shell.run = async () => ({ exitCode: 0, stdout: { text: 'legacy' } })
  assert.equal(await explore.execute({ query: 'multiply' }, exec), 'legacy')
  ok('legacy shell.run still works')
}

console.log('\n=== 26) multi-repo status, safe mutations and relation JSON ===')
{
  // Keep the real fixture indexes intact. All commands below use a simulated
  // subprocess, so even an explicit uninit can only be observed, never delete.
  const unindexedA = join(fixture.path, 'cg-unindexed-a')
  const unindexedB = join(fixture.path, 'cg-unindexed-b')
  mkdirSync(join(unindexedA, 'src'), { recursive: true })
  mkdirSync(join(unindexedB, 'src'), { recursive: true })
  const memberSets = {
    zero: [
      ['unindexed-a', unindexedA],
      ['unindexed-b', unindexedB]
    ],
    partial: [
      ['indexed', sessionCwd],
      ['unindexed', unindexedA]
    ],
    all: [
      ['indexed-a', sessionCwd],
      ['indexed-b', relProjectDir]
    ]
  }
  const workspaces = {}
  for (const [state, members] of Object.entries(memberSets)) {
    const root = join(fixture.path, `workspace-${state}`)
    mkdirSync(root, { recursive: true })
    for (const [name, target] of members) {
      const link = join(root, name)
      if (!existsSync(link)) symlinkSync(target, link, 'junction')
    }
    workspaces[state] = { root, members }
  }

  {
    const root = join(fixture.path, 'pnpm-single')
    const dependency = join(root, 'node_modules', '.pnpm', 'foo', 'node_modules', 'foo')
    mkdirSync(dependency, { recursive: true })
    symlinkSync(dependency, join(root, 'node_modules', 'foo'), 'junction')
    const { tools, commands } = simulatedPlugin()
    const exec = makeExec()
    exec.agent.session.header.cwd = root
    const status = JSON.parse(await tools.find(t => t.name === 'codegraph_status').execute({}, exec))
    assert.equal(status.initialized, false)
    await tools.find(t => t.name === 'codegraph_init').execute({}, exec)
    assert.deepEqual(commands.map(c => [c.command, c.target]), [['status', root], ['init', root]])
    ok('pnpm dependency links are not workspace members during status or init')
  }

  for (const [state, { root, members }] of Object.entries(workspaces)) {
    const { tools, commands } = simulatedPlugin()
    const exec = makeExec()
    exec.agent.session.header.cwd = root
    for (const args of [{}, { path: '.' }, { path: root }]) {
      const status = JSON.parse(await tools.find(t => t.name === 'codegraph_status').execute(args, exec))
      assert.equal(status.mode, 'multi-repo')
      assert.deepEqual(status.projects.map(p => p.member), members.map(([name]) => name))
      assert.deepEqual(status.projects.map(p => p.status.initialized), members.map(([, target]) => existsSync(join(target, '.codegraph', 'codegraph.db'))))
      const before = commands.length
      for (const name of ['codegraph_init', 'codegraph_index', 'codegraph_sync']) {
        await assert.rejects(tools.find(t => t.name === name).execute(args, exec), /explicit|member|single|multi/i)
      }
      await assert.rejects(tools.find(t => t.name === 'codegraph_uninit').execute({ ...args, confirm: true }, exec), /explicit|member|single|multi/i)
      assert.equal(commands.length, before)
    }
    ok(`multi-repo ${state} status lists members for implicit, relative and absolute roots`)
    await assert.rejects(tools.find((t) => t.name === 'codegraph_uninit').execute({ path: members[0][1] }, exec), /confirm/i)
    ok(`multi-repo ${state} rejects root mutations and unconfirmed cleanup without starting CLI`)
  }

  const explicit = simulatedPlugin()
  const explicitExec = makeExec()
  explicitExec.agent.session.header.cwd = workspaces.partial.root
  const beforeExplicit = explicit.commands.length
  await explicit.tools.find((t) => t.name === 'codegraph_index').execute({ path: workspaces.partial.members[0][1] }, explicitExec)
  assert.equal(explicit.commands.length, beforeExplicit + 1)
  assert.equal(resolve(explicit.commands.at(-1).target), resolve(workspaces.partial.members[0][1]))
  const beforeCleanup = explicit.commands.length
  const indexedDb = join(workspaces.partial.members[0][1], '.codegraph', 'codegraph.db')
  const hadIndexBeforeCleanup = existsSync(indexedDb)
  await explicit.tools.find((t) => t.name === 'codegraph_uninit').execute({ path: workspaces.partial.members[0][1], confirm: true }, explicitExec)
  assert.equal(explicit.commands.length, beforeCleanup + 1)
  assert.equal(explicit.commands.at(-1).command, 'uninit')
  assert.equal(existsSync(indexedDb), hadIndexBeforeCleanup)
  ok('explicit path scopes one mutation and confirmed cleanup is simulated without deleting the index')

  const partial = simulatedPlugin(workspaces.all.members[1][1])
  const partialExec = makeExec()
  partialExec.agent.session.header.cwd = workspaces.all.root
  const partialResult = JSON.parse(await partial.tools.find((t) => t.name === 'codegraph_callers').execute({ symbol: 'multiply' }, partialExec))
  assert.equal(partialResult.results.length, 2)
  assert.ok(partialResult.results.some((r) => r.ok && JSON.parse(r.output).hits))
  assert.ok(partialResult.results.some((r) => r.ok === false && /simulated member failure/.test(r.error)))
  ok('multi-repo relation result keeps successful JSON output and localizes member failure')

  const all = simulatedPlugin()
  const allExec = makeExec()
  allExec.agent.session.header.cwd = workspaces.all.root
  for (const query of ['callers', 'callees', 'impact', 'affected']) {
    const args = query === 'affected' ? { files: ['src/math.ts'] } : { symbol: 'multiply' }
    const result = JSON.parse(await all.tools.find((t) => t.name === `codegraph_${query}`).execute(args, allExec))
    assert.equal(result.results.length, 2)
    for (const item of result.results) {
      assert.ok(item.output.length > 2000)
      assert.doesNotThrow(() => JSON.parse(item.output))
    }
  }
  ok('all multi-repo relation outputs remain parseable JSON strings')

  const root = join(fixture.path, 'workspace-explore')
  mkdirSync(root)
  for (const name of 'abcdefgh') {
    const repo = join(fixture.path, name)
    mkdirSync(join(repo, '.codegraph'), { recursive: true })
    writeFileSync(join(repo, '.codegraph', 'codegraph.db'), '')
    symlinkSync(repo, join(root, name), 'junction')
  }
  symlinkSync(unindexedA, join(root, 'unindexed'), 'junction')
  const exec = makeExec()
  exec.agent.session.header.cwd = root
  const hit = '**`src/math.ts`**\n1\texport function multiply() {}'
  const miss = 'No relevant code found for "multiply"'
  const explore = async (reply, args = {}, expected = args.path ? [args.path] : [...'abcdefgh']) => {
    const member = target => relative(exec.agent.session.header.cwd, target).replaceAll('\\', '/')
    const { tools, commands } = simulatedPlugin(undefined, target => reply(member(target)))
    const text = await tools.find(t => t.name === 'codegraph_explore').execute({ query: 'multiply', ...args }, exec)
    assert.deepEqual(commands.map(c => member(c.target)), expected, args.query)
    return text
  }

  const mixed = await explore(name => name === 'b' ? null : name === 'h' ? hit : miss)
  assert.ok(mixed.includes(`## h\n${hit}`))
  assert.match(mixed, /查询失败: b — .*simulated member failure/)
  assert.match(mixed, /未索引: unindexed/)
  assert.deepEqual(mixed.match(/无匹配: (.+)/)[1].split(', ').sort(), [...'acdefg'])
  assert.doesNotMatch(mixed, /No relevant code found|^## [a-g]$/m)
  ok('workspace explore separates evidence from misses, member failures and unindexed repos')

  const errors = await explore(() => null)
  assert.deepEqual([...errors.matchAll(/查询失败: (\w+) — .*simulated member failure/g)].map(m => m[1]).sort(), [...'abcdefgh'])
  assert.doesNotMatch(errors, /无匹配/)
  const empty = await explore(name => name === 'a' ? '  \n' : miss)
  assert.deepEqual(empty.match(/无匹配: (.+)/)[1].split(', ').sort(), [...'abcdefgh'])
  assert.doesNotMatch(empty, /查询失败|No relevant code found|^## [a-h]$/m)
  ok('workspace explore distinguishes all failures from whitespace and lexical misses')

  const limited = await explore(name => name === 'a' ? 'x'.repeat(180000) : name === 'h' ? hit : miss)
  assert.match(limited, /预算省略: a/)
  assert.match(limited, /path/)
  assert.match(limited, /未索引: unindexed/)
  assert.ok(limited.includes(`## h\n${hit}`) && limited.length < 170000)
  ok('workspace explore names oversized members and retains later small hits and metadata')

  assert.equal(await explore(() => hit, { path: 'h', query: 'multiply in g' }), hit)
  ok('explicit explore path targets one member without workspace formatting')

  const named = { query: 'multiply in H\\src\\math.ts and g/src/math.ts' }
  const focused = await explore(() => hit, named, ['h', 'g'])
  assert.ok(focused.startsWith(`## h\n${hit}\n\n## g\n${hit}`))
  assert.match(focused, /未查询: a, b, c, d, e, f/)
  assert.match(focused, /未索引: unindexed/)
  assert.doesNotMatch(focused, /预算省略|无匹配/)
  ok('named members run first and successful targeting identifies skipped members')

  for (const [result, diagnostic] of [[miss, /无匹配: h/], [null, /查询失败: h/], ['x'.repeat(180000), /预算省略: h/]]) {
    const expanded = await explore(name => name === 'h' ? result : hit, named, [...'hgabcdef'])
    assert.ok(expanded.startsWith(`## g\n${hit}\n\n## a\n${hit}`))
    assert.match(expanded, diagnostic)
    assert.doesNotMatch(expanded, /未查询/)
  }
  ok('a named miss, failure or omitted excerpt expands to other indexed members')

  mkdirSync(join(root, 'group'))
  symlinkSync(join(fixture.path, 'h'), join(root, 'group', 'svc.v2'), 'junction')
  for (const query of ['group\\svc.v2/src/math.ts', '仓库svc.v2的调用']) {
    const grouped = await explore(() => hit, { query }, ['group/svc.v2'])
    assert.ok(grouped.startsWith(`## group/svc.v2\n${hit}`))
  }
  ok('grouped links match both the full path and the leaf alias')

  const pair = (workspace, first, second) => {
    const cwd = join(fixture.path, workspace)
    exec.agent.session.header.cwd = cwd
    for (const [alias, repo] of [[first, 'a'], [second, 'b']]) {
      const link = join(cwd, alias)
      mkdirSync(dirname(link), { recursive: true })
      symlinkSync(join(fixture.path, repo), link, 'junction')
    }
  }
  const definition = '**`src/price.ts`**\n1\texport function priceRoute() {}'
  const caller = '**`src/order.ts`**\n7\treturn priceRoute()'
  const route = name => name === 'a' || name === 'web/api' ? definition : caller

  pair('workspace-articles', 'a', 'b')
  const onlyA = await explore(route, { query: '只看 a 仓的 priceRoute 定义' }, ['a'])
  assert.ok(onlyA.startsWith(`## a\n${definition}`))
  assert.match(onlyA, /未查询: b/)
  const shared = await explore(route, { query: 'Who calls a shared priceRoute?' }, ['a', 'b'])
  assert.ok(shared.includes(`## b\n${caller}`))
  assert.doesNotMatch(shared, /未查询/)
  ok('an English article does not restrict a caller search to the member named a')

  pair('workspace-api', 'web/api', 'mobile/api')
  const web = await explore(route, { query: 'Who calls priceRoute in web/api?' }, ['web/api'])
  assert.ok(web.startsWith(`## web/api\n${definition}`))
  assert.match(web, /未查询: mobile\/api/)
  const both = await explore(route, { query: 'Who calls priceRoute in api?' }, ['mobile/api', 'web/api'])
  assert.ok(both.includes(`## mobile/api\n${caller}\n\n## web/api\n${definition}`))
  ok('full member paths disambiguate duplicate leaf aliases, bare names keep both matches')

  const across = { query: '跨仓找出 priceRoute 的所有调用方，包括 web/api' }
  assert.equal(await explore(route, { ...across, path: 'mobile/api' }), caller)
  const allCallers = await explore(route, across, ['web/api', 'mobile/api'])
  assert.ok(allCallers.includes(`## web/api\n${definition}\n\n## mobile/api\n${caller}`))
  assert.doesNotMatch(allCallers, /未查询/)
  ok('a cross-repository example sets priority, not scope; explicit path still limits scope')
}

console.log('\n=== 27) oversized single-repo query returns valid JSON with truncation marker ===')
{
  const tools = []
  const huge = JSON.stringify(Array.from({ length: 6000 }, (_, i) => ({ name: `symbol-${i}`, filePath: `src/${i}.ts`, signature: 'x'.repeat(80) })))
  const sub = {
    async resolveExecutable() { return 'codegraph' },
    spawn({ argv }) {
      return {
        collected: {
          stdout: { readFrom: () => ({ text: huge }) },
          stderr: { readFrom: () => ({ text: '' }) }
        },
        done: Promise.resolve({ exitCode: 0 })
      }
    }
  }
  plugin.apply({ tools: { register(tool) { tools.push(tool) } }, get(name) { return name === 'subprocess' ? sub : undefined } }, { guideSearch: false, frontload: false, surface: 'full' })
  const parsed = JSON.parse(await tools.find((t) => t.name === 'codegraph_query').execute({ search: 'symbol', path: sessionCwd }, makeExec()))
  assert.ok(parsed.truncated && parsed.truncated.dropped > 0)
  ok('oversized single-repo query stays valid JSON and reports dropped results')
}

console.log(`\n========== ${pass} passed, ${fail} failed ==========\n`)
process.exit(fail === 0 ? 0 : 1)
