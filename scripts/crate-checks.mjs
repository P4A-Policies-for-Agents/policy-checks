// Crate checks: run on the checkout after tier1.build passes (#1377, and the
// fmt, clippy and cargo-deny checks of #1376). They share the build's checkout,
// toolchain and allowlisted environment, so they see the generated code that
// `make build-asset-files` wrote, and they run in the same job with no secrets.
//
// Result semantics (see docs/contract.md):
//   pass     the check ran and the policy passed.
//   fail     the policy's own code or tests failed. The message names what failed.
//   error    the check could not run (timeout, tool missing, unexpected exception).
//   skipped  nothing to check: no unit tests, or tier1.build did not pass.
//
// Logs go to the build-log directory next to the build log, one file per check.

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { clipMessage, logExcerpt, runLogged } from './build-check.mjs'
import { DRIFT_CHECK_IDS, runDriftChecks } from './drift-checks.mjs'
import { LINT_CHECK_IDS, runLintChecks } from './lint-checks.mjs'

export const TEST_TIMEOUT_MS = 10 * 60 * 1000
export const MAX_NAMED_FAILURES = 20
export const MAX_LOCATIONS = 50

/** Every check this module reports. The runner fills these in when tier1.build passes. */
export const CRATE_CHECK_IDS = [...DRIFT_CHECK_IDS, ...LINT_CHECK_IDS, 'tier1.unit-tests', 'tier1.local-mode']

export const NO_UNIT_TESTS_MESSAGE =
  'warning: no unit tests were found in src/ or tests/. Add unit tests with pdk-unit. ' +
  'PDK integration tests (Docker) are not run by this check (#1379).'

const HAS_TEST_RE = /#\[(?:[A-Za-z_]\w*::)*test\b/
export const PDK_TEST_RE = /\bpdk[_-]test\b/
export const COMPILE_ERROR_RE = /^error(\[\w+\])?: |could not compile/m
const UNIT_BUILDER_RE = /\bUnitTestBuilder\b/
/** The construction site, used to point the locations at the builder call rather than an import. */
const UNIT_BUILDER_CALL_RE = /\bUnitTestBuilder\s*::/
const LOCAL_MODE_RE = /\.local_mode\s*\(\s*\)/

/** Source text without // comments, so commented-out code and doc comments do not count. */
const code = (text) => text.replace(/\/\/.*$/gm, '')

const skipped = (message) => ({ status: 'skipped', message })
const errored = (message) => ({ status: 'error', message: clipMessage(message) })

/**
 * Every .rs file under src/ and tests/, with its path relative to the crate.
 * Symlinks are not followed: a submitter cannot point the check at a file
 * outside the checkout.
 */
export function readRustSources(crateDir) {
  const files = []
  const walk = (abs, rel) => {
    if (!existsSync(abs)) return
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childAbs = join(abs, entry.name)
      const childRel = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(childAbs, childRel)
      else if (entry.isFile() && entry.name.endsWith('.rs')) {
        files.push({ path: childRel, text: readFileSync(childAbs, 'utf8') })
      }
    }
  }
  walk(join(crateDir, 'src'), 'src')
  walk(join(crateDir, 'tests'), 'tests')
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Which cargo targets `cargo test` should run. Top-level tests/*.rs files that
 * use pdk-test need Docker and a running gateway, so they are out of scope
 * (#1379) and are excluded by name. With no such file, plain `cargo test` runs
 * everything, as the PDK docs describe.
 */
export function planUnitTests(crateDir, sources) {
  const topLevel = (f) => /^tests\/[^/]+\.rs$/.test(f.path)
  const integration = sources.filter((f) => topLevel(f) && PDK_TEST_RE.test(code(f.text)))
  const unit = sources.filter((f) => !integration.includes(f))
  if (integration.length === 0) return { unit, runnable: true, args: [] }

  const args = []
  if (existsSync(join(crateDir, 'src', 'lib.rs'))) args.push('--lib')
  if (existsSync(join(crateDir, 'src', 'main.rs'))) args.push('--bins')
  for (const f of unit) {
    if (topLevel(f)) args.push('--test', basename(f.path, '.rs'))
  }
  return { unit, runnable: args.length > 0, args }
}

/**
 * Counts and failing test names from `cargo test` output. Names come from the `test X ... FAILED`
 * lines and from the `failures:` list cargo prints at the end of each test binary. With
 * `--nocapture` a test's output lands between "test X ..." and "FAILED", so the first form misses
 * it, and the list is the one that always names it.
 */
