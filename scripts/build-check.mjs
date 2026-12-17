// tier1.build: clone the policy at the pinned commit and run `make build` with
// a dummy group id and no credentials. Unified policies build as they are.
// Split policies build the definition, then the implementation with a
// credential shim in front of the Anypoint CLI (see writeCredentialShim).
//
// Result semantics:
//   pass     make build exited 0
//   fail     the policy did not build (make exited non-zero, a shape problem
//            found by the prep, or files missing at the policy path)
//   error    the check itself could not run (clone failed, timeout, toolchain
//            missing, an unexpected exception)
//   skipped  outside this check's scope (non-GitHub host, or a split policy
//            dispatched without its implementation repository)
//
// The full log is written to `logPath` for the workflow to keep as an artifact.

import { spawn } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import {
  DUMMY_GROUP_ID,
  PolicyShapeError,
  ensureConfigGenOutputDir,
  ensureGeneratedModFile,
  prepareUnifiedPolicy,
  repointTargetDir,
  rewriteCargoGroupId,
} from './build-prep.mjs'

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

/**
 * Where the definition build leaves its output, relative to the definition root.
 * The shim copies it into the Exchange cache the implementation reads.
 */
export const DEFINITION_OUTPUT_DIR = 'target/definition'

/**
 * The implementation Makefile of a split policy runs two `anypoint-cli-v4 pdk`
 * subcommands that demand an Exchange login before doing any work: `fetch-policy`
 * (download the definition) and `install-policy` (copy local files). Neither needs
 * the network (#1360), so a check build without credentials stands in for both:
 *
 *   pdk fetch-policy --gav=<g>:<a>:<v>   copies the locally built definition into
 *                                        ~/.exchange/exchange_modules/<g>/<a>/<v>/
 *   pdk install-policy ...               does nothing and exits 0
 *
 * Every other invocation runs the real CLI. The script is written outside the
 * submitter's tree and put first on PATH for the implementation steps only.
 * Returns the directory to put on PATH.
 */
