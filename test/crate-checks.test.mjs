import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CRATE_CHECK_IDS,
  NO_UNIT_TESTS_MESSAGE,
  localModeOutcome,
  parseCargoTest,
  planUnitTests,
  readRustSources,
  runCrateChecks,
  runUnitTestCheck,
} from '../scripts/crate-checks.mjs'
import { loadCatalogue } from '../scripts/contract.mjs'
import { buildPayload } from '../scripts/run-checks.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = (name) => join(here, 'fixtures', 'crates', name)

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'crate-checks-test-'))
  return { root, logPath: join(root, 'build-log', 'build.log') }
}

// Stand-ins for the lint tools: every tool exits 0 with clean output (cargo-deny needs its summary line).
function fakeLint() {
  const deny = JSON.stringify({ fields: { licenses: { errors: 0 } }, type: "summary" }) + "\n";
  return {
    run: async (cmd, args, { logPath }) => {
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(logPath, args[0] === "deny" ? deny : "");
      return { code: 0 };
    },
    capture: async () => undefined,
  };
}

// A `cargo test` stand-in: writes `output` to the log it is given and returns `result`.
function fakeCargo(output, result = { code: 0 }) {
  const calls = []
  const run = async ({ logPath, args }) => {
    calls.push(args)
    mkdirSync(dirname(logPath), { recursive: true })
    writeFileSync(logPath, output)
    return result
  }
  return { run, calls }
}

const PASSING = `running 2 tests
test a::one ... ok
test a::two ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
`

const FAILING = `running 2 tests
test a::one ... ok
test a::two ... FAILED

failures:

---- a::two stdout ----
thread 'a::two' panicked at src/lib.rs:9:5:
assertion failed

failures:
    a::two

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out
`

const UNIT_CRATE = { 'src/lib.rs': '#[test]\nfn it_works() {}\n' }

describe('localModeOutcome (fixtures)', () => {
  test('no UnitTestBuilder: skipped, the rule does not apply', () => {
    const out = localModeOutcome(readRustSources(fixture('no-unit-tests')))
    assert.equal(out.status, 'skipped')
  })

  test('UnitTestBuilder without .local_mode(): fail, with the builder locations', () => {
    const out = localModeOutcome(readRustSources(fixture('unit-tests-without-local-mode')))
    assert.equal(out.status, 'fail')
    assert.match(out.message, /none calls \.local_mode\(\)/)
    assert.deepEqual(out.details.locations, [{ path: 'src/lib.rs', line: 12 }])
  })

  test('.local_mode() called in tests/: pass', () => {
    const out = localModeOutcome(readRustSources(fixture('unit-tests-with-local-mode')))
    assert.equal(out.status, 'pass')
  })

  test('a UnitTestBuilder with no local-mode call elsewhere in the crate still fails', () => {
    const sources = [
      { path: 'src/a.rs', text: 'use pdk_unit::UnitTestBuilder;' },
      { path: 'src/b.rs', text: 'let t = UnitTestBuilder::default().local_mode();' },
    ]
    assert.equal(localModeOutcome(sources).status, 'pass')
    assert.equal(localModeOutcome([sources[0]]).status, 'fail')
  })
})

describe('planUnitTests', () => {
  test('no pdk-test file: plain cargo test, nothing excluded', () => {
    const sources = [{ path: 'src/lib.rs', text: '#[test] fn t() {}' }]
    assert.deepEqual(planUnitTests(fixture('no-unit-tests'), sources), {
      unit: sources,
      runnable: true,
      args: [],
    })
  })

  test('pdk-test files are excluded and unit test targets are named', () => {
    const crateDir = fixture('unit-tests-with-local-mode')
    const sources = [
      { path: 'src/lib.rs', text: '#[test] fn t() {}' },
      { path: 'tests/flow.rs', text: 'use pdk_test::pdk_test;' },
      { path: 'tests/unit.rs', text: '#[test] fn u() {}' },
    ]
    const plan = planUnitTests(crateDir, sources)
    assert.deepEqual(plan.args, ['--lib', '--test', 'unit'])
    assert.equal(plan.runnable, true)
  })

  test('only Docker tests: not runnable', () => {
    const crateDir = fixture('pdk-test-only')
    const plan = planUnitTests(crateDir, readRustSources(crateDir))
    assert.equal(plan.runnable, false)
  })
})

describe('parseCargoTest', () => {
  test('counts tests across targets and names the failures once', () => {
    assert.deepEqual(parseCargoTest(PASSING), { ran: 2, failed: [] })
    assert.deepEqual(parseCargoTest(FAILING), { ran: 2, failed: ['a::two'] })
    assert.deepEqual(parseCargoTest('running 1 test\n\nrunning 0 tests\n'), { ran: 1, failed: [] })
  })

  test('names failures from the failures list when --nocapture splits the FAILED line', () => {
    const out = 'running 2 tests\ntest a ... log line\nFAILED\ntest b ... \nFAILED\n\nfailures:\n\nfailures:\n    a\n    b\n\ntest result: FAILED.\n'
    assert.deepEqual(parseCargoTest(out), { ran: 2, failed: ['a', 'b'] })
  })
})

