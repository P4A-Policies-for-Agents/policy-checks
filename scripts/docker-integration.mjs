// Docker integration tests (#1379): the policy's pdk-test tests, run against a
// Flex Gateway container. Runs in its own job (scripts/run-docker-check.mjs) on
// the checkout the same no-secrets build produced.
//
// Secretless by design: Local Mode needs a Flex registration, and the job makes
// one itself. `flexctl registration create --mode disconnected` in the pinned
// image needs no credentials. It writes tests/config/registration.yaml, the
// gitignored file the policy's tests read. The file is removed when the check
// ends. The image is pinned by digest. flexctl in 1.10.0 cannot create a
// disconnected registration (it documents token, user and app auth only), so
// the pin must be 1.13.0 or later.
//
// The Flex version the tests run against comes from the policy's own FlexConfig
// (pdk-test), not from this pin. This pin only sets the image that makes the
// registration.
//
// Result semantics (docs/contract.md):
//   pass     cargo test ran the integration tests and all passed.
//   fail     an integration test failed, or the tests did not compile.
//   skipped  no pdk-test integration test in tests/, or tier1.build did not pass.
//   error    Docker, the registration step, the image or the run could not
//            complete, or the timeout fired. Never fail.

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { clipMessage, logExcerpt, runLogged } from './build-check.mjs'
import { COMPILE_ERROR_RE, PDK_TEST_RE, parseCargoTest, readRustSources } from './crate-checks.mjs'
import { DOCKER_CHECK_IDS } from './run-checks.mjs'

export { DOCKER_CHECK_IDS }

export const FLEX_REGISTRATION_IMAGE =
  'mulesoft/flex-gateway:1.13.0@sha256:82d645f34e16554715dbd3b1bb2cbbfc304a3a8ea1264a64b7460fddc97b33fa'
export const REGISTRATION_TIMEOUT_MS = 5 * 60 * 1000
export const DOCKER_TEST_TIMEOUT_MS = 20 * 60 * 1000
export const MAX_NAMED_FAILURES = 20

/**
 * Output that means the Docker side failed, not the policy. Matched before the
 * test outcome, because a failed image pull makes pdk-test panic, which cargo
 * reports as a failed test.
 */
export const INFRA_RE =
  /Cannot connect to the Docker daemon|Error response from daemon|pull access denied|manifest unknown|no space left on device/

const code = (text) => text.replace(/\/\/.*$/gm, '')
const errored = (message) => ({ status: 'error', message: clipMessage(message) })
const skipped = (message) => ({ status: 'skipped', message: clipMessage(message) })

/**
 * Top-level tests/*.rs files that use pdk-test. Each is a cargo test target,
 * named by its file stem. Files below tests/ and comment-only mentions do not count.
 */
export function integrationTargets(sources) {
  return sources
    .filter((f) => /^tests\/[^/]+\.rs$/.test(f.path) && PDK_TEST_RE.test(code(f.text)))
    .map((f) => basename(f.path, '.rs'))
}

/**
 * The policy implementation name, as `cargo anypoint get-policy-implementation-name` prints it in
 * the crate directory. Null when the command fails or prints nothing.
 */
export function readPolicyRefName(crateDir, env) {
  try {
    const name = execFileSync('cargo', ['anypoint', 'get-policy-implementation-name'], {
      cwd: crateDir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 120_000,
    }).trim()
    return name || null
  } catch {
    return null
  }
}

/** Arguments for `docker run` that write the disconnected registration into `outDir`. */
export function registrationArgs(outDir, image = FLEX_REGISTRATION_IMAGE) {
  return [
    'run',
    '--rm',
    '--entrypoint',
    'flexctl',
    '-v',
    `${outDir}:/registration`,
    image,
    'registration',
    'create',
    '--mode',
    'disconnected',
    '--output-directory=/registration',
    'testing-flex',
  ]
}

/**
 * Run the Docker integration tests on the built checkout. Never throws.
 *
 * input: { crateDir, env, logDir }. Per-step logs go to logDir, which the job uploads when the result is not a pass.
 * deps:  { run } has the runLogged signature. Defaults to runLogged; tests pass a fake.
 *        { getPolicyRefName } returns the policy implementation name, or null. Defaults to readPolicyRefName.
 */