export function writeCredentialShim({ dir, definitionOutput, realCli }) {
  mkdirSync(dir, { recursive: true })
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`
  const script = [
    '#!/bin/sh',
    '# Generated by policy-checks (tier1.build, split model). No credentials needed.',
    'if [ "$1" = pdk ] && [ "$2" = fetch-policy ]; then',
    '  gav="${3#--gav=}"',
    '  case "$gav" in *[!A-Za-z0-9._:-]*|"") echo "shim: unsupported --gav" >&2; exit 2;; esac',
    '  g=${gav%%:*}; rest=${gav#*:}; a=${rest%%:*}; v=${rest#*:}',
    '  case "$v" in *:*) echo "shim: unsupported --gav" >&2; exit 2;; esac',
    '  dest="$HOME/.exchange/exchange_modules/$g/$a/$v"',
    `  mkdir -p "$dest" && cp -R ${q(definitionOutput)}/. "$dest/" && echo "shim: seeded $dest" && exit 0`,
    '  exit 1',
    'fi',
    'if [ "$1" = pdk ] && [ "$2" = install-policy ]; then',
    '  echo "shim: pdk install-policy skipped (it needs an Exchange login and only copies local files)"',
    '  exit 0',
    'fi',
    `exec ${q(realCli)} "$@"`,
    '',
  ].join('\n')
  const file = join(dir, 'anypoint-cli-v4')
  writeFileSync(file, script, { mode: 0o755 })
  chmodSync(file, 0o755)
  return dir
}

/** First `anypoint-cli-v4` on PATH, or undefined. */
export function findOnPath(name, pathVar = process.env.PATH ?? '') {
  for (const d of pathVar.split(delimiter)) {
    if (!d) continue
    const candidate = join(d, name)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Post-build hook (#1377): the crate checks run on the built checkout while it still
 * exists. A hook failure is logged and never fails the build check.
 */
async function notifyBuilt(opts, ctx) {
  if (!opts.onBuilt) return
  try {
    await opts.onBuilt({ ...ctx, logPath: opts.logPath })
  } catch (err) {
    appendFileSync(opts.logPath, `post-build checks error: ${err?.message ?? err}\n`)
  }
}

const skipped = (message) => ({ status: 'skipped', message })
const errored = (message) => ({ status: 'error', message: clipMessage(message) })

/**
 * Run the build check. Never throws: every outcome maps to a result.
 *
 * input: { commitSha, repoUrl, subPath, projectType }
 * opts:  { logPath, workRoot?, env?, deps?, buildTimeoutMs?, onBuilt? }
 *         onBuilt({ crateDir, env, logPath }) runs after a passing build (#1377).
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

async function runBuildCheckInner(input, opts) {
  const { commitSha, repoUrl, subPath = '', projectType = '' } = input
  const { logPath, buildTimeoutMs = BUILD_TIMEOUT_MS } = opts
  const deps = { ...defaultDeps(), ...(opts.deps ?? {}) }
  const log = (line) => appendFileSync(logPath, `${line}\n`)

  if (projectType === 'split') return await runSplitBuild(input, opts, deps)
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
    if (r.code === 0) {
      await notifyBuilt(opts, { crateDir: policyDir, env })
      return { status: 'pass', message: 'make build succeeded.' }
    }
    return {
      status: 'fail',
      message: `make build failed (exit ${r.code}).`,
      details: { log_excerpt: logExcerpt(readFileSync(logPath, 'utf8')) },
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}

/**
 * Split model: build the definition root, then the implementation root with the
 * credential shim. Same outcomes as the unified build.
 */
async function runSplitBuild(input, opts, deps) {
  const { commitSha, repoUrl, subPath = '', implementationRepoUrl = '', implementationSubPath = '' } = input
  const implementationCommitSha = input.implementationCommitSha ?? ''
  const { logPath, buildTimeoutMs = BUILD_TIMEOUT_MS } = opts
  const log = (line) => appendFileSync(logPath, `${line}\n`)

  if (!implementationRepoUrl || !implementationCommitSha) {
    return skipped('The run did not include the implementation repository, so this split policy was not built.')
  }
  if (!repoUrl) return errored('The run was dispatched without a repository URL.')
  for (const u of [repoUrl, implementationRepoUrl]) {
    if (new URL(u).hostname !== 'github.com') {
      return skipped('Only GitHub-hosted policies are built by this check for now.')
    }
  }

  const parent = opts.workRoot ?? tmpdir()
  mkdirSync(parent, { recursive: true })
  const workRoot = mkdtempSync(join(parent, 'tier1-build-'))
  try {
    const baseEnv = buildEnv(opts.env ?? process.env)
    // One clone when both roots live in the same repository at the same commit
    // (the usual layout), so sibling path dependencies keep resolving. The clone
    // dir has a neutral name: `definition` or `implementation` in the path
    // confuses some PDK Makefile probes (P4A #13).
    const sameClone =
      repoUrl.replace(/\.git$/, '') === implementationRepoUrl.replace(/\.git$/, '') &&
      commitSha === implementationCommitSha
    const defClone = join(workRoot, sameClone ? 'src' : 'def-src')
    const implClone = sameClone ? defClone : join(workRoot, 'impl-src')
    mkdirSync(defClone, { recursive: true })
    if (!sameClone) mkdirSync(implClone, { recursive: true })

    const clones = [[repoUrl, commitSha, defClone, 'definition']]
    if (!sameClone) clones.push([implementationRepoUrl, implementationCommitSha, implClone, 'implementation'])
    for (const [url, sha, dir, which] of clones) {
      const cloned = await deps.clone({ repoUrl: url, commitSha: sha, dir, env: baseEnv, logPath })
      if (!cloned.ok) {
        return errored(`Could not fetch the ${which} commit ${sha.slice(0, 12)} from the repository (${cloned.reason}).`)
      }
    }

    const defDir = subPath ? join(defClone, subPath) : defClone
    const implDir = implementationSubPath ? join(implClone, implementationSubPath) : implClone
    const missing = [
      ...(existsSync(join(defDir, 'Makefile')) ? [] : [`Makefile at the definition root ${subPath ? `"${subPath}"` : '(repository root)'}`]),
      ...['Makefile', 'Cargo.toml']
        .filter((f) => !existsSync(join(implDir, f)))
        .map((f) => `${f} at the implementation root ${implementationSubPath ? `"${implementationSubPath}"` : '(repository root)'}`),
    ]
    if (missing.length > 0) return { status: 'fail', message: clipMessage(`Missing ${missing.join(' and ')}.`) }

    const excerpt = () => ({ log_excerpt: logExcerpt(readFileSync(logPath, 'utf8')) })
    const runStep = async (label, dir, env, target, timeoutMs) => {
      log(`--- ${label}: make ${target}`)
      const r = await deps.runMake({ policyDir: dir, env, target, logPath, timeoutMs })
      if (r.timedOut) return { result: errored(`${label}: make ${target} did not finish within ${Math.round(timeoutMs / 60000)} minutes.`) }
      if (r.spawnError) return { result: errored(`Could not run make: ${r.spawnError}`) }
      if (r.code !== 0) {
        return { result: { status: 'fail', message: clipMessage(`${label}: make ${target} failed (exit ${r.code}).`), details: excerpt() } }
      }
      return {}
    }

    // 1. The definition builds on its own, no Exchange.
    const defStep = await runStep('definition', defDir, baseEnv, 'build', buildTimeoutMs)
    if (defStep.result) return defStep.result
    const definitionOutput = join(defDir, DEFINITION_OUTPUT_DIR)
    if (!existsSync(definitionOutput)) {
      log(`definition build did not produce ${DEFINITION_OUTPUT_DIR}`)
      return {
        status: 'fail',
        message: clipMessage(`The definition build did not produce ${DEFINITION_OUTPUT_DIR}.`),
        details: excerpt(),
      }
    }

    // 2. The implementation, with the shim in front of the Anypoint CLI.
    const realCli = (deps.findCli ?? findOnPath)('anypoint-cli-v4', baseEnv.PATH)
    if (!realCli) return errored('The Anypoint CLI is not installed on the runner.')
    const shimDir = writeCredentialShim({ dir: join(workRoot, 'shim'), definitionOutput, realCli })
    const cargoTargetDir = await deps.probeCargoTargetDir({ policyDir: implDir, env: baseEnv })
    const env = buildEnv(opts.env ?? process.env, { cargoTargetDir })
    env.PATH = `${shimDir}${delimiter}${env.PATH ?? ''}`

    const cargoPath = join(implDir, 'Cargo.toml')
    writeFileSync(cargoPath, rewriteCargoGroupId(readFileSync(cargoPath, 'utf8'), DUMMY_GROUP_ID), 'utf8')
    log(`prep: set Cargo.toml group_id to ${DUMMY_GROUP_ID}`)
    const mkPath = join(implDir, 'Makefile')
    if (cargoTargetDir) {
      const mk = readFileSync(mkPath, 'utf8')
      const next = repointTargetDir(mk, cargoTargetDir)
      if (next !== mk) {
        writeFileSync(mkPath, next, 'utf8')
        log(`prep: pointed TARGET_DIR at ${cargoTargetDir}`)
      }
    }
    if (await deps.makeTargetExists({ policyDir: implDir, env, target: 'build-asset-files' })) {
      const outDir = ensureConfigGenOutputDir(implDir)
      if (outDir) log(`prep: ensured ${outDir}/ exists`)
      const assets = await runStep('implementation', implDir, env, 'build-asset-files', PREP_STEP_TIMEOUT_MS)
      if (assets.result) return assets.result
      const mod = ensureGeneratedModFile(implDir)
      if (mod) log(`prep: wrote ${mod}`)
    }
    const implStep = await runStep('implementation', implDir, env, 'build', buildTimeoutMs)
    if (implStep.result) return implStep.result
    await notifyBuilt(opts, { crateDir: implDir, env })
    return { status: 'pass', message: 'make build succeeded for the definition and the implementation.' }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}
