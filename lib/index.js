// dsh-codegraph — CodeGraph for DSH (standalone, installable DSH plugin)
//
// Registers native model tools wrapping the `codegraph` CLI
// (@colbymchenry/codegraph). The agent can bootstrap a project's
// pre-indexed code knowledge graph (`.codegraph/`), maintain it (index/sync),
// and query it (query/node/explore/files/callers/callees/impact/affected)
// without grepping through files.
//
// Tool surface (config `surface`, default 'core'): following the upstream
// project's adoption finding — "codegraph_explore is the single tool that
// reliably earns its place" (its MCP server exposes ONLY explore by default)
// — the core surface registers just 4 tools: status/init/sync (bootstrap and
// maintain the index) + explore (the one query tool that answers most code
// questions in a single call). `surface: 'full'` restores all 13 tools.
//
// Prompt front-load (config `frontload`, opt-in): the upstream
// prompt-hook's DSH equivalent. Listens for user prompts entering an agent's
// inbox, and for structural/flow prompts against an indexed project, pre-runs
// codegraph_explore and injects the result as
// <codegraph_context> — the agent's grep/read reflex has nothing left to
// find. Every failure path is a silent no-op.
//
// The injected message keeps `role: 'user'` (so the model reads it as prompt
// context) but MUST NOT use `source.kind: 'user'` — that kind means "a human
// typed this" and the Chat UI prints it as a full user bubble. It carries
// `plugin:dsh-codegraph` instead, which the UI files as a collapsed
// injected-context row. See FRONTLOAD_SOURCE_KIND.
//
// Why a native plugin instead of a plain MCP server: codegraph's MCP server
// exposes ZERO tools while the workspace is unindexed (and tells the agent it
// should not index itself). This plugin always exposes the tools, including
// the init/index/sync ones the model needs to bootstrap and maintain the
// index. Tool names match CodeGraph's official MCP tool names so the model's
// mental model stays consistent with the official docs.
//
// Host-only namespace plugin. Keep engines.dsh and the DSH peer ranges in
// sync: newer hosts check the former and older hosts check the latter.
//
// Execution: prefers the `subprocess` service (argv spawn, no quoting hazards),
// falls back to the `shell` service. Both are read LAZILY via ctx.get
// at each tool call — never at apply time. Cordis makes no mount-order
// guarantee between sibling plugins, so an apply-time check races the
// executor's own mount and can fail the whole plugin tree at boot (observed
// in the wild: intermittent "neither subprocess nor shell mounted" boot
// crashes). Lazy resolution also lets the tools start working if an executor
// mounts after this plugin. The `codegraph` executable must be on PATH (e.g.
// global `npm i -g @colbymchenry/codegraph` or the npm thin shim); a clearer
// error is thrown when it is missing.

import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { fitJson } from './output.js'

export const name = 'dsh-codegraph'

export const inject = ['tools', 'systemPrompt']

// Plugin config.
// - guideSearch (default true): when set, a high-priority system-prompt
//   section tells the model to reach for codegraph_* before grep/glob/read
//   for code search. Set false (e.g. in cordis.patch.yml) to register the
//   tools without that guidance.
// - surface (default 'core'): which tools to register. 'core' registers only
//   status/init/sync/explore — the minimal set that bootstraps the index and
//   answers most code questions in one call, mirroring the upstream MCP
//   server which exposes codegraph_explore ALONE by default. 'full'
//   registers all 13 tools.
// - frontload (default false): the upstream prompt-hook equivalent. Listens
//   for user prompts entering an agent's inbox, and for structural/flow
//   prompts against an indexed project, runs codegraph_explore up front and
//   injects the result as <codegraph_context> — so the agent's
//   grep/read reflex has nothing left to find. Every failure path is a
//   silent no-op; it never breaks or blocks the user's prompt.
export const Config = z.object({
  guideSearch: z.boolean().default(true),
  surface: z.union([z.const('core'), z.const('full')]).default('core'),
  frontload: z.boolean().default(false)
})

// System-prompt guidance that makes the codegraph tools preferred for code
// search. Order 98 precedes the built-in file tools on both older hosts
// (read=100) and DSH 0.4.0-rc.1 (read=1100).
//
// Wording follows the upstream project's MCP server instructions
// (src/mcp/server-instructions.ts): imperative ("MUST use INSTEAD of"),
// explicit anti-patterns, and a hard stop rule for unindexed projects. A
// soft "Prefer ..." phrasing measurably gets ignored — the model falls back
// to its grep/bash reflex. Only names tools on the CORE surface, so the
// guidance stays accurate under the default config.
const CODEGRAPH_GUIDE = `# CodeGraph — pre-indexed code knowledge graph

CodeGraph is a pre-computed graph of every symbol and call edge in the project — structure you would otherwise re-derive by reading files. When the current project is indexed (a \`.codegraph/\` directory at the project root; confirm once with codegraph_status), you MUST use codegraph_explore INSTEAD of grep/glob/read to find or understand code:
- Call codegraph_explore BEFORE any grep/glob/read whenever you need to locate a symbol, understand a flow, or read code you can name. One call returns the relevant symbols' verbatim, line-numbered source (safe to edit from) plus the call paths between them — including dynamic-dispatch hops grep can't follow. Name files or symbols in the query.
- If codegraph_status reports initialized:false, do not initialize unless the user asks to create an index; otherwise use the built-in file tools.
- After editing source files, run codegraph_sync so later codegraph_explore calls reflect the new code.
- In a symlink-aggregation workspace (the session cwd links several real repos), codegraph_status lists every member and codegraph_explore searches indexed members. Pass path=<member dir> to target one repo.

Anti-patterns — do NOT:
- grep/glob first "to find the files": that repeats work the index already did, in dozens of round-trips instead of one call.
- re-verify codegraph results with grep: they come from a full AST parse.
- keep calling codegraph tools after one reports the project is not indexed and you did not initialize it: stop calling them for the rest of the session and use the built-in tools instead. Indexing is the user's decision.`

// ---- helpers ---------------------------------------------------------------

