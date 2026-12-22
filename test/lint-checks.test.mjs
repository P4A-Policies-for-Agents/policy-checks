import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runLogged } from '../scripts/build-check.mjs'
import {
  DENY_CONFIG,
  LINT_CHECK_IDS,
  advisoryOutcome,
  clippyOutcome,
  fmtOutcome,
  isSkippedCrate,
  licenseOutcome,
  ownCrateNames,
  parseClippyWarnings,
  parseDenyOutput,
  parseFmtDiffs,
  runLintChecks,
} from '../scripts/lint-checks.mjs'
import { loadCatalogue } from '../scripts/contract.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = (name) => join(here, 'fixtures', 'crates', name)
const jsonl = (...objs) => objs.map((o) => JSON.stringify(o)).join('\n') + '\n'

// cargo-deny output, in the shape `cargo deny --format json` writes.
const diag = (code, severity, crate, extra = {}) => ({
  type: 'diagnostic',
  fields: { code, severity, message: `${code} ${crate}`, graphs: [{ Krate: { name: crate, version: '1.0.0' } }], ...extra },
})
const summary = (kind) => ({ type: 'summary', fields: { [kind]: { errors: 0, warnings: 0 } } })

const CRATE_DIR = '/work/policy'

describe('rustfmt', () => {
  const DIFF_OUTPUT = [
    `Diff in ${CRATE_DIR}/src/lib.rs:3:`,
    '-pub fn add( a:u8 )',
    '+pub fn add(a: u8)',
    `Diff in ${CRATE_DIR}/src/lib.rs:9:`,
    `Diff in ${CRATE_DIR}/src/generated/config.rs:2:`,
  ].join('\n')

  test('diff headers become crate-relative locations', () => {
    assert.deepEqual(parseFmtDiffs(DIFF_OUTPUT, CRATE_DIR), [
      { path: 'src/lib.rs', line: 3 },
      { path: 'src/lib.rs', line: 9 },
      { path: 'src/generated/config.rs', line: 2 },
    ])
  })

  test('exit 0 is pass', () => {
    assert.equal(fmtOutcome({ code: 0 }, '', CRATE_DIR).status, 'pass')
  })

  test('a diff in authored code is fail, naming the file once, never listing generated code', () => {
    const out = fmtOutcome({ code: 1 }, DIFF_OUTPUT, CRATE_DIR)
    assert.equal(out.status, 'fail')
    assert.match(out.message, /1 file: src\/lib\.rs\./)
    assert.doesNotMatch(out.message, /generated/)
    assert.deepEqual(out.details.locations, [
      { path: 'src/lib.rs', line: 3 },
      { path: 'src/lib.rs', line: 9 },
    ])
    assert.match(out.details.log_excerpt, /Diff in/)
  })

  test('a diff only in generated code is pass', () => {
    const out = fmtOutcome({ code: 1 }, `Diff in ${CRATE_DIR}/src/generated/config.rs:2:\n`, CRATE_DIR)
    assert.equal(out.status, 'pass')
    assert.match(out.message, /Generated code/)
  })

  test('non-zero without diffs is error, never fail', () => {
    const out = fmtOutcome({ code: 1 }, 'error: expected item, found `}`\n', CRATE_DIR)
    assert.equal(out.status, 'error')
  })

  test('a timeout and a spawn failure are error', () => {
    assert.equal(fmtOutcome({ code: null, timedOut: true }, '', CRATE_DIR).status, 'error')
    assert.equal(fmtOutcome({ code: null, spawnError: 'ENOENT' }, '', CRATE_DIR).status, 'error')
  })
})

