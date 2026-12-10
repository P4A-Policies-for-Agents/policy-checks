// Validation of the request a run is dispatched with. Used by check.yml (CLI
// below) and by scripts/report.mjs, so the bearer token is only ever sent to a
// URL that passed the same rules. No dependencies: both jobs run on the plain
// runner image.

import { pathToFileURL } from 'node:url'

export const SHA_RE = /^[0-9a-f]{40}$/
export const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Origins a run may report to. Mirrors CALLBACK_ORIGIN_ALLOWLIST in P4A
// (lib/policy-checks/config.ts); a change there needs the same change here.
// https only, no localhost: a run must never send its token to a dev machine.
export const CALLBACK_ORIGIN_ALLOWLIST = Object.freeze([
  'https://p4a.up.railway.app',
  'https://p4a-dev.up.railway.app',
  'https://www.p4a.dev',
  'https://www.p4a.ai',
  'https://p4a.ai',
])

export const callbackPathFor = (runId) => `/api/policy-checks/runs/${runId}/results`

/**
 * Problems with the run id and the callback URL (empty = acceptable).
 * The callback must be exactly `<allowlisted origin>/api/policy-checks/runs/<run_id>/results`:
 * no query, fragment, credentials or port, so nothing can steer the token elsewhere.
 * This is all the report step needs before it sends the bearer token.
 */
export function validateCallback({ run_id, callback_url }) {
  const problems = []
  if (typeof run_id !== 'string' || !RUN_ID_RE.test(run_id)) {
    problems.push('run_id must be a lowercase UUID')
  }
  if (typeof callback_url !== 'string' || callback_url.length === 0) {
    problems.push('callback_url is required')
    return problems
  }
  const origin = CALLBACK_ORIGIN_ALLOWLIST.find((o) => callback_url.startsWith(`${o}/`))
  if (!origin) {
    problems.push('callback_url origin is not on the allowlist')
  } else if (typeof run_id === 'string' && RUN_ID_RE.test(run_id)) {
    if (callback_url !== `${origin}${callbackPathFor(run_id)}`) {
      problems.push('callback_url path must be /api/policy-checks/runs/<run_id>/results')
    }
  }
  return problems
}

/** Everything the dispatch step checks: the commit as well as the callback. */
export function validateRequest({ commit_sha, run_id, callback_url }) {
  const problems = []
  if (typeof commit_sha !== 'string' || !SHA_RE.test(commit_sha)) {
    problems.push('commit_sha must be a full 40-character lowercase SHA')
  }
  return [...problems, ...validateCallback({ run_id, callback_url })]
}

// CLI for the workflow: reads COMMIT_SHA, RUN_ID, CALLBACK_URL from the
// environment (never interpolated into the shell script).
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = validateRequest({
    commit_sha: process.env.COMMIT_SHA,
    run_id: process.env.RUN_ID,
    callback_url: process.env.CALLBACK_URL,
  })
  for (const p of problems) console.log(`::error::${p}`)
  process.exit(problems.length === 0 ? 0 : 1)
}
