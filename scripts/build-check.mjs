// tier1.build: clone the policy at the pinned commit and run `make build` with
// a dummy group id and no credentials. Unified-model policies only; split
// policies report `skipped` until #1360.
//
// Result semantics:
//   pass     make build exited 0
//   fail     the policy did not build (make exited non-zero, a shape problem
//            found by the prep, or files missing at the policy path)
//   error    the check itself could not run (clone failed, timeout, toolchain
//            missing, an unexpected exception)
//   skipped  outside this check's scope (split model, non-GitHub host)
//
// The full log is written to `logPath` for the workflow to keep as an artifact.

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DUMMY_GROUP_ID, PolicyShapeError, prepareUnifiedPolicy } from './build-prep.mjs'

export const BUILD_TIMEOUT_MS = 12 * 60 * 1000
export const CLONE_TIMEOUT_MS = 5 * 60 * 1000
export const PREP_STEP_TIMEOUT_MS = 5 * 60 * 1000
export const EXCERPT_MAX_LINES = 200
// Matches details.log_excerpt maxLength in schema/check-run-payload.schema.json.
export const EXCERPT_MAX_CHARS = 4000

/**
 * The environment every child process gets: an allowlist, never the runner's
 * own environment, plus the dummy group id under every name the PDK tooling
 * reads. Mirrors the worker's childProcessEnv + buildPdkEnv, minus credentials.
 */
export function buildEnv(source = process.env, { groupId = DUMMY_GROUP_ID, cargoTargetDir } = {}) {
  const env = {}
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'RUSTUP_HOME', 'CARGO_HOME', 'RUSTUP_TOOLCHAIN']) {
    if (source[key]) env[key] = source[key]
  }
  return {
    ...env,
    TERM: 'dumb',
    CI: 'true',
    GIT_TERMINAL_PROMPT: '0',
    CARGO_TERM_COLOR: 'never',
    NO_COLOR: '1',
    ...(cargoTargetDir ? { CARGO_TARGET_DIR: cargoTargetDir } : {}),
    // Worker #1062: let wasm-ld emit imports for host functions.
    CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS: '-Clink-arg=--allow-undefined',
    ANYPOINT_ORG: groupId,
    ANYPOINT_ORG_ID: groupId,
    GROUP_ID: groupId,
    POLICY_GROUP_ID: groupId,
    ASSET_GROUP_ID: groupId,
  }
}

/** Last EXCERPT_MAX_LINES lines of the log, cut to the last EXCERPT_MAX_CHARS characters. */
export function logExcerpt(text) {
  const lines = text.replace(/\s+$/, '').split('\n')
  let tail = lines.slice(-EXCERPT_MAX_LINES).join('\n')
  if (tail.length > EXCERPT_MAX_CHARS) tail = tail.slice(tail.length - EXCERPT_MAX_CHARS)
  return tail
}

/** Clip a message to the contract's 500-character limit. */
export const clipMessage = (s) => (s.length <= 500 ? s : `${s.slice(0, 497)}...`)

/**
 * Run a command with stdout and stderr appended to `logPath`. Kills the whole
 * process group on timeout so cargo children do not outlive make.
 */
export function runLogged(cmd, args, { cwd, env, logPath, timeoutMs }) {
  return new Promise((resolveP) => {
    appendFileSync(logPath, `$ ${[cmd, ...args].join(' ')}\n`)
    const fd = openSync(logPath, 'a')
    let timedOut = false
    let settled = false
    const done = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      closeSync(fd)
      resolveP(result)
    }
    let child
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', fd, fd], detached: true, shell: false })
    } catch (err) {
      appendFileSync(logPath, `could not start ${cmd}: ${err.message}\n`)
      return done({ code: null, timedOut: false, spawnError: err.message })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }, timeoutMs)
    child.on('error', (err) => {
      appendFileSync(logPath, `could not start ${cmd}: ${err.message}\n`)
      done({ code: null, timedOut: false, spawnError: err.message })
    })
    child.on('close', (code) => done({ code, timedOut }))
  })
}

/** Run a command and return trimmed stdout, or undefined on failure. */
export function capture(cmd, args, { cwd, env, timeoutMs = 60_000 }) {
  return new Promise((resolveP) => {
    let out = ''
    let child
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], shell: false })
    } catch {
      return resolveP(undefined)
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', (chunk) => {
      out += chunk.toString()
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolveP(undefined)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveP(code === 0 && out.trim() ? out.trim() : undefined)
    })
  })
}