describe('clippy', () => {
  const WARNINGS = [
    'src/lib.rs:2:5: warning: unneeded `return` statement [clippy::needless_return]',
    'src/other.rs:7:9: warning: unused variable: `x`',
    'warning: `policy` (lib) generated 2 warnings',
  ].join('\n')

  test('warnings are parsed with file and line, and the summary line is not counted', () => {
    assert.deepEqual(
      parseClippyWarnings(WARNINGS).map((w) => [w.path, w.line]),
      [
        ['src/lib.rs', 2],
        ['src/other.rs', 7],
      ],
    )
  })

  test('clean output is pass', () => {
    assert.equal(clippyOutcome({ code: 0 }, '    Checking policy v0.1.0\n').status, 'pass')
  })

  test('a warning is fail, with the message and locations', () => {
    const out = clippyOutcome({ code: 0 }, WARNINGS)
    assert.equal(out.status, 'fail')
    assert.match(out.message, /2 warnings: src\/lib\.rs:2 unneeded `return` statement/)
    assert.deepEqual(out.details.locations, [
      { path: 'src/lib.rs', line: 2 },
      { path: 'src/other.rs', line: 7 },
    ])
  })

  test('a compile error is fail, an unexplained non-zero exit is error', () => {
    assert.equal(clippyOutcome({ code: 101 }, 'error[E0425]: cannot find value `x`\n').status, 'fail')
    assert.equal(clippyOutcome({ code: 101 }, 'killed\n').status, 'error')
  })

  test('a timeout is error', () => {
    assert.equal(clippyOutcome({ code: null, timedOut: true }, '').status, 'error')
  })

  test('warnings only in generated code are pass, as with fmt', () => {
    const generated = 'src/generated/config.rs:2:14: warning: struct `Config` is never constructed\n'
    const out = clippyOutcome({ code: 0 }, generated)
    assert.equal(out.status, 'pass')
  })
})

describe('cargo-deny output', () => {
  test('summary marks a completed run, and non-JSON lines are ignored', () => {
    const out = parseDenyOutput(`Fetching advisory database\n${jsonl(diag('rejected', 'error', 'gpl-crate'), summary('licenses'))}`)
    assert.equal(out.ran, true)
    assert.equal(out.diagnostics.length, 1)
    assert.equal(parseDenyOutput('Fetching advisory database\n').ran, false)
  })

  test('own crates and the PDK family are skipped, other crates are not', () => {
    const own = new Set(['policy'])
    assert.equal(isSkippedCrate(diag('unlicensed', 'error', 'policy').fields, own), true)
    assert.equal(isSkippedCrate(diag('unlicensed', 'error', 'pdk').fields, own), true)
    assert.equal(isSkippedCrate(diag('unlicensed', 'error', 'pdk-core').fields, own), true)
    assert.equal(isSkippedCrate(diag('unlicensed', 'error', 'pdkish').fields, own), false)
    assert.equal(isSkippedCrate(diag('rejected', 'error', 'gpl-crate').fields, own), false)
    assert.equal(isSkippedCrate({ code: 'license-not-encountered', graphs: [] }, own), false)
  })

  test('the shipped config allows no copyleft licence', () => {
    const config = readFileSync(DENY_CONFIG, 'utf8')
    const allow = config.match(/allow = \[([^\]]*)\]/)
    assert.ok(allow, 'the [licenses] allow-list is present')
    assert.doesNotMatch(allow[1], /GPL|LGPL|AGPL/)
  })
})

describe('tier1.deny-licenses', () => {
  const own = new Set(['policy'])

  test('only the policy crate and PDK crates unlicensed: pass', () => {
    const output = jsonl(diag('unlicensed', 'error', 'policy'), diag('unlicensed', 'error', 'pdk-core'), summary('licenses'))
    assert.equal(licenseOutcome({ code: 4 }, output, own).status, 'pass')
  })

  test('a denied licence in a dependency is fail and names the crate', () => {
    const output = jsonl(diag('rejected', 'error', 'gpl-crate'), diag('unlicensed', 'error', 'policy'), summary('licenses'))
    const out = licenseOutcome({ code: 4 }, output, own)
    assert.equal(out.status, 'fail')
    assert.match(out.message, /1 dependency .*: gpl-crate\./)
    assert.match(out.details.log_excerpt, /rejected/)
  })

  test('several crates are counted in the plural', () => {
    const output = jsonl(diag('rejected', 'error', 'gpl-a'), diag('rejected', 'error', 'gpl-b'), summary('licenses'))
    assert.match(licenseOutcome({ code: 4 }, output, own).message, /^2 dependencies with a licence .*: gpl-a, gpl-b\./)
  })

  test('warnings alone are pass', () => {
    const output = jsonl(diag('license-not-encountered', 'warning', 'x'), summary('licenses'))
    assert.equal(licenseOutcome({ code: 0 }, output, own).status, 'pass')
  })

  test('no summary is error, never fail', () => {
    assert.equal(licenseOutcome({ code: 1 }, 'error: failed to load Cargo.lock\n', own).status, 'error')
    assert.equal(licenseOutcome({ code: null, timedOut: true }, '', own).status, 'error')
  })
})

