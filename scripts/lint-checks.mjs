// Lint checks on the built checkout (#1376): rustfmt, clippy and cargo-deny.
// crate-checks.mjs runs them after tier1.build passes, in the same job, with the
// same allowlisted environment and no secrets. Each check maps its tool's own
// output to a contract status:
//
//   pass   the tool ran and found nothing to report for this check.
//   fail   the policy's code breaks the rule: a formatting diff, a clippy warning,
//          a denied licence or a vulnerable or unsound dependency.
//   warn   an advisory finding that does not block: an unmaintained or yanked crate.
//   error  the tool could not produce a result (timeout, missing tool, no output).
//          Never fail.
//
// Each check writes its own log next to the build log.

import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { capture, clipMessage, logExcerpt, runLogged } from './build-check.mjs'

export const FMT_TIMEOUT_MS = 5 * 60 * 1000
export const CLIPPY_TIMEOUT_MS = 10 * 60 * 1000
export const DENY_TIMEOUT_MS = 5 * 60 * 1000
/** The target the build uses. clippy checks for the same target the policy ships for. */
export const CLIPPY_TARGET = 'wasm32-wasip1'
export const DENY_CONFIG = join(dirname(fileURLToPath(import.meta.url)), '..', 'checks', 'deny.toml')

export const MAX_LISTED = 20
export const MAX_LOCATIONS = 50

export const LINT_CHECK_IDS = ['tier1.fmt', 'tier1.clippy', 'tier1.deny-licenses', 'tier1.deny-advisories']

/** Generated code is written by `cargo anypoint config-gen` and is not formatted by the author. */
const GENERATED_RE = /(^|\/)src\/generated\//
/** The PDK family ships under MuleSoft's own licence file, so the licence allow-list does not apply to it. */
const PDK_CRATE_RE = /^pdk(-|$)/

/**
 * cargo-deny diagnostics about the `[advisories] ignore` list itself, not about a dependency:
 * an entry that matched no crate in this tree, or an id the advisory database does not know.
 */
const IGNORE_LIST_CODES = new Set(['advisory-not-detected', 'unknown-advisory'])

const pass = (message) => ({ status: 'pass', message })
const errored = (message) => ({ status: 'error', message: clipMessage(message) })
const plural = (n, word) => (n === 1 ? `1 ${word}` : `${n} ${word.endsWith('y') ? `${word.slice(0, -1)}ies` : `${word}s`}`)

function toolFailure(toolName, timedOut, spawnError, minutes) {
  if (timedOut) return errored(`${toolName} did not finish within ${minutes} minutes.`)
  if (spawnError) return errored(`Could not run ${toolName}: ${spawnError}`)
  return null
}

function cratePath(path, crateDir) {
  const rel = isAbsolute(path) ? relative(crateDir, path) : path
  return rel.split(sep).join('/')
}

// ---------------------------------------------------------------- rustfmt

/** The `Diff in <file>:<line>:` headers rustfmt prints, one per hunk. */
export function parseFmtDiffs(output, crateDir) {
  return [...output.matchAll(/^Diff in (.+?):(\d+):/gm)].map((m) => ({
    path: cratePath(m[1], crateDir),
    line: Number(m[2]),
  }))
}

/**
 * cargo fmt --check.
 * pass   every file matches rustfmt (generated code aside)
 * fail   rustfmt would change a file the author wrote
 * error  rustfmt did not report diffs and did not exit cleanly (for example a parse error)
 */
export function fmtOutcome({ code, timedOut, spawnError }, output, crateDir) {
  const failed = toolFailure('cargo fmt', timedOut, spawnError, 5)
  if (failed) return failed
  if (code === 0) return pass('The policy crate is formatted with rustfmt.')

  const diffs = parseFmtDiffs(output, crateDir)
  if (diffs.length === 0) return errored(`cargo fmt did not complete (exit ${code}).`)

  const authored = diffs.filter((d) => !GENERATED_RE.test(d.path))
  if (authored.length === 0) {
    return pass('Only generated code (src/generated/) differs from rustfmt. Generated code is not checked.')
  }
  const files = [...new Set(authored.map((d) => d.path))]
  const more = files.length > MAX_LISTED ? ` and ${files.length - MAX_LISTED} more` : ''
  return {
    status: 'fail',
    message: clipMessage(
      `rustfmt would change ${plural(files.length, 'file')}: ${files.slice(0, MAX_LISTED).join(', ')}${more}. Run cargo fmt.`,
    ),
    details: {
      log_excerpt: logExcerpt(output),
      locations: authored.slice(0, MAX_LOCATIONS).map((d) => ({ path: d.path.slice(0, 300), line: d.line })),
    },
  }
}

// ---------------------------------------------------------------- clippy

