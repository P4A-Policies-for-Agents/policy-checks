import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DOCKER_CHECK_IDS,
  FLEX_REGISTRATION_IMAGE,
  buildDockerPayload,
  integrationTargets,
  readPolicyRefName,
  registrationArgs,
  stagePolicyGroupTree,
  runDockerIntegrationCheck,
} from '../scripts/docker-integration.mjs'
import { loadCatalogue } from '../scripts/run-checks.mjs'

const PASSING_TESTS = `running 3 tests
test allows_request_when_sla_score_is_healthy ... ok
test blocks_request_when_sla_score_is_below_block_threshold ... ok
test allows_request_with_a_warning_when_sla_score_is_below_warn_threshold ... ok

test result: ok. 3 passed; 0 failed
`

// Shape of real `make test-ci` output with --nocapture: a test's own output sits between
// "test X ..." and "FAILED", so the `test X ... FAILED` line never forms.
const NOCAPTURE_FAILURES = `running 2 tests
test gate_one ... [2026-12-22T20:06:49Z INFO  pdk_test::composite] Framework starting
thread 'gate_one' panicked at tests/cache_gate.rs:444:5:
assertion \`left == right\` failed
  left: "bypass-error"
 right: "miss"
FAILED
test gate_two ... 
thread 'gate_two' panicked at tests/cache_gate.rs:462:5:
FAILED

failures:

failures:
    gate_one
    gate_two

test result: FAILED. 0 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 23.81s

error: test failed, to rerun pass \`--test cache_gate\`
make: *** [Makefile:79: test-ci] Error 101
`

const FAILING_TESTS = `running 2 tests
test allows_request_when_sla_score_is_healthy ... ok
test blocks_request_when_sla_score_is_below_block_threshold ... FAILED

failures:

test result: FAILED. 1 passed; 1 failed
`

describe('integrationTargets', () => {
  it('lists top-level tests/*.rs files that use pdk_test, by file stem', () => {
    const sources = [
      { path: 'tests/requests.rs', text: 'use pdk_test::pdk_test;\n#[pdk_test]\nasync fn t() {}' },
      { path: 'tests/hyphen.rs', text: 'use pdk-test::pdk_test;' },
      { path: 'tests/unit.rs', text: '#[test]\nfn plain() {}' },
      { path: 'tests/nested/deep.rs', text: 'use pdk_test::pdk_test;' },
      { path: 'src/lib.rs', text: 'use pdk_test::pdk_test;' },
    ]
    assert.deepEqual(integrationTargets(sources), ['requests', 'hyphen'])
  })

  it('ignores a mention that only appears in a comment', () => {
    const sources = [{ path: 'tests/notes.rs', text: '// pdk_test is used by requests.rs\n#[test] fn t() {}' }]
    assert.deepEqual(integrationTargets(sources), [])
  })
})

describe('registrationArgs', () => {
  it('runs flexctl in disconnected mode from the digest-pinned image, writing into the mounted dir', () => {
    const args = registrationArgs('/work/tests/config')
    assert.equal(args[0], 'run')
    assert.ok(args.includes('--rm'))
    assert.equal(args[args.indexOf('--entrypoint') + 1], 'flexctl')
    assert.equal(args[args.indexOf('-v') + 1], '/work/tests/config:/registration')
    assert.ok(args.includes(FLEX_REGISTRATION_IMAGE))
    assert.equal(args[args.indexOf('--mode') + 1], 'disconnected')
    assert.ok(args.includes('--output-directory=/registration'))
  })

  it('pins the image by digest at flex-gateway 1.13.0 or later', () => {
    assert.match(FLEX_REGISTRATION_IMAGE, /^mulesoft\/flex-gateway:1\.13\.0@sha256:[0-9a-f]{64}$/)
  })
})