export async function runDockerIntegrationCheck({
  crateDir,
  env,
  logDir,
  run = runLogged,
  image = FLEX_REGISTRATION_IMAGE,
  getPolicyRefName = readPolicyRefName,
}) {
  mkdirSync(logDir, { recursive: true })
  const targets = integrationTargets(readRustSources(crateDir))
  if (targets.length === 0) {
    return skipped('No PDK integration tests were found: no top-level test file in tests/ uses pdk_test.')
  }

  // The PDK test harness reads this with env!("POLICY_REF_NAME") at compile time. The variant
  // Makefiles set it from the same command, so the runner does too.
  const policyRefName = getPolicyRefName(crateDir, env)
  if (!policyRefName) {
    return errored('Could not read the policy implementation name (cargo anypoint get-policy-implementation-name), which the PDK tests need.')
  }

  const configDir = join(crateDir, 'tests', 'config')
  const registration = join(configDir, 'registration.yaml')
  mkdirSync(configDir, { recursive: true })
  // The Flex image runs flexctl as uid 65532, which is not the runner user that owns
  // this directory. mkdirSync leaves an existing directory's mode alone, so set it
  // explicitly or flexctl cannot create registration.yaml in the bind mount.
  chmodSync(configDir, 0o777)
  try {
    const flex = await run('docker', registrationArgs(configDir, image), {
      cwd: crateDir,
      env,
      logPath: join(logDir, 'tier1-docker-registration.log'),
      timeoutMs: REGISTRATION_TIMEOUT_MS,
    })
    if (flex.timedOut) return errored('flexctl did not create the Flex registration within 5 minutes.')
    if (flex.spawnError) return errored(`Could not run docker: ${flex.spawnError}`)
    if (flex.code !== 0) {
      return errored(`flexctl could not create the Flex registration (docker exit ${flex.code}). See the registration log.`)
    }
    if (!existsSync(registration)) return errored('flexctl exited 0 but wrote no registration.yaml.')

    const testLog = join(logDir, 'tier1-docker-integration.log')
    const r = await run('cargo', ['test', ...targets.flatMap((t) => ['--test', t])], {
      cwd: crateDir,
      env: { ...env, POLICY_REF_NAME: policyRefName },
      logPath: testLog,
      timeoutMs: DOCKER_TEST_TIMEOUT_MS,
    })
    if (r.timedOut) return errored('cargo test did not finish the Docker integration tests within 20 minutes.')
    if (r.spawnError) return errored(`Could not run cargo test: ${r.spawnError}`)

    const output = readFileSync(testLog, 'utf8')
    const { ran, failed } = parseCargoTest(output)
    if (r.code === 0) {
      if (ran === 0) return errored('cargo test ran no Docker integration tests.')
      return { status: 'pass', message: `${ran} PDK integration test${ran === 1 ? '' : 's'} passed against Flex.` }
    }
    if (INFRA_RE.test(output)) {
      return errored('Docker or the Flex image could not start the test environment. See the test log.')
    }
    const details = { log_excerpt: logExcerpt(output) }
    if (failed.length > 0) {
      const named = failed.slice(0, MAX_NAMED_FAILURES).join(', ')
      const more = failed.length > MAX_NAMED_FAILURES ? ` and ${failed.length - MAX_NAMED_FAILURES} more` : ''
      return {
        status: 'fail',
        message: clipMessage(`${failed.length} PDK integration test${failed.length === 1 ? '' : 's'} failed: ${named}${more}.`),
        details,
      }
    }
    if (COMPILE_ERROR_RE.test(output)) {
      return { status: 'fail', message: clipMessage(`The PDK integration tests did not compile (cargo test exit ${r.code}).`), details }
    }
    return errored(`cargo test did not complete the PDK integration tests (exit ${r.code}).`)
  } finally {
    // The registration is a credential-shaped file: never leave it in the checkout.
    rmSync(registration, { force: true })
  }
}

/**
 * The payload for the Docker job alone: one result per Docker check, with the catalogue's id,
 * version and severity. `outcomes` maps check_id to { status, message, details? }. A check with
 * no outcome is an error, never a pass or a skip.
 */
export function buildDockerPayload(outcomes, catalogue) {
  const checks = catalogue.checks.filter((c) => DOCKER_CHECK_IDS.includes(c.check_id))
  return {
    engine_version: catalogue.engine_version,
    results: checks.map((c) => {
      const outcome = outcomes?.[c.check_id] ?? { status: 'error', message: `${c.check_id} did not run in the Docker job.` }
      return {
        check_id: c.check_id,
        check_version: c.check_version,
        status: outcome.status,
        severity: c.severity,
        message: outcome.message,
        ...(outcome.details ? { details: outcome.details } : {}),
      }
    }),
  }
}