/** Default command layer. Tests replace pieces of it. */
export function defaultDeps() {
  return {
    async clone({ repoUrl, commitSha, dir, env, logPath }) {
      const git = (...args) => runLogged('git', args, { cwd: dir, env, logPath, timeoutMs: CLONE_TIMEOUT_MS })
      // No submodules, no credentials, no hooks: only the pinned commit's tree.
      const steps = [
        ['init', ['init', '-q']],
        ['remote', ['remote', 'add', 'origin', repoUrl]],
        ['fetch', ['-c', 'credential.helper=', 'fetch', '--depth', '1', '--no-tags', 'origin', commitSha]],
        ['checkout', ['-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '--detach', 'FETCH_HEAD']],
      ]
      for (const [name, args] of steps) {
        const r = await git(...args)
        if (r.timedOut) return { ok: false, reason: `git ${name} timed out` }
        if (r.code !== 0) return { ok: false, reason: `git ${name} failed` }
      }
      return { ok: true }
    },
    async probeCargoTargetDir({ policyDir, env }) {
      const out = await capture('cargo', ['metadata', '--format-version=1', '--no-deps', '--offline'], {
        cwd: policyDir,
        env,
      })
      if (!out) return undefined
      try {
        const dir = JSON.parse(out).target_directory
        return typeof dir === 'string' && dir ? dir : undefined
      } catch {
        return undefined
      }
    },
    async makeTargetExists({ policyDir, env, target }) {
      return await new Promise((resolveP) => {
        let stderr = ''
        const child = spawn('make', ['-n', target], { cwd: policyDir, env, stdio: ['ignore', 'ignore', 'pipe'] })
        child.stderr.on('data', (c) => {
          stderr += c.toString()
        })
        child.on('error', () => resolveP(false))
        child.on('close', (code) => resolveP(code === 0 || !/No rule to make target/i.test(stderr)))
      })
    },
    async readMeta({ policyDir, env }) {
      const opts = { cwd: policyDir, env }
      const cli = (...a) => capture('anypoint-cli-v4', ['pdk', 'policy-project', 'definition', 'get', ...a], opts)
      const [definitionName, definitionNamespace, crateName] = await Promise.all([
        cli('gcl-metadata-name'),
        cli('gcl-metadata-namespace'),
        capture('cargo', ['anypoint', 'get-name'], opts),
      ])
      return { definitionName, definitionNamespace, crateName }
    },
    runMake({ policyDir, env, target, logPath, timeoutMs }) {
      return runLogged('make', [target], { cwd: policyDir, env, logPath, timeoutMs })
    },
  }
}

const skipped = (message) => ({ status: 'skipped', message })
const errored = (message) => ({ status: 'error', message: clipMessage(message) })

/**
 * Run the build check. Never throws: every outcome maps to a result.
 *
 * input: { commitSha, repoUrl, subPath, projectType }
 * opts:  { logPath, workRoot?, env?, deps?, buildTimeoutMs? }
 */
export async function runBuildCheck(input, opts) {
  const { logPath } = opts
  mkdirSync(dirname(logPath), { recursive: true })
  appendFileSync(logPath, `tier1.build at ${input.commitSha}\n`)
  try {
    return await runBuildCheckInner(input, opts)
  } catch (err) {
    appendFileSync(logPath, `unexpected error: ${err?.stack ?? err}\n`)
    return errored(`The build check failed unexpectedly: ${err?.message ?? err}`)
  }
}

async function runBuildCheckInner({ commitSha, repoUrl, subPath = '', projectType = '' }, opts) {
  const { logPath, buildTimeoutMs = BUILD_TIMEOUT_MS } = opts
  const deps = { ...defaultDeps(), ...(opts.deps ?? {}) }
  const log = (line) => appendFileSync(logPath, `${line}\n`)

  if (projectType === 'split') {
    return skipped('Split-model policies are not built by this check yet (#1360).')
  }
  if (!repoUrl) return errored('The run was dispatched without a repository URL.')
  if (new URL(repoUrl).hostname !== 'github.com') {
    return skipped('Only GitHub-hosted policies are built by this check for now.')
  }

  const parent = opts.workRoot ?? tmpdir()
  mkdirSync(parent, { recursive: true })
  const workRoot = mkdtempSync(join(parent, 'tier1-build-'))
  try {
    const baseEnv = buildEnv(opts.env ?? process.env)
    const cloned = await deps.clone({ repoUrl, commitSha, dir: workRoot, env: baseEnv, logPath })
    if (!cloned.ok) {
      return errored(`Could not fetch commit ${commitSha.slice(0, 12)} from the repository (${cloned.reason}).`)
    }

    const policyDir = subPath ? join(workRoot, subPath) : workRoot
    const missing = ['Makefile', 'Cargo.toml'].filter((f) => !existsSync(join(policyDir, f)))
    if (missing.length > 0) {
      const where = subPath ? `"${subPath}"` : 'the repository root'
      return { status: 'fail', message: clipMessage(`No ${missing.join(' or ')} at ${where}.`) }
    }

    const cargoTargetDir = await deps.probeCargoTargetDir({ policyDir, env: baseEnv })
    const env = buildEnv(opts.env ?? process.env, { cargoTargetDir })
    try {
      await prepareUnifiedPolicy(policyDir, {
        log,
        probeCargoTargetDir: async () => cargoTargetDir,
        makeTargetExists: (target) => deps.makeTargetExists({ policyDir, env, target }),
        runMakeTarget: (target) =>
          deps.runMake({ policyDir, env, target, logPath, timeoutMs: PREP_STEP_TIMEOUT_MS }),
        readMeta: () => deps.readMeta({ policyDir, env }),
      })
    } catch (err) {
      if (err instanceof PolicyShapeError) {
        log(err.message)
        return {
          status: 'fail',
          message: clipMessage(err.message),
          details: { log_excerpt: logExcerpt(readFileSync(logPath, 'utf8')) },
        }
      }
      log(`prep error: ${err.message}`)
      return errored(`Build preparation failed: ${err.message}`)
    }

    const r = await deps.runMake({ policyDir, env, target: 'build', logPath, timeoutMs: buildTimeoutMs })
    if (r.timedOut) {
      return errored(`make build did not finish within ${Math.round(buildTimeoutMs / 60000)} minutes.`)
    }
    if (r.spawnError) return errored(`Could not run make: ${r.spawnError}`)
    if (r.code === 0) return { status: 'pass', message: 'make build succeeded.' }
    return {
      status: 'fail',
      message: `make build failed (exit ${r.code}).`,
      details: { log_excerpt: logExcerpt(readFileSync(logPath, 'utf8')) },
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}