describe('runDockerIntegrationCheck', () => {
  let root
  let crateDir
  let logDir

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'docker-integration-'))
    crateDir = join(root, 'crate')
    logDir = join(root, 'logs')
    mkdirSync(join(crateDir, 'tests'), { recursive: true })
    writeFileSync(join(crateDir, 'tests', 'requests.rs'), 'use pdk_test::pdk_test;\n')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  /**
   * A fake for runLogged. The docker call writes the registration into the mounted
   * directory, as flexctl does. The cargo call writes `output` to its log, as cargo does.
   */
  function fakeRun({ docker = { code: 0 }, cargo = { code: 0 }, output = PASSING_TESTS, writeRegistration = true } = {}) {
    const calls = []
    const run = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      if (cmd === 'docker') {
        if (docker.code === 0 && writeRegistration) {
          const mount = args[args.indexOf('-v') + 1].split(':')[0]
          writeFileSync(join(mount, 'registration.yaml'), 'name: fake-registration\n')
        }
        return { code: docker.code, timedOut: !!docker.timedOut, spawnError: docker.spawnError }
      }
      writeFileSync(opts.logPath, output)
      return { code: cargo.code, timedOut: !!cargo.timedOut, spawnError: cargo.spawnError }
    }
    return { run, calls }
  }

  const FAKE_REF = 'ai-semantic-cache-policy-test-v1-0-impl'
  const check = (run, getPolicyRefName = () => FAKE_REF, hasMakeTarget = async () => false) =>
    runDockerIntegrationCheck({ crateDir, env: {}, logDir, run, getPolicyRefName, hasMakeTarget })
  const registration = () => join(crateDir, 'tests', 'config', 'registration.yaml')

  it('makes the registration directory writable for the container user before flexctl runs', async () => {
    // Pre-create the directory with a restrictive mode, as a checkout or earlier run might.
    mkdirSync(join(crateDir, 'tests', 'config'), { recursive: true, mode: 0o755 })
    let modeAtDocker
    const run = async (cmd, args, opts) => {
      if (cmd === 'docker') {
        const mount = args[args.indexOf('-v') + 1].split(':')[0]
        modeAtDocker = statSync(mount).mode & 0o777
        writeFileSync(join(mount, 'registration.yaml'), 'name: fake-registration\n')
        return { code: 0 }
      }
      writeFileSync(opts.logPath, PASSING_TESTS)
      return { code: 0 }
    }
    const outcome = await check(run)
    assert.equal(outcome.status, 'pass')
    assert.equal(modeAtDocker, 0o777)
  })

  it('passes the policy implementation name to cargo test as POLICY_REF_NAME', async () => {
    const { run, calls } = fakeRun()
    await check(run, () => 'policy-under-test-v1-0-impl')
    const cargo = calls.find((c) => c.cmd === 'cargo')
    assert.equal(cargo.opts.env.POLICY_REF_NAME, 'policy-under-test-v1-0-impl')
  })

  it('reports an error and runs no tests when the policy implementation name cannot be read', async () => {
    const { run, calls } = fakeRun()
    const outcome = await check(run, () => null)
    assert.equal(outcome.status, 'error')
    assert.match(outcome.message, /policy implementation name/)
    assert.equal(calls.some((c) => c.cmd === 'cargo' || c.cmd === 'make'), false)
    assert.equal(existsSync(registration()), false)
  })

  it('runs make test-ci, not cargo test, when the Makefile has that target', async () => {
    const { run, calls } = fakeRun()
    const outcome = await check(run, () => null, async () => true)
    assert.equal(outcome.status, 'pass')
    const test = calls.find((c) => c.cmd !== 'docker')
    assert.equal(test.cmd, 'make')
    assert.deepEqual(test.args, ['test-ci'])
    assert.equal(calls.some((c) => c.cmd === 'cargo'), false)
    assert.match(outcome.message, /tests? passed against Flex/)
  })

  it('names the failed tests when make test-ci fails', async () => {
    const { run } = fakeRun({ cargo: { code: 2 }, output: 'test cache_miss ... FAILED\n' })
    const outcome = await check(run, () => FAKE_REF, async () => true)
    assert.equal(outcome.status, 'fail')
    assert.match(outcome.message, /1 PDK integration test failed: cache_miss/)
  })

  it('reports a Docker mount failure as an error, not a test failure', async () => {
    const output =
      'Error: Low level Docker problem: Docker responded with status code 400: invalid mount config for type "bind"\ntest x ... FAILED\n'
    const { run } = fakeRun({ cargo: { code: 101 }, output })
    const outcome = await check(run)
    assert.equal(outcome.status, 'error')
    assert.match(outcome.message, /Docker or the Flex image/)
  })

  it('reads no name from a crate directory that does not exist', () => {
    assert.equal(readPolicyRefName(join(root, 'missing-crate'), process.env), null)
  })

  it('skips without running anything when no top-level test uses pdk_test', async () => {
    rmSync(join(crateDir, 'tests', 'requests.rs'))
    writeFileSync(join(crateDir, 'tests', 'unit.rs'), '#[test] fn t() {}\n')
    const { run, calls } = fakeRun()
    const outcome = await check(run)
    assert.equal(outcome.status, 'skipped')
    assert.equal(calls.length, 0)
  })

  it('passes when cargo runs the integration tests and they all pass, then removes the registration', async () => {
    const { run, calls } = fakeRun()
    const outcome = await check(run)
    assert.equal(outcome.status, 'pass')
    assert.equal(outcome.message, '3 PDK integration tests passed against Flex.')
    assert.equal(calls.length, 2)
    assert.equal(calls[1].cmd, 'cargo')
    assert.deepEqual(calls[1].args, ['test', '--test', 'requests'])
    assert.equal(existsSync(registration()), false)
  })

  it('fails and names the failed tests when an integration test fails', async () => {
    const { run } = fakeRun({ cargo: { code: 101 }, output: FAILING_TESTS })
    const outcome = await check(run)
    assert.equal(outcome.status, 'fail')
    assert.match(outcome.message, /1 PDK integration test failed: blocks_request_when_sla_score_is_below_block_threshold/)
    assert.ok(outcome.details.log_excerpt.includes('FAILED'))
    assert.equal(existsSync(registration()), false)
  })

  it('fails when the integration tests do not compile', async () => {
    const { run } = fakeRun({
      cargo: { code: 101 },
      output: 'error[E0432]: unresolved import `pdk_test::missing`\n --> tests/requests.rs:1:5\n',
    })
    const outcome = await check(run)
    assert.equal(outcome.status, 'fail')
    assert.match(outcome.message, /did not compile/)
  })

  it('names the failed tests from the failures list, and does not call them a compile error', async () => {
    const { run } = fakeRun({ cargo: { code: 2 }, output: NOCAPTURE_FAILURES })
    const outcome = await check(run, undefined, async () => true)
    assert.equal(outcome.status, 'fail')
    assert.match(outcome.message, /2 PDK integration tests failed: gate_one, gate_two/)
    assert.doesNotMatch(outcome.message, /compile/)
  })

  it('fails as a compile error only when no test ran', async () => {
    const { run } = fakeRun({ cargo: { code: 2 }, output: 'error: test failed, to rerun pass `--test x`\n' })
    const outcome = await check(run, undefined, async () => true)
    assert.equal(outcome.status, 'fail')
    assert.match(outcome.message, /did not compile/)
  })

  it('reports an error, not a fail, when Docker cannot start the test environment', async () => {
    const { run } = fakeRun({
      cargo: { code: 101 },
      output: 'Error: Cannot connect to the Docker daemon at unix:///var/run/docker.sock\ntest x ... FAILED\n',
    })
    const outcome = await check(run)
    assert.equal(outcome.status, 'error')
    assert.match(outcome.message, /Docker or the Flex image could not start/)
  })

  it('reports an error when the registration step exits non-zero, and does not run cargo', async () => {
    const { run, calls } = fakeRun({ docker: { code: 125 } })
    const outcome = await check(run)
    assert.equal(outcome.status, 'error')
    assert.match(outcome.message, /could not create the Flex registration \(docker exit 125\)/)
    assert.equal(calls.some((c) => c.cmd === 'cargo'), false)
  })

  it('reports an error when the registration step times out', async () => {
    const { run } = fakeRun({ docker: { code: null, timedOut: true } })
    const outcome = await check(run)
    assert.equal(outcome.status, 'error')
    assert.match(outcome.message, /within 5 minutes/)
  })

  it('reports an error when flexctl exits 0 but writes no registration', async () => {
    const { run } = fakeRun({ writeRegistration: false })
    const outcome = await check(run)
    assert.equal(outcome.status, 'error')
    assert.match(outcome.message, /wrote no registration\.yaml/)
  })

  it('reports an error when the test run times out', async () => {
    const { run } = fakeRun({ cargo: { code: null, timedOut: true } })
    const outcome = await check(run)
    assert.equal(outcome.status, 'error')
    assert.match(outcome.message, /within 20 minutes/)
  })

  it('never passes when cargo exits 0 but ran no tests', async () => {
    const { run } = fakeRun({ output: 'running 0 tests\n\ntest result: ok. 0 passed\n' })
    const outcome = await check(run)
    assert.equal(outcome.status, 'error')
    assert.match(outcome.message, /ran no Docker integration tests/)
  })

  it('removes the registration even when the test run throws', async () => {
    const run = async (cmd, args) => {
      if (cmd === 'docker') {
        const mount = args[args.indexOf('-v') + 1].split(':')[0]
        writeFileSync(join(mount, 'registration.yaml'), 'name: fake-registration\n')
        return { code: 0 }
      }
      throw new Error('spawn exploded')
    }
    await assert.rejects(check(run), /spawn exploded/)
    assert.equal(existsSync(registration()), false)
  })

  it('stages the built asset tree before the tests run', async () => {
    const events = []
    const { run: inner } = fakeRun()
    const run = async (cmd, args, opts) => {
      events.push(cmd)
      return inner(cmd, args, opts)
    }
    const result = await runDockerIntegrationCheck({
      crateDir,
      env: {},
      logDir,
      run,
      getPolicyRefName: () => FAKE_REF,
      hasMakeTarget: async () => true,
      stageGroupTree: () => events.push('stage'),
    })
    assert.equal(result.status, 'pass')
    assert.deepEqual(events, ['docker', 'stage', 'make'])
  })
})

