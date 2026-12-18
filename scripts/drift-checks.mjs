// Drift checks: run on the checkout after tier1.build passes (#1378). They read
// what `make build` just produced and compare it with what the repo declares, so
// they need no network, no secrets and no extra tools beyond git.
//
//   tier1.min-runtime-version  the minRuntimeVersion `make build` wrote into the
//                              built policy matches the version the Makefile declares.
//   tier1.config-drift         the committed config.rs matches what `make build`
//                              generated from gcl.yaml.
//
// Result semantics (see docs/contract.md):
//   pass     the check ran and found no mismatch.
//   warn     the check ran and found something worth a look, but no mismatch.
//   fail     the policy's own files disagree with the build.
//   error    the check could not run (no built metadata, git failed, unexpected exception).
//   skipped  nothing to compare.
//
// The checks never write to the checkout. config.rs is compared where the build
// left it, with `git diff`, so a check can never mask drift by regenerating it.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { clipMessage, logExcerpt } from './build-check.mjs'
import { parseConfigGenOutput } from './build-prep.mjs'

export const RUNTIME_CHECK_ID = 'tier1.min-runtime-version'
export const DRIFT_CHECK_ID = 'tier1.config-drift'
export const DRIFT_CHECK_IDS = [RUNTIME_CHECK_ID, DRIFT_CHECK_ID]

export const GIT_TIMEOUT_MS = 60 * 1000
export const MAX_LOCATIONS = 50
/** Changed lines of the diff that go into the message. */
export const MAX_DIFF_LINES_IN_MESSAGE = 4
export const DEFAULT_CONFIG_PATH = 'src/generated/config.rs'

const skipped = (message) => ({ status: 'skipped', message })
const errored = (message) => ({ status: 'error', message: clipMessage(message) })

// ---------------------------------------------------------------------------
// Makefile: the version it declares
// ---------------------------------------------------------------------------