export function parseCargoTest(output) {
  const ran = [...output.matchAll(/^running (\d+) tests?$/gm)].reduce((n, m) => n + Number(m[1]), 0)
  const fromLines = [...output.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((m) => m[1])
  const fromLists = [...output.matchAll(/^failures:\r?\n((?: {4}\S+\r?\n)+)/gm)].flatMap((m) => m[1].trim().split(/\s+/))
  const failed = [...new Set([...fromLines, ...fromLists])]
  return { ran, failed }
}

const runCargoTest = ({ crateDir, env, logPath, args, timeoutMs }) =>
  runLogged('cargo', args, { cwd: crateDir, env, logPath, timeoutMs })

/**
 * Unit tests: `cargo test` after a passing build.
 *
 * pass     at least one test ran and all passed
 * fail     a test failed (names and the last 200 lines of output), or the tests did not compile
 * skipped  no unit tests (a warning in the message), or only Docker tests exist
 * error    cargo test timed out, could not start, or did not complete for another reason
 */
export async function runUnitTestCheck({ crateDir, env, logPath, run = runCargoTest }) {
  mkdirSync(dirname(logPath), { recursive: true })
  const sources = readRustSources(crateDir)
  const plan = planUnitTests(crateDir, sources)
  if (!plan.unit.some((f) => HAS_TEST_RE.test(code(f.text))) || !plan.runnable) {
    return skipped(NO_UNIT_TESTS_MESSAGE)
  }

  const r = await run({ crateDir, env, logPath, args: ['test', ...plan.args], timeoutMs: TEST_TIMEOUT_MS })
  if (r.timedOut) return errored('cargo test did not finish within 10 minutes.')
  if (r.spawnError) return errored(`Could not run cargo test: ${r.spawnError}`)

  const output = readFileSync(logPath, 'utf8')
  const { ran, failed } = parseCargoTest(output)
  if (r.code === 0) {
    if (ran === 0) return skipped(NO_UNIT_TESTS_MESSAGE)
    return { status: 'pass', message: `${ran} unit test${ran === 1 ? '' : 's'} passed.` }
  }

  const details = { log_excerpt: logExcerpt(output) }
  if (failed.length > 0) {
    const named = failed.slice(0, MAX_NAMED_FAILURES).join(', ')
    const more = failed.length > MAX_NAMED_FAILURES ? ` and ${failed.length - MAX_NAMED_FAILURES} more` : ''
    return {
      status: 'fail',
      message: clipMessage(`${failed.length} unit test${failed.length === 1 ? '' : 's'} failed: ${named}${more}.`),
      details,
    }
  }
  if (COMPILE_ERROR_RE.test(output)) {
    return { status: 'fail', message: clipMessage(`The unit tests did not compile (cargo test exit ${r.code}).`), details }
  }
  return errored(`cargo test did not complete (exit ${r.code}).`)
}

/**
 * The local-mode rule (#1377). The PDK local-mode guidance (pdk-unit-tests:
 * `.local_mode()`, experimental_local_mode) says a policy must work without a
 * control-plane connection. Without `.local_mode()`, a UnitTestBuilder fakes
 * Anypoint data, so the tests can pass where a disconnected gateway would fail.
 * Rule: when any test builds a UnitTestBuilder, at least one test in the crate
 * calls `.local_mode()`. Pinned to the PDK guidance by check_version.
 *
 * pass     a UnitTestBuilder is used and some test calls .local_mode()
 * fail     a UnitTestBuilder is used and no test calls .local_mode()
 * skipped  no UnitTestBuilder anywhere, so the rule does not apply
 */
export function localModeOutcome(sources) {
  const users = sources.filter((f) => UNIT_BUILDER_RE.test(code(f.text)))
  if (users.length === 0) {
    return skipped('No pdk-unit UnitTestBuilder was found, so the local-mode rule does not apply.')
  }
  if (sources.some((f) => LOCAL_MODE_RE.test(code(f.text)))) {
    return { status: 'pass', message: 'A unit test runs the policy in local mode with .local_mode().' }
  }
  const locations = users.slice(0, MAX_LOCATIONS).map((f) => ({
    path: f.path.slice(0, 300),
    line: code(f.text).split('\n').findIndex((l) => UNIT_BUILDER_CALL_RE.test(l)) + 1,
  }))
  return {
    status: 'fail',
    message: clipMessage(
      'The unit tests use UnitTestBuilder but none calls .local_mode(). Add a test that runs the policy ' +
        'in local mode, because a gateway without a control-plane connection runs it that way.',
    ),
    details: { locations },
  }
}

async function guard(checkId, fn) {
  try {
    return await fn()
  } catch (err) {
    return errored(`${checkId} could not run: ${err?.message ?? err}`)
  }
}

/**
 * Run every crate check on the built checkout. Never throws: each check maps
 * its own failure to `error`.
 *
 * input: { crateDir, env, logPath }  logPath is the build log; per-check logs go next to it.
 * deps:  { runCargoTest?, lint?, drift? } for tests. lint is passed to runLintChecks,
 *        drift to runDriftChecks.
 *
 * The drift checks (#1378) run first: they compare the tree as `make build` left it,
 * and cargo fmt, clippy and the tests must not get the chance to change it.
 */
export async function runCrateChecks({ crateDir, env, logPath, deps = {} }) {
  const logDir = dirname(logPath)
  mkdirSync(logDir, { recursive: true })
  const drift = await runDriftChecks({ crateDir, env, deps: deps.drift }).catch((err) =>
    Object.fromEntries(DRIFT_CHECK_IDS.map((id) => [id, errored(`${id} could not run: ${err?.message ?? err}`)])),
  )
  const lint = await runLintChecks({ crateDir, env, logDir, deps: deps.lint }).catch((err) =>
    Object.fromEntries(LINT_CHECK_IDS.map((id) => [id, errored(`${id} could not run: ${err?.message ?? err}`)])),
  )
  const unitTests = await guard('tier1.unit-tests', () =>
    runUnitTestCheck({
      crateDir,
      env,
      logPath: join(logDir, 'tier1-unit-tests.log'),
      run: deps.runCargoTest,
    }),
  )
  const localMode = await guard('tier1.local-mode', async () => localModeOutcome(readRustSources(crateDir)))
  return { ...drift, ...lint, 'tier1.unit-tests': unitTests, 'tier1.local-mode': localMode }
}