describe('runUnitTestCheck', () => {
  test('passing tests report pass with the count', async () => {
    const s = scratch()
    const fake = fakeCargo(PASSING)
    const out = await runUnitTestCheck({ crateDir: fixture('unit-tests-without-local-mode'), env: {}, logPath: s.logPath, run: fake.run })
    assert.deepEqual(out, { status: 'pass', message: '2 unit tests passed.' })
    assert.deepEqual(fake.calls, [['test']])
  })

  test('a failing test reports fail with its name and the log excerpt', async () => {
    const s = scratch()
    const out = await runUnitTestCheck({
      crateDir: fixture('unit-tests-without-local-mode'),
      env: {},
      logPath: s.logPath,
      run: fakeCargo(FAILING, { code: 101 }).run,
    })
    assert.equal(out.status, 'fail')
    assert.match(out.message, /1 unit test failed: a::two\./)
    assert.match(out.details.log_excerpt, /assertion failed/)
  })

  test('no unit tests: skipped with a warning, and cargo is not run', async () => {
    const s = scratch()
    const fake = fakeCargo(PASSING)
    const out = await runUnitTestCheck({
      crateDir: fixture('pdk-test-only'),
      env: {},
      logPath: s.logPath,
      run: fake.run,
    })
    assert.deepEqual(out, { status: 'skipped', message: NO_UNIT_TESTS_MESSAGE })
    assert.match(out.message, /^warning: /)
    assert.equal(fake.calls.length, 0)
  })

  test('tests that do not compile are fail, not error', async () => {
    const s = scratch()
    const out = await runUnitTestCheck({
      crateDir: fixture('unit-tests-without-local-mode'),
      env: {},
      logPath: s.logPath,
      run: fakeCargo('error[E0425]: cannot find value `x`\nerror: could not compile `p`\n', { code: 101 }).run,
    })
    assert.equal(out.status, 'fail')
    assert.match(out.message, /did not compile/)
  })

  test('a timeout is error, never fail', async () => {
    const s = scratch()
    const out = await runUnitTestCheck({
      crateDir: fixture('unit-tests-without-local-mode'),
      env: {},
      logPath: s.logPath,
      run: fakeCargo('', { code: null, timedOut: true }).run,
    })
    assert.equal(out.status, 'error')
  })

  test('a non-zero exit with no compile error and no named failure is error', async () => {
    const s = scratch()
    const out = await runUnitTestCheck({
      crateDir: fixture('unit-tests-without-local-mode'),
      env: {},
      logPath: s.logPath,
      run: fakeCargo('failed to download registry index\n', { code: 101 }).run,
    })
    assert.equal(out.status, 'error')
  })

  test('a real cargo run: passing and failing tests', { skip: !hasCargo() }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crate-checks-cargo-'))
    try {
      writeCrate(dir, {
        'Cargo.toml': '[package]\nname = "fixture-pass"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': 'pub fn add(a: u32, b: u32) -> u32 { a + b }\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn adds() { assert_eq!(super::add(1, 2), 3); }\n}\n',
      })
      const s = scratch()
      const env = { ...process.env, CARGO_TERM_COLOR: 'never' }
      const pass = await runUnitTestCheck({ crateDir: dir, env, logPath: s.logPath })
      assert.deepEqual(pass, { status: 'pass', message: '1 unit test passed.' })

      writeFileSync(join(dir, 'src', 'lib.rs'), 'pub fn add(a: u32, b: u32) -> u32 { a + b }\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn adds_wrong() { assert_eq!(super::add(1, 2), 4); }\n}\n')
      const fail = await runUnitTestCheck({ crateDir: dir, env, logPath: join(s.root, 'second.log') })
      assert.equal(fail.status, 'fail')
      assert.match(fail.message, /adds_wrong/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('runCrateChecks', () => {
  test('reports every crate check id, using the fixture for local mode', async () => {
    const s = scratch()
    const out = await runCrateChecks({
      crateDir: fixture('unit-tests-without-local-mode'),
      env: {},
      logPath: s.logPath,
      deps: { runCargoTest: fakeCargo(PASSING).run, lint: fakeLint() },
    })
    assert.deepEqual(Object.keys(out).sort(), [...CRATE_CHECK_IDS].sort())
    assert.equal(out['tier1.unit-tests'].status, 'pass')
    assert.equal(out['tier1.local-mode'].status, 'fail')
    for (const id of ['tier1.fmt', 'tier1.clippy', 'tier1.deny-licenses', 'tier1.deny-advisories']) {
      assert.equal(out[id].status, 'pass', id)
    }
  })

  test('a crash inside one check becomes error for that check only', async () => {
    const s = scratch()
    const out = await runCrateChecks({
      crateDir: fixture('unit-tests-without-local-mode'),
      env: {},
      logPath: s.logPath,
      deps: {
        lint: fakeLint(),
        runCargoTest: async () => {
          throw new Error('boom')
        },
      },
    })
    assert.equal(out['tier1.unit-tests'].status, 'error')
    assert.match(out['tier1.unit-tests'].message, /boom/)
    assert.equal(out['tier1.local-mode'].status, 'fail')
  })
})

describe('catalogue and payload', () => {
  test('every crate check is a tier-1 catalogue entry, so the payload reports it', () => {
    const catalogue = loadCatalogue()
    for (const id of CRATE_CHECK_IDS) {
      const entry = catalogue.checks.find((c) => c.check_id === id)
      assert.ok(entry, `${id} is in the catalogue`)
      assert.equal(entry.tier, 1)
    }
    const payload = buildPayload({
      'tier1.build': { status: 'pass', message: 'ok' },
      'tier1.unit-tests': { status: 'skipped', message: 'x' },
    })
    const ids = payload.results.map((r) => r.check_id)
    assert.ok(ids.includes('tier1.unit-tests'))
    assert.ok(ids.includes('tier1.local-mode'))
  })
})

function hasCargo() {
  try {
    execFileSync('cargo', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function writeCrate(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
}