/** Makefile text with comments removed and backslash continuations joined. */
export function cleanMakefile(text) {
  return text
    .replace(/\\\r?\n[ \t]*/g, ' ')
    .split('\n')
    .map((line) => line.replace(/(^|[ \t])#.*$/, '$1'))
    .join('\n')
}

/** Simple variable assignments (`:=`, `::=`, `=`, `?=`). The last one wins; `?=` only sets an unset name. */
export function makeVariables(cleaned) {
  const vars = {}
  for (const line of cleaned.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(\?=|::=|:=|=)\s*(.*?)\s*$/)
    if (!m) continue
    const [, name, op, value] = m
    if (op === '?=' && name in vars) continue
    vars[name] = value
  }
  return vars
}

/** Expand $(NAME) and ${NAME} from vars. Returns null if anything stays unresolved (a $(shell ...) call, an unknown name). */
export function expandMakeValue(value, vars) {
  let out = value.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
  for (let i = 0; i < 5 && /\$[({]/.test(out); i += 1) {
    out = out.replace(/\$[({]([A-Za-z_][A-Za-z0-9_]*)[)}]/g, (whole, name) => (name in vars ? vars[name] : whole))
  }
  return /\$/.test(out) ? null : out.trim()
}

/**
 * The minRuntimeVersion the Makefile declares.
 *
 *   { source: 'flag', value }      a build-policy line passes --min-runtime-version
 *   { source: 'flag', value: null } it passes one that cannot be read (a $(shell ...) call)
 *   { source: 'variable', value }  no flag, but MIN_FLEX_VERSION is set (the build then uses the tool default)
 *   { source: 'none', value: null } neither
 */
export function declaredMinRuntime(makefile) {
  const cleaned = cleanMakefile(makefile)
  const vars = makeVariables(cleaned)
  for (const line of cleaned.split('\n')) {
    if (!/\bbuild-policy\b/.test(line)) continue
    const m = line.match(/--min-runtime-version(?:=|\s+)("[^"]*"|'[^']*'|\S+)/)
    if (m) return { source: 'flag', value: expandMakeValue(m[1], vars) }
  }
  if ('MIN_FLEX_VERSION' in vars) {
    return { source: 'variable', value: expandMakeValue(vars.MIN_FLEX_VERSION, vars) }
  }
  return { source: 'none', value: null }
}

// ---------------------------------------------------------------------------
// Built artifact: the version the build wrote
// ---------------------------------------------------------------------------

/** minRuntimeVersion from a built metadata.yaml, or null. */
export function builtMinRuntime(metadata) {
  const m = metadata.match(/^minRuntimeVersion:[ \t]*["']?([^\s"'#]+)/m)
  return m ? m[1] : null
}

/** The [package] name of a Cargo.toml, or null. */
export function packageName(cargoToml) {
  const m = cargoToml.match(/^\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m)
  return m ? m[1] : null
}

const dirs = (path) => {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return []
  }
}

/**
 * Where `cargo anypoint build-policy` left the built policy:
 * <target>/<triple>/release/<crate>/implementation/metadata.yaml. The target
 * directory is the one the build used (CARGO_TARGET_DIR), or one of the places a
 * Makefile points TARGET_DIR (next to the crate, or one or two levels up).
 *
 * Returns { path } for the crate's own build, { error } when it cannot be told.
 */
export function findBuiltMetadata({ crateDir, env = {}, crateName = null }) {
  const roots = [
    env.CARGO_TARGET_DIR,
    join(crateDir, 'target'),
    join(crateDir, '..', 'target'),
    join(crateDir, '..', '..', 'target'),
  ].filter(Boolean)
  const found = []
  for (const root of roots) {
    for (const triple of dirs(root)) {
      const release = join(root, triple, 'release')
      for (const name of dirs(release)) {
        const path = join(release, name, 'implementation', 'metadata.yaml')
        if (existsSync(path) && !found.some((f) => f.path === path)) found.push({ name, path })
      }
    }
  }
  if (found.length === 0) return { error: 'No built metadata.yaml was found under the build target directory.' }
  const own = crateName ? found.filter((f) => f.name === crateName.replace(/-/g, '_')) : []
  if (own.length === 1) return { path: own[0].path }
  if (found.length === 1) return { path: found[0].path }
  return { error: `Found ${found.length} built policies and could not tell which one belongs to this crate.` }
}

/** Pure comparison of what the Makefile declares with what the build wrote. */
export function runtimeOutcome({ declared, built }) {
  if (built === null) {
    return errored('The built metadata.yaml has no minRuntimeVersion.')
  }
  if (declared.source === 'flag' && declared.value === null) {
    return skipped(
      `The Makefile passes --min-runtime-version a value this check cannot read. The build wrote ${built}.`,
    )
  }
  if (declared.source === 'none') {
    return {
      status: 'warn',
      message: clipMessage(
        `The Makefile declares no MIN_FLEX_VERSION and passes no --min-runtime-version, so the build wrote the tool default ${built}. Declare the version the policy needs.`,
      ),
    }
  }
  if (declared.value === null) {
    return skipped(`The Makefile's MIN_FLEX_VERSION cannot be read as a plain value. The build wrote ${built}.`)
  }
  if (declared.value === built) {
    return { status: 'pass', message: `minRuntimeVersion ${built} matches the Makefile.` }
  }
  const hint =
    declared.source === 'variable'
      ? ' build-policy is not passed --min-runtime-version, so MIN_FLEX_VERSION has no effect.'
      : ''
  return {
    status: 'fail',
    message: clipMessage(
      `The built policy has minRuntimeVersion ${built}, but the Makefile declares ${declared.value}.${hint}`,
    ),
  }
}

// ---------------------------------------------------------------------------
// config.rs: committed file vs what the build generated
// ---------------------------------------------------------------------------

/** Hunk start lines of a unified diff, one `{ path, line }` per hunk. */
export function diffLocations(diff, path) {
  const out = []
  for (const line of diff.split('\n')) {
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/)
    if (m) out.push({ path: path.slice(0, 300), line: Number(m[1]) })
  }
  return out.slice(0, MAX_LOCATIONS)
}

/** The first changed lines of a unified diff, without the file headers. */
export function firstChangedLines(diff, max = MAX_DIFF_LINES_IN_MESSAGE) {
  return diff
    .split('\n')
    .filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l))
    .slice(0, max)
    .map((l) => (l.length > 80 ? `${l.slice(0, 77)}...` : l))
}

/** Pure mapping of `git diff` output for config.rs to a result. */
export function driftOutcome({ path, diff }) {
  if (diff.trim() === '') {
    return { status: 'pass', message: `${path} matches what make build generates.` }
  }
  const locations = diffLocations(diff, path)
  const shown = firstChangedLines(diff).join(' | ')
  return {
    status: 'fail',
    message: clipMessage(
      `${path} differs from what make build generates from gcl.yaml (${locations.length} changed hunk${locations.length === 1 ? '' : 's'}). ` +
        `Do not edit generated files: run the config-gen step and commit the result. Diff starts: ${shown}`,
    ),
    details: { log_excerpt: logExcerpt(diff), locations },
  }
}

/** A checkout-relative path with no `..` segment and no leading slash. */
export const isSafeRelativePath = (p) =>
  typeof p === 'string' && p !== '' && !isAbsolute(p) && !p.split('/').includes('..')

function defaultGit(args, { cwd, env }) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' },
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  })
  return {
    code: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    timedOut: r.error?.code === 'ETIMEDOUT',
    spawnError: r.error && r.error.code !== 'ETIMEDOUT' ? r.error.message : null,
  }
}