describe('tier1.deny-advisories', () => {
  const vulnerable = diag('vulnerability', 'error', 'time', { advisory: { id: 'RUSTSEC-2020-0071' } })
  const unmaintained = diag('unmaintained', 'error', 'atty', { advisory: { id: 'RUSTSEC-2024-0375' } })

  test('a vulnerability is fail, with the advisory id', () => {
    const out = advisoryOutcome({ code: 1 }, jsonl(vulnerable, summary('advisories')))
    assert.equal(out.status, 'fail')
    assert.match(out.message, /time \(RUSTSEC-2020-0071\)/)
  })

  test('an unsound advisory is fail', () => {
    const unsound = diag('unsound', 'error', 'atty', { advisory: { id: 'RUSTSEC-2021-0145' } })
    assert.equal(advisoryOutcome({ code: 1 }, jsonl(unsound, summary('advisories'))).status, 'fail')
  })

  test('unmaintained alone is warn, even though cargo-deny reports it as an error', () => {
    const out = advisoryOutcome({ code: 1 }, jsonl(unmaintained, summary('advisories')))
    assert.equal(out.status, 'warn')
    assert.match(out.message, /atty \(RUSTSEC-2024-0375\)/)
  })

  test('a vulnerability next to an unmaintained crate is still fail', () => {
    assert.equal(advisoryOutcome({ code: 1 }, jsonl(unmaintained, vulnerable, summary('advisories'))).status, 'fail')
  })

  // checks/deny.toml lists reviewed ignores (#1539). cargo-deny does not report an ignored advisory,
  // so only the notes about the list itself reach the runner, and they are not findings.
  test('a listed ignore that matched nothing in this tree stays pass', () => {
    const unused = diag('advisory-not-detected', 'warning', 'none', { message: 'advisory was not encountered' })
    const unknown = diag('unknown-advisory', 'warning', 'none', { message: 'advisory not found in any advisory database' })
    assert.equal(advisoryOutcome({ code: 0 }, jsonl(unused, unknown, summary('advisories'))).status, 'pass')
  })

  test('the ignore-list notes do not hide a real finding next to them', () => {
    const unused = diag('advisory-not-detected', 'warning', 'none')
    assert.equal(advisoryOutcome({ code: 1 }, jsonl(unused, vulnerable, summary('advisories'))).status, 'fail')
    assert.equal(advisoryOutcome({ code: 1 }, jsonl(unused, unmaintained, summary('advisories'))).status, 'warn')
  })

  test('no findings is pass; no summary (database unreachable) is error', () => {
    assert.equal(advisoryOutcome({ code: 0 }, jsonl(summary('advisories'))).status, 'pass')
    assert.equal(advisoryOutcome({ code: 1 }, 'error: failed to fetch advisory database\n').status, 'error')
  })
})

describe('runLintChecks', () => {
  // A tool stand-in: writes the canned output for the command to the log it is given.
  function fakeTools(outputs, results = {}) {
    const calls = []
    const run = async (cmd, args, { logPath, cwd }) => {
      const key = args[0] === 'deny' ? `deny-${args[args.length - 1]}` : args[0]
      calls.push({ cmd, args, cwd })
      if (outputs[key] instanceof Error) throw outputs[key]
      mkdirSync(dirname(logPath), { recursive: true })
      writeFileSync(logPath, outputs[key] ?? '')
      return results[key] ?? { code: 0 }
    }
    return { run, calls }
  }
  const scratchLogDir = () => join(mkdtempSync(join(tmpdir(), 'lint-checks-test-')), 'build-log')

  test('runs the four tools with the pinned config and reports every id', async () => {
    const tools = fakeTools({
      'deny-licenses': jsonl(diag('unlicensed', 'error', 'policy'), summary('licenses')),
      'deny-advisories': jsonl(diag('unmaintained', 'error', 'atty', { advisory: { id: 'RUSTSEC-2024-0375' } }), summary('advisories')),
    })
    const out = await runLintChecks({
      crateDir: CRATE_DIR,
      env: {},
      logDir: scratchLogDir(),
      deps: { run: tools.run, capture: async () => JSON.stringify({ packages: [{ name: 'policy' }] }) },
    })
    assert.deepEqual(Object.keys(out), LINT_CHECK_IDS)
    assert.equal(out['tier1.fmt'].status, 'pass')
    assert.equal(out['tier1.clippy'].status, 'pass')
    assert.equal(out['tier1.deny-licenses'].status, 'pass')
    assert.equal(out['tier1.deny-advisories'].status, 'warn')

    const clippy = tools.calls.find((c) => c.args[0] === 'clippy')
    assert.deepEqual(clippy.args.slice(-3), ['--target', 'wasm32-wasip1', '--message-format=short'])
    const deny = tools.calls.filter((c) => c.args[0] === 'deny')
    assert.equal(deny.length, 2)
    assert.ok(deny.every((c) => c.args.includes(DENY_CONFIG)), 'cargo deny uses the shipped config')
    assert.ok(tools.calls.every((c) => c.cwd === CRATE_DIR))
  })

  test('a crash in one tool is error for that check only', async () => {
    const tools = fakeTools({ clippy: new Error('boom') })
    const out = await runLintChecks({
      crateDir: CRATE_DIR,
      env: {},
      logDir: scratchLogDir(),
      deps: {
        run: tools.run,
        capture: async () => undefined,
      },
    })
    assert.equal(out['tier1.clippy'].status, 'error')
    assert.match(out['tier1.clippy'].message, /boom/)
    assert.equal(out['tier1.fmt'].status, 'pass')
  })

  test('own crate names come from cargo metadata and are empty when it fails', async () => {
    const names = await ownCrateNames(CRATE_DIR, {}, async () => JSON.stringify({ packages: [{ name: 'a' }, { name: 'b' }] }))
    assert.deepEqual([...names], ['a', 'b'])
    assert.equal((await ownCrateNames(CRATE_DIR, {}, async () => undefined)).size, 0)
    assert.equal((await ownCrateNames(CRATE_DIR, {}, async () => 'not json')).size, 0)
  })
})

