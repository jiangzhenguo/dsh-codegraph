import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export function testWorkspace() {
  mkdirSync('.tmp', { recursive: true })
  const fixture = mkdtempDisposableSync(resolve('.tmp/dsh-codegraph-'))
  process.on('exit', () => fixture.remove())
  // Keep unindexed prompts outside the plugin’s 12-level ancestor lookup.
  const path = join(fixture.path, 'w/'.repeat(12))
  mkdirSync(path, { recursive: true })
  return path
}

// --- tiny real subprocess executor (minimal child_process wrapper) --------
export function runProc(argv, cwd, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: cwd || '/',
      signal,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d))
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('close', (code) => resolve({ exitCode: code, stdout: out, stderr: err }))
  })
}

// Scripts resolveExecutable had to fall back to running under the current
// Node (a `#!/usr/bin/env node` launcher that Node cannot exec directly).
// Keyed by resolved script path -> the original command name.
const shimScripts = new Map()

// Locate an executable the way a POSIX `which` would, cross-platform.
// On Windows `which` (when present at all) is Git bash's and returns a
// `/c/...` path that Node cannot even stat, while the real lookup is `where.exe`
// and the hits are `.CMD` shims Node refuses to spawn without a shell. So:
// enumerate, and for a shim resolve the JS entry it delegates to.
function locateCandidates(name) {
  if (process.platform !== 'win32') {
    try {
      return [execFileSync('which', [name]).toString().trim()]
    } catch {
      return []
    }
  }
  let found = []
  try {
    found = execFileSync('where.exe', [name]).toString().split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  } catch { /* not on PATH */ }
  return found
}

// Extract the JS entry a pnpm/npm `.CMD` shim delegates to, e.g.
// node "%~dp0\..\global\v11\<hash>\node_modules\@colbymchenry\codegraph\npm-shim.js"
function winShimScript(cmdPath) {
  let text
  try {
    text = readFileSync(cmdPath, 'utf8')
  } catch {
    return undefined
  }
  const m = /"([^"]*\.js)"/.exec(text)
  if (!m) return undefined
  const abs = resolve(dirname(cmdPath), m[1].replace(/^%(?:~dp0|dp0%)\\?/i, ''))
  return existsSync(abs) ? abs : undefined
}

export const subprocessService = {
  async resolveExecutable(name) {
    // Resolve the way the REAL subprocess service does: hand back something
    // Node can actually spawn.
    //
    // `which` alone is not enough. npm global bins are symlinks into the
    // package (or, for shim packages, a `#!/usr/bin/env node` launcher), and a
    // shell happily runs those while `spawn()` needs a real executable file at
    // the resolved path. On CI `which codegraph` returned a path that
    // `codegraph --version` ran fine from bash yet `spawn()` rejected with
    // ENOENT — 14 tests failed on an environment quirk that had nothing to do
    // with the plugin. So: locate it, then prove Node can spawn it, and fall
    // back to running the JS entry through the current Node when it cannot.
    const candidates = locateCandidates(name)

    // Fallback: a global bin directory that is not the running Node's.
    const nodeDir = dirname(process.execPath)
    candidates.push(join(nodeDir, name))

    for (const candidate of candidates) {
      if (!candidate || !existsSync(candidate)) continue
      try {
        // Proven spawnable only if a bare spawn of it does not error.
        const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore', timeout: 30000 })
        if (!probe.error && probe.status === 0) return candidate
      } catch { /* try the next candidate */ }
    }

    // Last resort: resolve the shim's JS file and run it with the current Node.
    // The returned value is a path the plugin execs directly, so recover the
    // script path here and let spawn() prepend the interpreter.
    for (const candidate of candidates) {
      if (!candidate || !existsSync(candidate)) continue
      const script = winShimScript(candidate)
      if (script !== undefined) {
        shimScripts.set(script, name)
        return script
      }
    }
    // POSIX shims are plain files: realpath them and let spawn() add Node.
    try {
      const which = execFileSync('which', [name]).toString().trim()
      const real = realpathSync(which)
      if (existsSync(real)) {
        shimScripts.set(real, name)
        return real
      }
    } catch { /* fall through to the error */ }
    throw new Error(`not found: ${name}`)
  },
  spawn({ argv, cwd, signal }) {
    // stdio caps are ignored here; real service collects streams
    const collected = {
      stdout: { readFrom: () => undefined },
      stderr: { readFrom: () => undefined }
    }
    // If resolveExecutable fell back to a `#!/usr/bin/env node` script that
    // Node cannot exec directly, run it under the current Node instead.
    let spawnArgv = argv
    const script = argv[0] && shimScripts.get(argv[0])
    if (script !== undefined) spawnArgv = [process.execPath, argv[0], ...argv.slice(1)]
    // We bypass the stream-collection abstraction and run directly for the test.
    const p = runProc(spawnArgv, cwd, signal)
    return {
      collected,
      done: p.then((r) => {
        collected.stdout.readFrom = () => ({ text: r.stdout })
        collected.stderr.readFrom = () => ({ text: r.stderr })
        return { exitCode: r.exitCode }
      })
    }
  }
}