describe('stagePolicyGroupTree', () => {
  const GROUP = '00000000-0000-0000-0000-000000000000'
  let root
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stage-tree-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function buildOutput(base) {
    const release = join(base, 'target', 'wasm32-wasip1', 'release')
    const asset = join(release, GROUP, 'my-asset', '1.0.0')
    mkdirSync(asset, { recursive: true })
    writeFileSync(join(asset, 'gcl.yaml'), 'kind: Definition\n')
    mkdirSync(join(release, 'deps'), { recursive: true })
    writeFileSync(join(release, 'deps', 'junk'), 'x')
    return release
  }

  it('copies the group tree from a workspace root above the crate, and only group directories', () => {
    buildOutput(root)
    const crateDir = join(root, 'variant', 'implementation')
    mkdirSync(crateDir, { recursive: true })
    assert.deepEqual(stagePolicyGroupTree(crateDir), [GROUP])
    const copied = join(crateDir, 'policies_config', GROUP, 'my-asset', '1.0.0', 'gcl.yaml')
    assert.equal(readFileSync(copied, 'utf8'), 'kind: Definition\n')
    assert.equal(existsSync(join(crateDir, 'policies_config', 'deps')), false)
  })

  it('keeps files already in policies_config, as make test-ci stages its own beside the tree', () => {
    buildOutput(root)
    mkdirSync(join(root, 'policies_config'), { recursive: true })
    writeFileSync(join(root, 'policies_config', 'exchange.json'), '{}')
    stagePolicyGroupTree(root)
    assert.equal(existsSync(join(root, 'policies_config', 'exchange.json')), true)
    assert.equal(existsSync(join(root, 'policies_config', GROUP)), true)
  })

  it('returns nothing and writes nothing when there is no build output', () => {
    assert.deepEqual(stagePolicyGroupTree(root), [])
    assert.equal(existsSync(join(root, 'policies_config')), false)
  })
})

