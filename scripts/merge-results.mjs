// Folds the docker-integration job's result into the build job's results (#1379).
//
//   node scripts/merge-results.mjs <results.json> <docker-results.json>
//
// Rewrites <results.json> in place, so the issues and report steps read one file
// as before. The build job's file holds the Docker checks as `skipped` placeholders.
// Those are replaced by the Docker job's results. A missing or unreadable Docker
// result is an `error`, never a pass or a skip, and a missing build result
// becomes the same error payload report.mjs sends. Never throws.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { errorPayload } from './report.mjs'
import { DOCKER_CHECK_IDS, loadCatalogue } from './run-checks.mjs'

const STATUSES = new Set(['pass', 'fail', 'warn', 'error', 'skipped'])
const MISSING = 'The Docker integration job did not produce a result.'

function readJson(path) {
  try {
    if (!path || !existsSync(path)) return undefined
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** The result the Docker job reported for `checkId`, or an error when it reported none usable. */
function dockerResult(extra, checkId, catalogue) {
  const found = Array.isArray(extra?.results) ? extra.results.find((r) => r?.check_id === checkId) : undefined
  const def = catalogue.checks.find((c) => c.check_id === checkId)
  if (!found || !STATUSES.has(found.status) || typeof found.message !== 'string') {
    return { check_id: checkId, check_version: def.check_version, status: 'error', severity: def.severity, message: MISSING }
  }
  return {
    check_id: checkId,
    check_version: def.check_version,
    status: found.status,
    severity: def.severity,
    message: found.message,
    ...(found.details ? { details: found.details } : {}),
  }
}

/** The merged payload. Never throws. */
export function mergeResults(base, extra, catalogue = loadCatalogue()) {
  const payload =
    base && Array.isArray(base.results) ? base : errorPayload(catalogue, 'The checks job did not produce a result.')
  const replacements = new Map(DOCKER_CHECK_IDS.map((id) => [id, dockerResult(extra, id, catalogue)]))
  const kept = payload.results.filter((r) => !replacements.has(r?.check_id))
  const docker = [...replacements.values()]
  return { ...payload, results: [...kept, ...docker] }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [resultsPath, dockerPath] = process.argv.slice(2)
  const catalogue = loadCatalogue()
  const merged = mergeResults(readJson(resultsPath), readJson(dockerPath), catalogue)
  writeFileSync(resultsPath, `${JSON.stringify(merged, null, 2)}\n`)
  for (const id of DOCKER_CHECK_IDS) {
    const r = merged.results.find((x) => x.check_id === id)
    console.log(`${id}: ${r?.status} - ${r?.message}`)
  }
}