describe('catalogue', () => {
  test('every lint check is a tier-1 warning entry that starts as warn', () => {
    const cat = loadCatalogue()
    for (const id of LINT_CHECK_IDS) {
      const entry = cat.checks.find((c) => c.check_id === id)
      assert.ok(entry, id)
      assert.equal(entry.tier, 1)
      assert.equal(entry.severity, 'warning')
      assert.equal(entry.default_action, 'warn')
    }
  })
})

function hasWasmTarget() {
  try {
    return execFileSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' }).includes('wasm32-wasip1')
  } catch {
    return false
  }
}

// The real cargo fmt and cargo clippy on copies of the fixtures. cargo-deny is not run for real here:
// it needs the network for the advisory database.
describe('real tools', { skip: !hasWasmTarget() }, () => {
  const copy = (name) => {
    const dir = join(mkdtempSync(join(tmpdir(), 'lint-real-')), name)
    cpSync(fixture(name), dir, { recursive: true })
    return dir
  }
  const denyFake = async (cmd, args, opts) => {
    if (args[0] !== 'deny') return runLogged(cmd, args, opts)
    writeFileSync(opts.logPath, jsonl(summary('licenses')))
    return { code: 0 }
  }
  const lint = (crateDir) =>
    runLintChecks({
      crateDir,
      env: process.env,
      logDir: join(mkdtempSync(join(tmpdir(), 'lint-real-log-')), 'build-log'),
      deps: { run: async (cmd, args, opts) => (mkdirSync(dirname(opts.logPath), { recursive: true }), denyFake(cmd, args, opts)) },
    })

  test('a clean crate passes fmt and clippy', async () => {
    const out = await lint(copy('lint-clean'))
    assert.equal(out['tier1.fmt'].status, 'pass')
    assert.equal(out['tier1.clippy'].status, 'pass')
  })

  test('a misformatted crate fails fmt only, naming the file, and ignores generated code', async () => {
    const out = await lint(copy('fmt-dirty'))
    assert.equal(out['tier1.fmt'].status, 'fail')
    assert.match(out['tier1.fmt'].message, /src\/lib\.rs/)
    assert.doesNotMatch(out['tier1.fmt'].message, /generated/)
    assert.equal(out['tier1.clippy'].status, 'pass')
  })

  test('formatting differences only in generated code pass fmt', async () => {
    const out = await lint(copy('fmt-generated-only'))
    assert.equal(out['tier1.fmt'].status, 'pass')
  })

  test('a clippy warning fails clippy only', async () => {
    const out = await lint(copy('clippy-dirty'))
    assert.equal(out['tier1.clippy'].status, 'fail')
    assert.match(out['tier1.clippy'].message, /needless `return`|unneeded `return`/)
    assert.equal(out['tier1.fmt'].status, 'pass')
  })
})