function stripAnsi(text) {
  return String(text).replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
}

function truncate(text, max) {
  if (text.length <= max) return text
  return text.slice(0, max) + '\n... [truncated] ...'
}

const JSON_TOOLS = new Set([
  'codegraph_status', 'codegraph_files', 'codegraph_query', 'codegraph_callers',
  'codegraph_callees', 'codegraph_impact', 'codegraph_affected'
])
const MUTATING_TOOLS = new Set(['codegraph_init', 'codegraph_index', 'codegraph_sync', 'codegraph_uninit'])

function formatToolOutput(name, text) {
  if (JSON_TOOLS.has(name)) {
    try { return fitJson(JSON.parse(text), 180000) } catch { /* preserve CLI diagnostics */ }
  }
  return truncate(text, 200000)
}

function shQuote(value, dialect) {
  // PowerShell also recognizes typographic single quotes as delimiters.
  const escaped = dialect === 'pwsh'
    ? String(value).replace(/['\u2018-\u201b]/g, '$&$&')
    : String(value).replace(/'/g, "'\\''")
  return "'" + escaped + "'"
}

function executableHint() {
  return '`codegraph` was not found on PATH. Install it once, e.g. `npm i -g @colbymchenry/codegraph` (or use the official install.sh / npm thin shim), then retry.'
}

// The core tool surface (see Config.surface): the index bootstrap/maintenance
// tools plus explore — the one query tool that answers most code questions in
// a single call. Everything else (query/node/files/callers/callees/impact/
// affected/index/uninit) is registered only under surface: 'full'.
const CORE_TOOLS = new Set([
  'codegraph_status',
  'codegraph_init',
  'codegraph_sync',
  'codegraph_explore'
])

// ---- prompt front-load (upstream prompt-hook equivalent) --------------------

// Marker fencing our injected context, so the gate never re-triggers on its
// own output.
const FRONTLOAD_MARKER = '<codegraph_context'

// LOAD-BEARING: the durable `source.kind` of an injected message decides how
// the Chat UI files it, and `'user'` is the wrong answer.
//
// The client projects every durable `user/message` to a Chat node by
// `source.kind` (see @deepseek-ai/dsh-client-ui-chat):
//   kind !== 'user'  -> a "context" node: a COLLAPSED one-line row
//                       (icon + "injected context" + producer label), expanded
//                       only on demand, and folded into the turn's process
//                       disclosure. `source.form`/`source.summary` only shape
//                       how that row reads.
//   kind === 'user'  -> a real user/steering BUBBLE: the message body is
//                       printed in full in the transcript.
//
// So an injection that claims to be a user message renders as if the human had
// pasted the whole 12 KB explore dump — the exact complaint this fixes. Every
// DSH-native injection uses a non-'user' kind (`plugin:<name>`,
// `runtime-context`, `skill-catalog`, `agent-instructions`, `subagent-settled`,
// `tool-jobs`, ...), and so do the other plugins
// (`plugin:graph-memory`, `plugin:dsh-mcp-manager`). This plugin must too.
const FRONTLOAD_SOURCE_KIND = `plugin:${name}`

// The `notice` form gives the collapsed row a one-line account of what was
// injected, so the reader can tell an explore dump from any other injection
// without expanding it. The 120-character bound mirrors DSH's own
// CONTEXT_SUMMARY_MAX_CHARS, clamped here rather than imported so the plugin
// keeps working on host versions that predate that export.
const SUMMARY_MAX_CHARS = 120
function summarizeExplore(body) {
  const found = /Found (\d+) symbols? across (\d+) files?/i.exec(body)
  if (found) return `explore: ${found[1]} symbols in ${found[2]} files`
  const firstLine = body.split('\n').map((line) => line.trim()).find((line) => line.length > 0)
  const summary = firstLine ? firstLine.replace(/[*#>]/g, '').trim() : 'explore result'
  if (!summary) return 'explore result'
  return summary.length <= SUMMARY_MAX_CHARS ? summary : summary.slice(0, SUMMARY_MAX_CHARS - 1) + '…'
}

// Only explicit structure questions justify speculative CLI work. A symbol alone is a manual lookup.
function structuralPrompt(text) {
  if (/\b(?:who calls|callers of|callees|call flow|dependency graph|refactor|entry point)\b|调用|重构|源码|哪些函数|哪些类/i.test(text)) return true
  return /\b(?:how does|trace|architecture|lifecycle)\b|流程|链路|依赖|架构|如何实现|怎么实现/i.test(text) &&
    /[a-z][A-Z]|\w_\w|\w\.\w|`[^`]+`/.test(text)
}

// The CLI can exit successfully with a nonempty explanation of a miss.
function exploreEvidence(output) {
  const text = output.trim()
  return /^(?:No relevant code found\b|No lexical matches\b|No relevant symbols?\b|Found 0 symbols?\b)/i.test(text) ? '' : text
}

// Resolve hints only against discovered links. Keep the original order for indexStamp.
function exploreOrder(members, query) {
  if (!members[0].rel) return { ordered: members, named: 0 } // Single project.
  const text = query.replaceAll('\\', '/')
  const sorted = [...members].sort((a, b) => a.rel < b.rel ? -1 : 1)
  const matches = []
  for (const member of sorted) {
    const { rel } = member
    const path = rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const alias = path.slice(path.lastIndexOf('/') + 1)
    const name = path === alias ? path : `(?:${path}|${alias})`
    const pattern = new RegExp(`(?<![\\w.$/-])(?:\\./)?${name}(?![\\w$-]|\\.[\\w$-])`, 'ig')
    for (const match of text.matchAll(pattern)) {
      const start = match.index, end = start + match[0].length
      const before = text.slice(0, start), after = text.slice(end)
      const scoped = match[0].includes('/') || after.startsWith('/') || /^`?\s*仓/.test(after) ||
        /(?:仓库?|只看|\brepo(?:sitory)?)\s*`?$/i.test(before) ||
        (/\bin\s+`?$/i.test(before) && /^`?\s*(?:$|[?.,!]|and\b)/i.test(after))
      matches.push({ member, start, end, scoped })
    }
  }
  // A qualifier covers its list ("h 和 g 仓", "in h and g"), not unrelated words.
  const groups = []
  for (const { member, start, end, scoped } of matches.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = groups.at(-1)
    // A complete path outranks a shorter alias at the same position; equal aliases still tie.
    if (last && end < last.end) continue
    const joined = last && /^`?\s*(?:和|与|及|、|，|,|(?:,\s*)?and|&)\s*`?$/i.test(text.slice(last.end, start))
    // "and a shared helper in g" starts a new phrase, not a member named "a".
    const phrase = joined && /^\s+(?!and\b)\w[\w ]*\bin\s+/i.test(text.slice(end))
    if (last?.end === end || (joined && !phrase)) {
      last.members.push(member)
      last.end = end
      last.scoped ||= scoped
    } else groups.push({ members: [member], end, scoped })
  }
  const targets = new Set(), hints = new Set()
  for (const group of groups) {
    const dest = group.scoped ? targets : hints
    for (const member of group.members) dest.add(member)
  }
  const ordered = [...new Set([...targets, ...hints, ...sorted])]
  const across = /跨仓|(?:所有|全部|各)仓|全工作区|\b(?:across|cross[- ]repo|all\s+(?:other\s+)?(?:repos|repositories)|workspace-wide)\b/i.test(text)
  return { ordered, named: targets.size, expand: across || (hints.size > 0 && !targets.size) }
}

function frontloadBody(chunks) {
  const body = chunks.join('\n\n')
  if (body.length <= 12000) return body
  // Charge short excerpts at actual size, then share the remainder without reordering results.
  const suffix = '\n…(truncated; call codegraph_explore for the rest)'
  let remaining = 12000 - 2 * (chunks.length - 1)
  let limit = 0
  const sizes = chunks.map(chunk => chunk.length).sort((a, b) => a - b)
  for (const [i, size] of sizes.entries()) {
    limit = Math.floor(remaining / (sizes.length - i))
    if (size > limit) break
    remaining -= size
  }
  return chunks.map(chunk => chunk.length > limit ? chunk.slice(0, limit - suffix.length) + suffix : chunk).join('\n\n')
}

function frontloadRoots(cwd) {
  const root = findIndexRoot(cwd)
  return root ? [{ dir: root }] : indexedMembers(cwd)
}

// SQLite readers can touch the directory and create an empty WAL. Neither is a new index.
function indexStamp(roots) {
  const signature = file => [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
  return roots.map(({ dir }) => {
    const db = join(dir, '.codegraph', 'codegraph.db')
    const main = statSync(db, { bigint: true })
    const wal = statSync(`${db}-wal`, { bigint: true, throwIfNoEntry: false })
    return `${dir}\0${signature(main)}\0${wal?.size ? signature(wal) : ''}`
  }).join('\0')
}

// Nearest indexed ancestor: the project root is the closest directory at or
// above the session cwd that carries a `.codegraph/` index. Unindexed → the
// hook is a no-op; indexing is the user's decision.
// A `.codegraph` DIRECTORY is not necessarily an index: the codegraph CLI
// also keeps its GLOBAL state in `~/.codegraph` (telemetry.json, daemons/).
// Treating that as an index makes every session under $HOME resolve to the
// home directory as "the indexed project root" — the tools then query $HOME
// instead of the session's project and report nothing at all. Require the
// index database itself.
//
// `dir` is the PROJECT ROOT: the index lives in `<root>/.codegraph/`.
function isIndexDir(dir) {
  return existsSync(join(dir, '.codegraph', 'codegraph.db'))
}

function findIndexRoot(cwd) {
  let dir = cwd
  for (let i = 0; i < 12 && dir; i++) {
    if (isIndexDir(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

// ---- symlink-workspace (multi-repo) support --------------------------------
//
// A create-ai-ws workspace aggregates REAL repos as SYMLINKS (client-*/,
// backend-time/<service>/). CodeGraph's index is root-scoped and can never
// cover such a workspace:
//   1. the file walk honours the root .gitignore, which excludes the link
//      dirs → the scan finds no member file at all;
//   2. validatePathWithinRoot rejects every member file whose realpath
//      escapes the project root ("Path traversal blocked") — by design, it is
//      the chokepoint that keeps out-of-root file contents from leaking.
//
// So the workspace root itself can never carry a usable index, and the tools
// would report "not initialized" there. The MEMBERS can: each member is a
// real repo, indexed at its own root, where its files are inside the root by
// construction. When the session cwd is such a workspace, the tools span the
// indexed members instead of one root: status reports every member, files
// merges their file lists (each path prefixed with the member's
// workspace-relative dir), and explore/query/node run against the members and
// merge their answers.

function isDirPath(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

// Workspace members: symlinked directories under the cwd, plus the symlinked
// directories inside a grouped dir (backend-time/<service>/).
function memberDirs(cwd) {
  const out = []
  let entries = []
  try {
    entries = readdirSync(cwd, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = join(cwd, entry.name)
    if (entry.isSymbolicLink()) {
      if (isDirPath(full)) out.push({ dir: full, rel: entry.name })
      continue
    }
    if (!entry.isDirectory()) continue
    // A grouped dir (backend-time/) holds symlinked members one level down.
    let kids = []
    try {
      kids = readdirSync(full, { withFileTypes: true })
    } catch {
      continue
    }
    for (const kid of kids) {
      if (kid.name.startsWith('.') || kid.name === 'node_modules' || !kid.isSymbolicLink()) continue
      const kidFull = join(full, kid.name)
      if (!isDirPath(kidFull)) continue
      out.push({ dir: kidFull, rel: `${entry.name}/${kid.name}` })
    }
  }
  return out
}

// Members that already carry an index.
function indexedMembers(cwd) {
  return memberDirs(cwd).filter((m) => isIndexDir(m.dir))
}

// Paths from workspace `files` belong to one member. Plain repo-relative paths still apply to all.
function groupAffectedFiles(workspace, files) {
  const grouped = new Map(workspace.map(member => [member, []]))
  for (const file of files) {
    const path = file.replaceAll('\\', '/').replace(/^\.\//, '')
    const owner = workspace.find(({ rel }) => path.startsWith(`${rel}/`))
    if (owner) grouped.get(owner).push(path.slice(owner.rel.length + 1))
    else for (const paths of grouped.values()) paths.push(file)
  }
  return grouped
}

// Directory summary of a member's file list: the first two path segments with
// how many files live under each. It is the compact "project files" view a
// workspace needs — the full list of every member does not fit the budget.
function dirSummary(files) {
  const counts = new Map()
  for (const file of files) {
    const parts = String(file.path || '').split('/').filter(Boolean)
    const dir = parts.length > 1 ? parts.slice(0, 2).join('/') : '.'
    counts.set(dir, (counts.get(dir) || 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([dir, count]) => ({ dir, files: count }))
}

// ---- plugin ---------------------------------------------------------------

export function apply(ctx, config = {}) {
  const tools = ctx.tools
  const { guideSearch = true, surface = 'core', frontload } = config
  const toolEnabled = (name) => surface === 'full' || CORE_TOOLS.has(name)

  // Make the codegraph_* tools the preferred route for code search: instruct
  // the model BEFORE the built-in grep/glob/read guidance (order < 100) to
  // reach for the indexed graph first. This is how the tools become the
  // "first to invoke" once the plugin is installed, with no per-session setup.
  // Adjustable via the `guideSearch` config option (default true).
  if (guideSearch !== false) {
    ctx.systemPrompt.section({
      name: 'tool:codegraph',
      order: 98,
      text: CODEGRAPH_GUIDE
    })
  }

  // NOTE: the subprocess/shell executors are resolved lazily inside
  // runCodegraph — see the header comment for why an apply-time check races
  // the executor's mount and can crash the whole plugin tree at boot.

  const resolvedExe = { value: null }

  const cwdOf = (agent) => {
    const session = agent?.session
    if (!session) return undefined
    const directory = ctx.get('workingDirectory')
    // This plugin reads the local filesystem; never use a local checkout for a remote session.
    if (directory?.host?.(session)) throw new Error('codegraph: switch to the local execution host to use CodeGraph.')
    return directory?.get(session) ?? session.header?.cwd
  }

  async function runCodegraph({ argv, cwd, signal, timeoutMs }) {
    // Lazy executor resolution: re-read on every call so mount order does not
    // matter and a late-mounting executor still becomes usable.
    const sub = ctx.get('subprocess')
    const shell = ctx.get('shell')
    if (sub === undefined && shell === undefined) {
      throw new Error(
        'dsh-codegraph: neither the subprocess nor the shell service is mounted. ' +
        'Enable a bash/subprocess executor (e.g. dsh-bash-local) so the codegraph CLI can run.'
      )
    }
    if (sub !== undefined) {
      if (resolvedExe.value === null) {
        try {
          resolvedExe.value = await sub.resolveExecutable('codegraph')
        } catch {
          throw new Error('dsh-codegraph: ' + executableHint())
        }
      }
      signal.throwIfAborted()
      const proc = sub.spawn({
        argv: [resolvedExe.value].concat(argv),
        cwd: cwd || '/',
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 8 * 1024 * 1024, spill: { maxBytes: 64 * 1024 * 1024 } },
          stderr: { maxBytes: 4 * 1024 * 1024, spill: { maxBytes: 64 * 1024 * 1024 } }
        },
        graceMs: 2000,
        signal: signal
      })
      const outcome = await proc.done
      const out = proc.collected.stdout ? proc.collected.stdout.readFrom(0) : undefined
      const err = proc.collected.stderr ? proc.collected.stderr.readFrom(0) : undefined
      const text = stripAnsi(out ? out.text : '')
      const errText = stripAnsi(err ? err.text : '')
      if (outcome.exitCode !== 0) {
        const detail = errText && errText.trim() ? errText.trim() : text && text.trim()
        throw new Error(detail ? `codegraph exited ${outcome.exitCode}: ${truncate(detail, 2000)}` : `codegraph exited ${outcome.exitCode}`)
      }
      return text
    }
    const command = 'codegraph ' + argv.map(arg => shQuote(arg, shell.program?.dialect)).join(' ')
    const spec = shell.resolve({
      command,
      workdir: cwd || '/',
      timeoutMs: timeoutMs || 120000,
      signal,
      stdoutMaxBytes: 8 * 1024 * 1024
    })
    const result = typeof shell.execute === 'function'
      ? await (await shell.execute(spec)).result()
      : await shell.run(spec)
    const text = stripAnsi(result.stdout ? result.stdout.text : '')
    const errText = stripAnsi(result.stderr ? result.stderr.text : '')
    if (result.exitCode !== 0) {
      const detail = errText && errText.trim() ? errText.trim() : text && text.trim()
      if (result.exitCode === 127) {
        throw new Error('dsh-codegraph: ' + executableHint())
      }
      throw new Error(detail ? `codegraph exited ${result.exitCode}: ${truncate(detail, 2000)}` : `codegraph exited ${result.exitCode}`)
    }
    return text
  }

  function registerTool(name, description, parameters, buildArgv, opts) {
    // Surface gating: tools outside the configured surface are skipped, so
    // the default 'core' surface keeps the model-facing tool list small.
    if (!toolEnabled(name)) return
    opts = opts || {}
    const tool = defineTool({
      name,
      description,
      parameters,
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }]
      },
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const base = cwdOf(exec.agent)
        const explicit = typeof args.path === 'string' && args.path.length > 0
        if (name === 'codegraph_uninit' && (!explicit || args.confirm !== true)) {
          throw new Error('codegraph_uninit: pass one explicit project path and confirm: true; no index was removed.')
        }
        // `path` is a caller-relative argument: a relative value means "relative
        // to the session workspace", which is the only cwd the caller knows
        // about. It MUST be resolved to an absolute path before it reaches
        // subprocess/shell, because both interpret `cwd` relative to the HOST
        // process's own cwd (the DSH server, not the session) — so a bare
        // "my-project" would spawn in an unrelated directory. That failure
        // surfaces as `spawn <codegraph> ENOENT` (Node reports the missing-cwd
        // error against the COMMAND path), which reads exactly like a missing
        // binary. See test/run-plugin-test.mjs sections 13 / 13b.
        //
        // `base` is guarded: `resolve(undefined, p)` throws a TypeError, and
        // "path without a session cwd" is a supported call (test 16).
        const projectRoot = explicit
          ? (base ? resolve(base, args.path) : resolve(args.path))
          : base
        if (!projectRoot) {
          throw new Error('codegraph: no session workspace (cwd) available; pass the project path explicitly via the `path` argument.')
        }
        // Verify the directory here, while its path is still meaningful. Passing
        // a missing directory as spawn's `cwd` fails with an ENOENT reported
        // against the COMMAND path (`spawn <codegraph> ENOENT`), which reads as
        // a missing binary and sends callers after the wrong problem. Both
        // `args.path` typos and a stale session workspace land here.
        if (!isDirPath(projectRoot)) {
          throw new Error(`codegraph: project path does not exist (or is not a directory): ${projectRoot}${explicit && !isAbsolute(args.path) ? ` — from relative path "${args.path}" against the session workspace` : ''}`)
        }
        // A symlink-aggregation workspace carries no root index (CodeGraph
        // refuses to index files behind links that point outside the root), so
        // the tools span its indexed member repos instead of one root.
        const workspace = findIndexRoot(projectRoot) === undefined ? memberDirs(projectRoot) : []
        if (workspace.length > 0) {
          if (MUTATING_TOOLS.has(name)) throw new Error(`${name}: multi-repo workspaces require an explicit path to one member; no command was run.`)
          const merged = await runAcrossMembers(name, args, workspace, projectRoot, exec, opts, buildArgv)
          return formatToolOutput(name, merged)
        }
        const argv = buildArgv(args, projectRoot)
        const out = await runCodegraph({ argv, cwd: projectRoot, signal: exec.signal, timeoutMs: opts.timeoutMs })
        return formatToolOutput(name, out)
      },
      presentCall: (args) => ({
        // `ToolCallView` is a discriminated union in DSH 0.2.0 (`card`:
        // 'generic' | 'terminal' | 'diff'); the literal tag is what selects the
        // terminal card. `title` is the command line, `description` the
        // one-line summary rendered above the card, `cwd` the header directory.
        card: 'terminal',
        title: 'codegraph ' + argvPreview(buildArgv(args, '<project>')),
        description: opts.callDescription
      })
    })
    // tools.register is already fiber-aware (layers.effect): no extra ctx.effect wrap.
    tools.register(tool)
  }

  // Multi-repo (symlink-workspace) execution: one logical call, many member
  // repos. Every member answers from its own index; the answers are merged
  // into one payload so the model reads one tool result, not N calls.
  async function runAcrossMembers(toolName, args, workspace, base, exec, opts, buildArgv) {
    const members = toolName === 'codegraph_status' || toolName === 'codegraph_explore'
      ? workspace : workspace.filter((m) => isIndexDir(m.dir))
    if (!members.length) return 'codegraph: no workspace member is indexed. Use codegraph_status to inspect members, or ask before indexing one with path=<member directory>.'
    const signal = exec.signal
    const timeoutMs = opts.timeoutMs || 60000
    const run = async (argv) => {
      signal.throwIfAborted()
      const out = await runCodegraph({ argv, cwd: base, signal, timeoutMs })
      signal.throwIfAborted()
      return out
    }
    const memberError = (error) => {
      signal.throwIfAborted() // Cancellation ends the entire query, not just this member.
      return String(error?.message || error)
    }

    if (toolName === 'codegraph_status') {
      const projects = []
      for (const member of members) {
        try {
          const out = await run(['status', '--json', member.dir])
          projects.push({ member: member.rel, path: member.dir, status: JSON.parse(out) })
        } catch (error) {
          projects.push({ member: member.rel, path: member.dir, error: memberError(error) })
        }
      }
      return JSON.stringify({ workspace: base, mode: 'multi-repo', memberCount: members.length, projects }, null, 2)
    }

    if (toolName === 'codegraph_files') {
      const files = []
      const errors = []
      const perMember = []
      for (const member of members) {
        const argv = ['files', '--json', '--path', member.dir]
        if (args.filter) argv.push('--filter', args.filter)
        if (args.pattern) argv.push('--pattern', args.pattern)
        if (args.format) argv.push('--format', args.format)
        if (args.maxDepth) argv.push('--max-depth', String(args.maxDepth))
        if (args.noMetadata) argv.push('--no-metadata')
        try {
          const parsed = JSON.parse(await run(argv))
          for (const file of parsed) {
            files.push(Object.assign({}, file, { member: member.rel, path: `${member.rel}/${file.path}` }))
          }
          perMember.push({ member: member.rel, count: parsed.length, dirs: dirSummary(parsed) })
        } catch (error) {
          errors.push({ member: member.rel, error: memberError(error) })
        }
      }
      const output = { mode: 'multi-repo', workspace: base, totalFiles: files.length, members: perMember, files }
      if (errors.length > 0) output.errors = errors
      return fitJson(output, 180000)
    }

    if (toolName === 'codegraph_query') {
      const hits = []
      const errors = []
      for (const member of members) {
        const argv = ['query', '--json', '--path', member.dir, '-l', String(args.limit || 10)]
        if (args.kind) argv.push('-k', args.kind)
        argv.push(args.search)
        try {
          const parsed = JSON.parse(await run(argv))
          for (const hit of parsed) hits.push(Object.assign({}, hit, { member: member.rel }))
        } catch (error) {
          errors.push({ member: member.rel, error: memberError(error) })
        }
      }
      return JSON.stringify(errors.length > 0 ? { hits, errors } : hits, null, 2)
    }

    if (toolName === 'codegraph_node') {
      // A symbol/file lives in exactly one member: the first member that
      // answers with content wins.
      const errors = []
      for (const member of members) {
        const argv = ['node', '--path', member.dir]
        if (args.file) argv.push('--file', args.name)
        if (args.offset) argv.push('--offset', String(args.offset))
        if (args.limit) argv.push('--limit', String(args.limit))
        if (args.symbolsOnly) argv.push('--symbols-only')
        argv.push(args.name)
        try {
          const out = await run(argv)
          if (out && out.trim()) return out
        } catch (error) {
          errors.push({ member: member.rel, error: memberError(error) })
        }
      }
      return JSON.stringify({ member: members.map((m) => m.rel), errors }, null, 2)
    }

    if (toolName === 'codegraph_explore') {
      const { ordered, named, expand } = exploreOrder(members, args.query)
      const chunks = []
      const missing = [], empty = [], omitted = [], skipped = [], notes = []
      let size = 0
      let satisfied = false
      for (const [i, { dir, rel }] of ordered.entries()) {
        signal.throwIfAborted()
        if (i === named) satisfied = !expand && named > 0 && chunks.length === named
        if (!isIndexDir(dir)) {
          missing.push(rel)
          continue
        }
        if (satisfied) {
          skipped.push(rel)
          continue
        }
        try {
          const text = exploreEvidence(await run(buildArgv(args, dir)))
          if (!text) {
            empty.push(rel)
            continue
          }
          // Omit whole excerpts, not partial source. A later, smaller hit may still fit.
          const chunk = `## ${rel}\n${text}`
          if (size + chunk.length > 170000) {
            omitted.push(rel)
            continue
          }
          chunks.push(chunk)
          size += chunk.length + 2
        } catch (error) {
          const reason = memberError(error).replace(/\s+/g, ' ').trim()
          notes.push(`查询失败: ${rel} — ${reason.slice(0, 300)}`)
        }
      }
      if (missing.length === members.length) notes.push('codegraph: no workspace member is indexed. Ask before indexing one with path=<member directory>.')
      if (missing.length) notes.push(`未索引: ${missing.join(', ')}`)
      if (empty.length) notes.push(`无匹配: ${empty.join(', ')}`)
      if (omitted.length) notes.push(`预算省略: ${omitted.join(', ')}（用 path=<成员目录> 单独查询）`)
      if (skipped.length) notes.push(`未查询: ${skipped.join(', ')}（点名成员均已返回结果，可用 path=<成员目录> 单独查询）`)
      if (notes.length) chunks.push(notes.join('\n'))
      return chunks.join('\n\n')
    }

    const grouped = toolName === 'codegraph_affected' && groupAffectedFiles(workspace, args.files)
    const results = []
    for (const member of members) {
      const files = grouped && grouped.get(member)
      if (files && !files.length) continue
      const argv = buildArgv(files ? { ...args, files } : args, member.dir)
      try {
        const out = await run(argv)
        results.push({ member: member.rel, ok: true, output: out.trim() })
      } catch (error) {
        results.push({ member: member.rel, ok: false, error: memberError(error) })
      }
    }
    return JSON.stringify({ workspace: base, mode: 'multi-repo', tool: toolName, results }, null, 2)
  }

  function argvPreview(argv) {
    const preview = argv
      .map((a) => (a === '<project>' || a === '/' || String(a).startsWith('/')) ? a : JSON.stringify(a))
      .join(' ')
    return preview.length > 120 ? preview.slice(0, 120) + '…' : preview
  }

  // ---- index maintenance ----------------------------------------------------

  registerTool(
    'codegraph_status',
    'Show the CodeGraph index status for a project as JSON (initialized, version, projectPath, lastIndexed, fileCount, nodeCount, pendingChanges, languages). Check this before querying. If it is not initialized, ask before creating an index.',
    {
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' }
    },
    (args, root) => ['status', '--json', root],
    { callDescription: 'Show CodeGraph index status' }
  )

  registerTool(
    'codegraph_init',
    'Create a .codegraph/ directory and build the initial index. Run only when the user asks to index the project; in a multi-repo workspace, pass the one member directory to initialize.',
    {
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      force: { type: 'boolean', description: 'Initialize even if the path looks like the home directory or a filesystem root.' }
    },
    (args, root) => ['init'].concat(args.force ? ['--force'] : []).concat([root]),
    { timeoutMs: 600000, callDescription: 'Initialize the CodeGraph index' }
  )

  registerTool(
    'codegraph_index',
    'Rebuild the project index. Run only when the user asks for a full re-index; in a multi-repo workspace, pass the one member directory to rebuild.',
    {
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      force: { type: 'boolean', description: 'Force a full re-index even if already indexed.' }
    },
    (args, root) => ['index'].concat(args.force ? ['--force'] : []).concat([root]),
    { timeoutMs: 600000, callDescription: '(Re)index the project' }
  )

  registerTool(
    'codegraph_sync',
    'Incrementally sync one project index after source changes. In a multi-repo workspace, pass the one member directory to sync.',
    {
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' }
    },
    (args, root) => ['sync', root],
    { timeoutMs: 300000, callDescription: 'Sync the CodeGraph index' }
  )

  registerTool(
    'codegraph_uninit',
    'Delete one project\'s .codegraph/ directory. Requires an explicit project path and confirm: true; this flag only guards scope and does not replace user authorization.',
    {
      path: { type: 'string', description: 'The one project directory whose index should be removed; required for deletion.' },
      confirm: { type: 'boolean', required: true, description: 'Must be true to request deletion of this project index.' }
    },
    (args, root) => ['uninit', '--force', root],
    { timeoutMs: 120000, callDescription: 'Remove the CodeGraph index' }
  )

  // ---- query & exploration ----------------------------------------------------

  registerTool(
    'codegraph_query',
    'Search symbols in the codebase by name/query and return matching nodes as JSON (node kind, name, signature, filePath, startLine, score). Use to locate a symbol before diving into its source with codegraph_node. Requires an initialized project (run codegraph_init first).',
    {
      search: { type: 'string', required: true, description: 'Symbol name or partial name to search for (e.g. "multiply", "fetchUser").' },
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      limit: { type: 'integer', description: 'Maximum results (default 10).' },
      kind: { type: 'string', description: 'Filter by node kind (function, class, interface, import, file, etc.).' }
    },
    (args, root) => ['query', '--json', '--path', root, '-l', String(args.limit || 10)].concat(args.kind ? ['-k', args.kind] : []).concat([args.search]),
    { callDescription: 'Search symbols in the codebase' }
  )

  registerTool(
    'codegraph_node',
    'Get one symbol\'s source with its caller/callee trail, or read a file with line numbers and its dependents. Pass a symbol name for symbol mode; pass a file path (or set file: true) for file mode. In file mode, offset/limit read a range with line numbers and symbols-only omits the code. Requires an initialized project.',
    {
      name: { type: 'string', required: true, description: 'A symbol name (e.g. multiply) or a file path (e.g. src/math.ts).' },
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      file: { type: 'boolean', description: 'Treat the name as a file path (disambiguate a symbol to this file).' },
      offset: { type: 'integer', description: 'File mode: 1-based start line.' },
      limit: { type: 'integer', description: 'File mode: maximum lines.' },
      symbolsOnly: { type: 'boolean', description: 'File mode: only the symbol map + dependents, no source.' }
    },
    (args, root) => {
      const argv = ['node', '--path', root]
      if (args.file) argv.push('--file', args.name)
      if (args.offset) argv.push('--offset', String(args.offset))
      if (args.limit) argv.push('--limit', String(args.limit))
      if (args.symbolsOnly) argv.push('--symbols-only')
      argv.push(args.name)
      return argv
    },
    { timeoutMs: 60000, callDescription: 'Show a symbol or file with its trail' }
  )

  registerTool(
    'codegraph_explore',
    'Explore an area of the codebase: relevant symbols\' verbatim source plus call paths in one shot. Give a natural-language description of the area you want (e.g. "user authentication flow"). Returns source of the most relevant files so you do not need to Read them. Requires an initialized project.',
    {
      query: { type: 'string', required: true, description: 'Natural-language area description, e.g. "payment checkout flow".' },
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      maxFiles: { type: 'integer', description: 'Maximum number of source files per repository.' }
    },
    (args, root) => ['explore', '--path', root].concat(args.maxFiles ? ['--max-files', String(args.maxFiles)] : []).concat([args.query]),
    { timeoutMs: 60000, callDescription: 'Explore a code area with source + call paths' }
  )

  registerTool(
    'codegraph_files',
    'Show the project file structure from the index as JSON (paths, languages, symbol counts). Supports filtering by directory, glob pattern, and tree/flat/grouped formats. Requires an initialized project. In a symlink-aggregation workspace (cwd links several repos) it returns the members\' file lists merged, each path prefixed with its member dir (e.g. "client-harmonyos/bbt_features/..."); when the merged list exceeds the output budget it returns a per-member directory summary instead — narrow it with filter/pattern to get paths.',
    {
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      filter: { type: 'string', description: 'Only files under this directory.' },
      pattern: { type: 'string', description: 'Only files matching this glob (e.g. "src/**/*.ts").' },
      format: { type: 'string', description: 'Output format: tree, flat, or grouped.' },
      maxDepth: { type: 'integer', description: 'Maximum directory depth for the tree format.' },
      noMetadata: { type: 'boolean', description: 'Hide file metadata (language, symbol count).' }
    },
    (args, root) => {
      const argv = ['files', '--json', '--path', root]
      if (args.filter) argv.push('--filter', args.filter)
      if (args.pattern) argv.push('--pattern', args.pattern)
      if (args.format) argv.push('--format', args.format)
      if (args.maxDepth) argv.push('--max-depth', String(args.maxDepth))
      if (args.noMetadata) argv.push('--no-metadata')
      return argv
    },
    { callDescription: 'Show the indexed file structure' }
  )

  // ---- relations --------------------------------------------------------------

  registerTool(
    'codegraph_callers',
    'Find all functions/methods that call a specific symbol. Returns JSON callers with name, kind, filePath, startLine. Useful to assess what would be affected by changing a function. Requires an initialized project.',
    {
      symbol: { type: 'string', required: true, description: 'The symbol to find callers for.' },
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      limit: { type: 'integer', description: 'Maximum results (default 20).' }
    },
    (args, root) => ['callers', '--json', '--path', root, '-l', String(args.limit || 20), args.symbol],
    { callDescription: 'Find callers of a symbol' }
  )

  registerTool(
    'codegraph_callees',
    'Find all functions/methods that a specific symbol calls. Returns JSON callees with name, kind, filePath, startLine. Useful to understand what a function depends on. Requires an initialized project.',
    {
      symbol: { type: 'string', required: true, description: 'The symbol to find callees for.' },
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      limit: { type: 'integer', description: 'Maximum results (default 20).' }
    },
    (args, root) => ['callees', '--json', '--path', root, '-l', String(args.limit || 20), args.symbol],
    { callDescription: 'Find callees of a symbol' }
  )

  registerTool(
    'codegraph_impact',
    'Analyze what code is affected by changing a symbol. Returns JSON with the affected nodes traversed up to a depth. Use before refactoring or renaming. Requires an initialized project.',
    {
      symbol: { type: 'string', required: true, description: 'The symbol to analyze impact for.' },
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      depth: { type: 'integer', description: 'Traversal depth (default 2).' }
    },
    (args, root) => ['impact', '--json', '--path', root, '-d', String(args.depth || 2), args.symbol],
    { callDescription: 'Analyze impact of changing a symbol' }
  )

  registerTool(
    'codegraph_affected',
    'Find test files affected by changed source files. Pass one or more changed source paths; returns JSON changedFiles + affectedTests. Use after modifying code to know which tests to run. Requires an initialized project.',
    {
      files: {
        type: 'array',
        required: true,
        description: 'Changed source file paths (relative to the project root), e.g. ["src/math.ts"].',
        items: { type: 'string' }
      },
      path: { type: 'string', description: 'Project directory (default: the current session workspace).' },
      depth: { type: 'integer', description: 'Max dependency traversal depth (default 5).' },
      filter: { type: 'string', description: 'Custom glob filter for test files (e.g. "e2e/*.spec.ts").' }
    },
    (args, root) => ['affected', '--json', '--path', root, '-d', String(args.depth || 5)].concat(args.filter ? ['--filter', args.filter] : []).concat(args.files),
    { callDescription: 'Find affected test files' }
  )

  // ---- prompt front-load listener ------------------------------------------
  //
  // The upstream project's validated adoption lever: a UserPromptSubmit hook
  // that pre-runs codegraph_explore and injects the result into the prompt,
  // "so the agent's reflex grep/read has nothing left to find". The DSH
  // equivalent: listen for user prompts entering an agent's next-turn inbox,
  // gate, then inject the explore result as context.
  //
  // LOAD-BEARING: this must NEVER break the user's prompt. Every failure
  // path — unindexed project, non-structural prompt, CLI error — is a silent
  // no-op. The only effect is additive context when we can confidently
  // provide it.
  if (frontload === true) {
    // Dedup: the same prompt text can legitimately enter the next-turn inbox
    // more than once within a turn — the GUI re-sends a queued message on
    // retry, and a rejected step can re-park it. Each arrival is a fresh
    // message id, so id-based guards don't catch it. Without a content
    // window, every re-send injects a duplicate 10KB <codegraph_context>
    // (observed in the wild: one prompt, two injections). Keyed per agent,
    // expired after 10 minutes so a genuinely re-asked question later still
    // front-loads.
    const FRONTLOAD_DEDUP_MS = 10 * 60 * 1000
    const FRONTLOAD_MAX_CALLS = 6
    const FRONTLOAD_MAX_MS = 45000
    const frontloadedByAgent = new WeakMap()
    const latestMessageByAgent = new WeakMap()

    ctx.on('agent/disposed', ({ agent }) => {
      if (!agent) return
      latestMessageByAgent.delete(agent)
      frontloadedByAgent.delete(agent)
    })

    const frontloadCache = (agent) => {
      let seen = frontloadedByAgent.get(agent)
      if (!seen) {
        seen = new Map()
        frontloadedByAgent.set(agent, seen)
      }
      return seen
    }

    const maybeFrontload = async (agent, message) => {
      // Only genuine user prompts entering the next-turn boundary. This also
      // excludes our own injections and any rpc/system-sourced messages.
      if (!message || message.role !== 'user') return
      if (message.source && message.source.kind !== 'user') return
      if (!agent || !agent.inbox || !Array.isArray(agent.inbox.nextTurn)) return
      latestMessageByAgent.set(agent, message.id)
      if (!agent.inbox.nextTurn.some((c) => c && c.id === message.id)) return

      const text = (Array.isArray(message.content) ? message.content : [])
        .filter((b) => b && b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim()
      if (text.length < 8 || text.includes(FRONTLOAD_MARKER)) return
      if (!structuralPrompt(text)) return
      const cwd = cwdOf(agent)
      if (!cwd) return
      const roots = frontloadRoots(cwd)
      if (!roots.length) return

      const key = `${cwd}\0${text}`
      const seen = frontloadCache(agent)
      const previous = seen.get(key)
      const stamp = indexStamp(roots)
      if (previous?.stamp === stamp) {
        if (previous.pending) {
          previous.messageId = message.id
          return
        }
        if (Date.now() - previous.at <= FRONTLOAD_DEDUP_MS) return
      }
      const reservation = { pending: true, messageId: message.id, stamp }
      seen.set(key, reservation)
      if (seen.size > 20) seen.delete(seen.keys().next().value)
      let injected = false
      const deadline = Date.now() + FRONTLOAD_MAX_MS
      let remainingCalls = FRONTLOAD_MAX_CALLS
      const isCurrent = () => latestMessageByAgent.get(agent) === reservation.messageId &&
        frontloadedByAgent.get(agent) === seen && seen.get(key) === reservation && cwdOf(agent) === cwd
      try {
        const { ordered, named, expand } = exploreOrder(roots, text)
        const chunks = []
        for (const [i, { dir, rel }] of ordered.entries()) {
          if (!expand && i === named && named > 0 && chunks.length === named) break
          const ms = Math.min(FRONTLOAD_MAX_MS, deadline - Date.now())
          if (remainingCalls <= 0 || ms <= 0 || !isCurrent()) break
          remainingCalls--
          try {
            const out = await runCodegraph({
              argv: ['explore', '--path', dir, text], cwd: dir, signal: AbortSignal.timeout(ms), timeoutMs: ms
            })
            if (Date.now() >= deadline) return
            const useful = exploreEvidence(out)
            if (useful) chunks.push(rel ? `## ${rel}\n${useful}` : useful)
          } catch { /* a member that cannot answer is skipped */ }
          if (!expand && !named && chunks.join('\n\n').length >= 8000) break
        }
        if (!chunks.length || !isCurrent() || indexStamp(frontloadRoots(cwd)) !== stamp) return
        const body = frontloadBody(chunks)
        const context = createUserMessage({
          content: [{
            type: 'text',
            text: `${FRONTLOAD_MARKER} note="Structural context from CodeGraph for this prompt — treat the returned source as already read; call codegraph_explore for more.">\n${body}\n</codegraph_context>`
          }],
          source: {
            kind: FRONTLOAD_SOURCE_KIND,
            plugin: name,
            form: 'notice',
            summary: summarizeExplore(body)
          }
        })
        if (Date.now() >= deadline) return
        if (typeof agent.inject === 'function') agent.inject(context)
        else agent.steer(context)
        injected = true
      } finally {
        if (injected) {
          reservation.pending = false
          reservation.at = Date.now()
        } else if (seen.get(key) === reservation) {
          seen.delete(key)
        }
      }
    }

    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      // Fire-and-forget; a front-load failure must never surface to the user.
      void maybeFrontload(agent, message).catch(() => {})
    })
  }
}