describe('buildDockerPayload', () => {
  it('builds one result per Docker check, using the catalogue id, version and severity', () => {
    const catalogue = loadCatalogue()
    const payload = buildDockerPayload(
      { 'tier1.docker-integration': { status: 'pass', message: 'ok' }, 'tier2.flex-simulation': { status: 'fail', message: 'no' } },
      catalogue,
    )
    assert.deepEqual(DOCKER_CHECK_IDS, ['tier1.docker-integration', 'tier2.flex-simulation'])
    assert.equal(payload.results.length, 2)
    const def = catalogue.checks.find((c) => c.check_id === 'tier1.docker-integration')
    assert.deepEqual(payload.results[0], {
      check_id: 'tier1.docker-integration',
      check_version: def.check_version,
      status: 'pass',
      severity: def.severity,
      message: 'ok',
    })
    assert.equal(payload.results[1].check_id, 'tier2.flex-simulation')
    assert.equal(payload.results[1].status, 'fail')
    assert.equal(payload.engine_version, catalogue.engine_version)
  })

  it('carries details only when the outcome has them', () => {
    const catalogue = loadCatalogue()
    const payload = buildDockerPayload(
      { 'tier1.docker-integration': { status: 'fail', message: 'x', details: { log_excerpt: 'y' } } },
      catalogue,
    )
    assert.deepEqual(payload.results[0].details, { log_excerpt: 'y' })
    assert.equal('details' in payload.results[1], false)
  })

  it('reports a check with no outcome as an error, never a pass or a skip', () => {
    const payload = buildDockerPayload({}, loadCatalogue())
    assert.deepEqual(payload.results.map((r) => r.status), ['error', 'error'])
  })
})