/** Warnings from `cargo clippy --message-format=short`: `<file>:<line>:<col>: warning: <text>`. */
export function parseClippyWarnings(output) {
  return [...output.matchAll(/^(.+?):(\d+):\d+: warning: (.+)$/gm)].map((m) => ({
    path: m[1],
    line: Number(m[2]),
    message: m[3].trim(),
  }))
}

/**
 * cargo clippy for the build target.
 * pass   no warnings in the author's code (src/generated/ aside)
 * fail   any warning (clippy or rustc) in the author's code, or the crate does not compile under clippy
 * error  clippy could not run to a result
 */
export function clippyOutcome({ code, timedOut, spawnError }, output) {
  const failed = toolFailure('cargo clippy', timedOut, spawnError, 10)
  if (failed) return failed

  const warnings = parseClippyWarnings(output).filter((w) => !GENERATED_RE.test(w.path))
  if (code === 0 && warnings.length === 0) return pass('clippy reports no warnings for the policy crate.')
  if (code !== 0 && warnings.length === 0) {
    if (/^error(\[\w+\])?: |could not compile/m.test(output)) {
      return { status: 'fail', message: clipMessage(`The policy does not compile under clippy (exit ${code}).`), details: { log_excerpt: logExcerpt(output) } }
    }
    return errored(`cargo clippy did not complete (exit ${code}).`)
  }

  const shown = warnings.slice(0, 3).map((w) => `${w.path}:${w.line} ${w.message}`).join('; ')
  const more = warnings.length > 3 ? `; and ${warnings.length - 3} more` : ''
  return {
    status: 'fail',
    message: clipMessage(`clippy reports ${plural(warnings.length, 'warning')}: ${shown}${more}.`),
    details: {
      log_excerpt: logExcerpt(output),
      locations: warnings.slice(0, MAX_LOCATIONS).map((w) => ({ path: w.path.slice(0, 300), line: w.line })),
    },
  }
}

// ---------------------------------------------------------------- cargo-deny

/**
 * The JSON lines cargo-deny writes with `--format json`. `summary` appears only when
 * the check ran to completion, so its absence means the run did not produce a result.
 */
export function parseDenyOutput(output) {
  const diagnostics = []
  let ran = false
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (obj.type === 'summary') ran = true
    if (obj.type === 'diagnostic' && obj.fields) diagnostics.push(obj.fields)
  }
  return { ran, diagnostics }
}

const crateNames = (d) => (d.graphs ?? []).filter((g) => g.Krate).map((g) => g.Krate.name)

/** A diagnostic about the policy's own crates or the PDK family, which the licence check skips. */
export function isSkippedCrate(d, ownNames) {
  const names = crateNames(d)
  if (names.length === 0) return false
  return names.every((n) => ownNames.has(n) || PDK_CRATE_RE.test(n))
}

const denyDetails = (output) => ({ log_excerpt: logExcerpt(output) })

/**
 * cargo deny check licenses.
 * pass   every dependency licence is on the allow-list in checks/deny.toml
 * fail   a dependency licence is not allowed, or a dependency has no licence
 * error  cargo-deny did not produce a result (no Cargo.lock, invalid config, timeout)
 * Licence warnings are not reported: cargo-deny raises one for every unused allow-list entry.
 */
export function licenseOutcome({ code, timedOut, spawnError }, output, ownNames) {
  const failed = toolFailure('cargo deny check licenses', timedOut, spawnError, 5)
  if (failed) return failed

  const { ran, diagnostics } = parseDenyOutput(output)
  if (!ran) return errored(`cargo deny check licenses did not complete (exit ${code}).`)

  const errors = diagnostics.filter((d) => d.severity === 'error' && !isSkippedCrate(d, ownNames))
  if (errors.length === 0) return pass('Every dependency licence is on the allow-list.')

  const names = [...new Set(errors.map((d) => crateNames(d).join(', ') || 'unknown crate'))]
  const shown = names.slice(0, MAX_LISTED).join(', ')
  const more = names.length > MAX_LISTED ? ` and ${names.length - MAX_LISTED} more` : ''
  return {
    status: 'fail',
    message: clipMessage(
      `${plural(names.length, 'dependency')} with a licence that is not allowed or missing: ${shown}${more}. Allowed licences are in checks/deny.toml.`,
    ),
    details: denyDetails(output),
  }
}

/**
 * cargo deny check advisories.
 * pass   no advisory
 * warn   only unmaintained or yanked crates (and other cargo-deny warnings)
 * fail   a RustSec vulnerability or unsound advisory
 * error  cargo-deny did not produce a result (advisory database unreachable, timeout)
 */
