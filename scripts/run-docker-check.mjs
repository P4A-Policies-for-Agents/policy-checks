// Entry point for the docker-integration job (#1379, #1380).
//
//   node scripts/run-docker-check.mjs <results.json>
//
// Clones the policy, runs the same no-secrets build as tier1.build, then on the built
// checkout runs, in order:
//   1. its Docker integration tests (scripts/docker-integration.mjs, tier1.docker-integration),
//   2. the Flex simulation (scripts/flex-simulation.mjs, tier2.flex-simulation).
// It writes a payload with only those two checks. scripts/merge-results.mjs folds that into
// the build job's payload before the issues and report jobs. The two checks are independent:
// a failing integration test does not stop the simulation.
//
// Env: the same as run-checks.mjs (COMMIT_SHA, REPO_URL, SUB_PATH, PROJECT_TYPE,
// IMPLEMENTATION_*), plus BUILD_LOG_PATH for the logs this job uploads.
// When GITHUB_OUTPUT is set, `status` is written there so the workflow keeps the
// logs when either result is not a pass.
//
// Like run-checks.mjs, this always writes the results file and exits 0: a crash
// becomes an `error` result, never a missing file.

import { appendFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DOCKER_CHECK_IDS, loadCatalogue } from './run-checks.mjs'
import { buildDockerPayload } from './docker-integration.mjs'

const INTEGRATION_ID = 'tier1.docker-integration'
const SIMULATION_ID = 'tier2.flex-simulation'
const RUNS_AFTER_BUILD = { status: 'skipped', message: 'Not run, because tier1.build did not pass.' }
const crashed = (what, err) => ({ status: 'error', message: `${what} could not run: ${err?.message ?? err}` })

/** The outcome of each Docker check, keyed by check_id. */
export async function runDockerCheck(env = process.env) {
  // Imported here so that loading this module does not pull the build's dependencies in early.
  const { runBuildCheck } = await import('./build-check.mjs')
  const { runDockerIntegrationCheck } = await import('./docker-integration.mjs')
  const { runFlexSimulationCheck } = await import('./flex-simulation.mjs')
  const logPath = env.BUILD_LOG_PATH ?? 'docker-log/build.log'
  const outcomes = {}
  await runBuildCheck(
    {
      commitSha: env.COMMIT_SHA,
      repoUrl: env.REPO_URL,
      subPath: env.SUB_PATH ?? '',
      projectType: env.PROJECT_TYPE ?? '',
      implementationRepoUrl: env.IMPLEMENTATION_REPO_URL ?? '',
      implementationSubPath: env.IMPLEMENTATION_SUB_PATH ?? '',
      implementationCommitSha: env.IMPLEMENTATION_COMMIT_SHA ?? '',
    },
    {
      logPath,
      workRoot: env.RUNNER_TEMP,
      onBuilt: async (ctx) => {
        const input = { crateDir: ctx.crateDir, env: ctx.env, logDir: dirname(logPath) }
        try {
          outcomes[INTEGRATION_ID] = await runDockerIntegrationCheck(input)
        } catch (err) {
          outcomes[INTEGRATION_ID] = crashed('The Docker integration check', err)
        }
        try {
          outcomes[SIMULATION_ID] = await runFlexSimulationCheck(input)
        } catch (err) {
          outcomes[SIMULATION_ID] = crashed('The Flex simulation', err)
        }
      },
    },
  )
  return Object.fromEntries(DOCKER_CHECK_IDS.map((id) => [id, outcomes[id] ?? RUNS_AFTER_BUILD]))
}

/** `pass` only when every Docker check passed; otherwise the first status that was not a pass. */
export function overallStatus(outcomes) {
  return Object.values(outcomes).find((o) => o.status !== 'pass')?.status ?? 'pass'
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = process.argv[2] ?? 'results.json'
  const catalogue = loadCatalogue()
  let outcomes
  try {
    outcomes = await runDockerCheck()
  } catch (err) {
    console.log(`::error::the Docker integration job crashed: ${err?.message ?? err}`)
    outcomes = Object.fromEntries(
      DOCKER_CHECK_IDS.map((id) => [id, { status: 'error', message: 'The Docker integration job crashed.' }]),
    )
  }
  writeFileSync(out, `${JSON.stringify(buildDockerPayload(outcomes, catalogue), null, 2)}\n`)
  for (const [id, o] of Object.entries(outcomes)) console.log(`${id}: ${o.status} - ${o.message}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `status=${overallStatus(outcomes)}\n`)
}
