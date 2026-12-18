// Entry point for the docker-integration job (#1379).
//
//   node scripts/run-docker-check.mjs <results.json>
//
// Clones the policy, runs the same no-secrets build as tier1.build, then runs its
// Docker integration tests on the built checkout (scripts/docker-integration.mjs).
// It writes a payload with only the Docker check. scripts/merge-results.mjs
// folds that into the build job's payload before the issues and report jobs.
//
// Env: the same as run-checks.mjs (COMMIT_SHA, REPO_URL, SUB_PATH, PROJECT_TYPE,
// IMPLEMENTATION_*), plus BUILD_LOG_PATH for the logs this job uploads.
// When GITHUB_OUTPUT is set, `status` is written there so the workflow keeps the
// logs only when the result is not a pass.
//
// Like run-checks.mjs, this always writes the results file and exits 0: a crash
// becomes an `error` result, never a missing file.

import { appendFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadCatalogue } from './run-checks.mjs'
import { buildDockerPayload } from './docker-integration.mjs'

const RUNS_AFTER_BUILD = { status: 'skipped', message: 'Not run, because tier1.build did not pass.' }

export async function runDockerCheck(env = process.env) {
  // Imported here so that loading this module does not pull the build's dependencies in early.
  const { runBuildCheck } = await import('./build-check.mjs')
  const { runDockerIntegrationCheck } = await import('./docker-integration.mjs')
  const logPath = env.BUILD_LOG_PATH ?? 'docker-log/build.log'
  let outcome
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
        try {
          outcome = await runDockerIntegrationCheck({
            crateDir: ctx.crateDir,
            env: ctx.env,
            logDir: dirname(logPath),
          })
        } catch (err) {
          outcome = { status: 'error', message: `The Docker integration check could not run: ${err?.message ?? err}` }
        }
      },
    },
  )
  return outcome ?? RUNS_AFTER_BUILD
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = process.argv[2] ?? 'results.json'
  const catalogue = loadCatalogue()
  let outcome
  try {
    outcome = await runDockerCheck()
  } catch (err) {
    console.log(`::error::the Docker integration job crashed: ${err?.message ?? err}`)
    outcome = { status: 'error', message: 'The Docker integration job crashed.' }
  }
  writeFileSync(out, `${JSON.stringify(buildDockerPayload(outcome, catalogue), null, 2)}\n`)
  console.log(`tier1.docker-integration: ${outcome.status} - ${outcome.message}`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `status=${outcome.status}\n`)
}