export function advisoryOutcome({ code, timedOut, spawnError }, output) {
  const failed = toolFailure('cargo deny check advisories', timedOut, spawnError, 5)
  if (failed) return failed

  const { ran, diagnostics: reported } = parseDenyOutput(output)
  if (!ran) return errored(`cargo deny check advisories did not complete (exit ${code}).`)

  // checks/deny.toml lists reviewed ignores. For a policy whose tree does not contain a listed
  // advisory, cargo-deny warns that the entry matched nothing. That is a note about our config,
  // not about the policy, so it must not turn a clean policy into a warn.
  const diagnostics = reported.filter((d) => !IGNORE_LIST_CODES.has(d.code))

  const describe = (d) => {
    const crate = crateNames(d).join(', ') || 'unknown crate'
    const id = d.advisory?.id
    return id ? `${crate} (${id})` : crate
  }
  const vulnerable = diagnostics.filter((d) => d.severity === 'error' && d.code !== 'unmaintained')
  if (vulnerable.length > 0) {
    const shown = vulnerable.slice(0, MAX_LISTED).map(describe).join(', ')
    const more = vulnerable.length > MAX_LISTED ? ` and ${vulnerable.length - MAX_LISTED} more` : ''
    return {
      status: 'fail',
      message: clipMessage(`${plural(vulnerable.length, 'vulnerable or unsound dependency')}: ${shown}${more}.`),
      details: denyDetails(output),
    }
  }

  const cautions = diagnostics.filter((d) => d.code === 'unmaintained' || d.severity === 'warning')
  if (cautions.length > 0) {
    const shown = cautions.slice(0, MAX_LISTED).map(describe).join(', ')
    const more = cautions.length > MAX_LISTED ? ` and ${cautions.length - MAX_LISTED} more` : ''
    return {
      status: 'warn',
      message: clipMessage(`${plural(cautions.length, 'unmaintained or yanked dependency')}: ${shown}${more}.`),
      details: denyDetails(output),
    }
  }
  return pass('No RustSec advisory applies to the dependency tree.')
}

// ---------------------------------------------------------------- runner

/** Crate names the crate defines, from `cargo metadata --no-deps`. Empty when it cannot be read. */
export async function ownCrateNames(crateDir, env, capturer = capture) {
  const out = await capturer('cargo', ['metadata', '--no-deps', '--format-version', '1'], { cwd: crateDir, env })
  if (!out) return new Set()
  try {
    return new Set(JSON.parse(out).packages.map((p) => p.name))
  } catch {
    return new Set()
  }
}

/**
 * Run the four lint checks on the built crate. Each check maps its own failure to
 * `error`; a check never throws into the others.
 *
 * deps: { run?, capture?, readLog? } for tests. run defaults to runLogged.
 */
export async function runLintChecks({ crateDir, env, logDir, deps = {} }) {
  const run = deps.run ?? runLogged
  const readLog = deps.readLog ?? ((p) => readFileSync(p, 'utf8'))
  const logPath = (name) => join(logDir, name)
  const guarded = async (id, fn) => {
    try {
      return await fn()
    } catch (err) {
      return errored(`${id} could not run: ${err?.message ?? err}`)
    }
  }

  const fmt = await guarded('tier1.fmt', async () => {
    const path = logPath('tier1-fmt.log')
    const r = await run('cargo', ['fmt', '--check', '--', '--color=never'], {
      cwd: crateDir,
      env,
      logPath: path,
      timeoutMs: FMT_TIMEOUT_MS,
    })
    return fmtOutcome(r, readLog(path), crateDir)
  })

  const clippy = await guarded('tier1.clippy', async () => {
    const path = logPath('tier1-clippy.log')
    const r = await run(
      'cargo',
      ['clippy', '--color', 'never', '--target', CLIPPY_TARGET, '--message-format=short'],
      { cwd: crateDir, env, logPath: path, timeoutMs: CLIPPY_TIMEOUT_MS },
    )
    return clippyOutcome(r, readLog(path))
  })

  const ownNames = await ownCrateNames(crateDir, env, deps.capture).catch(() => new Set())
  const denyArgs = (kind) => ['deny', '--format', 'json', '--config', DENY_CONFIG, 'check', kind]

  const licenses = await guarded('tier1.deny-licenses', async () => {
    const path = logPath('tier1-deny-licenses.log')
    const r = await run('cargo', denyArgs('licenses'), { cwd: crateDir, env, logPath: path, timeoutMs: DENY_TIMEOUT_MS })
    return licenseOutcome(r, readLog(path), ownNames)
  })

  const advisories = await guarded('tier1.deny-advisories', async () => {
    const path = logPath('tier1-deny-advisories.log')
    const r = await run('cargo', denyArgs('advisories'), { cwd: crateDir, env, logPath: path, timeoutMs: DENY_TIMEOUT_MS })
    return advisoryOutcome(r, readLog(path))
  })

  return {
    'tier1.fmt': fmt,
    'tier1.clippy': clippy,
    'tier1.deny-licenses': licenses,
    'tier1.deny-advisories': advisories,
  }
}
