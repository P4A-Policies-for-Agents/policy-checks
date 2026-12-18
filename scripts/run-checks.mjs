// Produces results.json for one run.
//
// tier1.build runs for real (scripts/build-check.mjs, #1374). The crate checks
// (scripts/crate-checks.mjs) run on the same checkout once it builds. Any other
// tier 1+ check in the catalogue that has no implementation yet is reported as `skipped`,
// which P4A stores but never acts on.
//
// This job holds no id-token permission and no secrets; the report job (the
// only one that can mint an OIDC token) just forwards the file. This script
// always writes results.json and exits 0, so a crash in one check turns into an
// `error` result rather than a missing file.

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

export function loadCatalogue() {
  return JSON.parse(readFileSync(join(root, 'checks/catalogue.json'), 'utf8'))
}

/**
 * The checks this runner reports: tier 1 and up. Tier-0 checks are evaluated by
 * P4A in the submit request (#1366) and stored on the same run, so a runner
 * payload never carries them and P4A rejects one that does.
 */
export const runnerChecks = (catalogue) => catalogue.checks.filter((c) => c.tier >= 1)

/**
 * Checks that run in their own job (docker-integration: the pdk-test integration tests, #1379,
 * and the Flex simulation, #1380), so the build job writes them as skipped and the merge
 * (scripts/merge-results.mjs) replaces them.
 */
export const DOCKER_CHECK_IDS = Object.freeze(['tier1.docker-integration', 'tier2.flex-simulation'])
const RUNS_ELSEWHERE = { status: 'skipped', message: 'Runs in the docker-integration job (#1379, #1380).' }

const placeholder = (c) => ({
  status: 'skipped',
  message: `${c.check_id} is not implemented in this runner yet.`,
})

/**
 * One payload covering every catalogue check. `outcomes` maps check_id to
 * { status, message, details? }; checks without an outcome are skipped.
 */
export function buildPayload(outcomes = {}, catalogue = loadCatalogue()) {
  return {
    engine_version: catalogue.engine_version,
    results: runnerChecks(catalogue).map((c) => {
      const o = outcomes[c.check_id] ?? placeholder(c)
      return {
        check_id: c.check_id,
        check_version: c.check_version,
        status: o.status,
        severity: c.severity,
        message: o.message,
        ...(o.details ? { details: o.details } : {}),
      }
    }),
  }
}

export const buildPlaceholderPayload = (catalogue = loadCatalogue()) => buildPayload({}, catalogue)

/** Run every implemented check from the workflow's environment. */
export async function runChecks(env = process.env) {
  // Imported here so that loading this module (report.mjs does, in a job
  // with no node_modules) never pulls in the build check's dependencies.
  const { runBuildCheck } = await import('./build-check.mjs')
  const { CRATE_CHECK_IDS, runCrateChecks } = await import('./crate-checks.mjs')
  // Crate checks need a built checkout. Without one they are skipped, not run.
  let crateOutcomes
  const build = await runBuildCheck(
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
      logPath: env.BUILD_LOG_PATH ?? 'build-log/build.log',
      workRoot: env.RUNNER_TEMP,
      onBuilt: async (ctx) => {
        try {
          crateOutcomes = await runCrateChecks(ctx)
        } catch (err) {
          crateOutcomes = Object.fromEntries(
            CRATE_CHECK_IDS.map((id) => [id, { status: 'error', message: `The check runner crashed: ${err?.message ?? err}` }]),
          )
        }
      },
    },
  )
  const notRun = { status: 'skipped', message: 'Not run, because tier1.build did not pass.' }
  const others = crateOutcomes ?? Object.fromEntries(CRATE_CHECK_IDS.map((id) => [id, notRun]))
  const elsewhere = Object.fromEntries(DOCKER_CHECK_IDS.map((id) => [id, RUNS_ELSEWHERE]))
  return buildPayload({ 'tier1.build': build, ...others, ...elsewhere })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = process.argv[2] ?? 'results.json'
  let payload
  try {
    payload = await runChecks()
  } catch (err) {
    console.log(`::error::checks crashed: ${err?.message ?? err}`)
    const catalogue = loadCatalogue()
    payload = buildPayload(
      Object.fromEntries(
        runnerChecks(catalogue).map((c) => [c.check_id, { status: 'error', message: 'The check runner crashed.' }]),
      ),
      catalogue,
    )
  }
  writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`)
  for (const r of payload.results) console.log(`${r.check_id}: ${r.status} - ${r.message}`)
}