async function configDriftCheck({ crateDir, makefile, git, env }) {
  const path = (makefile && parseConfigGenOutput(makefile)) || DEFAULT_CONFIG_PATH
  if (!isSafeRelativePath(path)) {
    return errored(`The Makefile writes config.rs to ${path.slice(0, 100)}, which is outside the checkout.`)
  }
  const listed = git(['ls-files', '--', path], { cwd: crateDir, env })
  if (listed.timedOut) return errored('git ls-files timed out.')
  if (listed.spawnError) return errored(`Could not run git: ${listed.spawnError}`)
  if (listed.code !== 0) return errored('git could not read the checkout.')
  if (listed.stdout.trim() === '') {
    return skipped(`${path} is not committed, so there is nothing to compare with what the build generated.`)
  }
  const diffed = git(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', '--', path], {
    cwd: crateDir,
    env,
  })
  if (diffed.timedOut) return errored('git diff timed out.')
  if (diffed.spawnError) return errored(`Could not run git: ${diffed.spawnError}`)
  if (diffed.code !== 0) return errored('git could not diff the checkout.')
  return driftOutcome({ path, diff: diffed.stdout })
}

function runtimeCheck({ crateDir, makefile, env, deps }) {
  const readText = deps.readText ?? ((p) => readFileSync(p, 'utf8'))
  const find = deps.findBuiltMetadata ?? findBuiltMetadata
  let name = null
  try {
    name = packageName(readText(join(crateDir, 'Cargo.toml')))
  } catch {
    // No readable Cargo.toml: fall back to the only built policy, if there is one.
  }
  const located = find({ crateDir, env, crateName: name })
  if (located.error) return errored(located.error)
  const built = builtMinRuntime(readText(located.path))
  return runtimeOutcome({ declared: declaredMinRuntime(makefile), built })
}

/**
 * Run both drift checks on the built crate. Each maps its own failure to `error`;
 * a check never throws into the other. Run these before any step that can touch
 * the tree (tests, build scripts), so a diff can only come from the build.
 *
 * input: { crateDir, env }
 * deps:  { git?, readText?, findBuiltMetadata? } for tests.
 */
export async function runDriftChecks({ crateDir, env, deps = {} }) {
  const git = deps.git ?? defaultGit
  const readText = deps.readText ?? ((p) => readFileSync(p, 'utf8'))
  const guarded = async (id, fn) => {
    try {
      return await fn()
    } catch (err) {
      return errored(`${id} could not run: ${err?.message ?? err}`)
    }
  }

  let makefile = null
  try {
    makefile = readText(join(crateDir, 'Makefile'))
  } catch {
    makefile = null
  }

  const runtime = await guarded(RUNTIME_CHECK_ID, () =>
    makefile === null
      ? errored('The Makefile could not be read.')
      : runtimeCheck({ crateDir, makefile, env, deps }),
  )
  const drift = await guarded(DRIFT_CHECK_ID, () => configDriftCheck({ crateDir, makefile, git, env }))
  return { [RUNTIME_CHECK_ID]: runtime, [DRIFT_CHECK_ID]: drift }
}
