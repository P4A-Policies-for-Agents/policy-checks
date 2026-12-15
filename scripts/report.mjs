// Reports a run's results to P4A (#1373). The only step that holds an OIDC
// token. No dependencies.
//
//   node scripts/report.mjs <results.json>
//
// Env: RUN_ID, CALLBACK_URL (validated by scripts/request.mjs before anything
// is sent), ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN
// (provided by GitHub when the job has id-token: write).
//
// The results file is treated as untrusted: it is only forwarded, never
// interpreted, and P4A validates it. A missing, oversized or unparseable file
// is reported as an `error` result for every check the runner reports (tier 1
// and up), which P4A never treats as a failure of the submission.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { loadCatalogue, runnerChecks } from './run-checks.mjs'
import { validateCallback } from './request.mjs'

export const MAX_RESULTS_BYTES = 200 * 1024
const ATTEMPTS = 3
const REQUEST_TIMEOUT_MS = 20_000

export function errorPayload(catalogue, message) {
  return {
    engine_version: catalogue.engine_version,
    results: runnerChecks(catalogue).map((c) => ({
      check_id: c.check_id,
      check_version: c.check_version,
      status: 'error',
      severity: c.severity,
      message,
    })),
  }
}

/** Returns the JSON text to send. Never throws. */
export function resolveBody(path, catalogue = loadCatalogue()) {
  const missing = 'The checks job did not produce a result.'
  try {
    if (!path || !existsSync(path)) return JSON.stringify(errorPayload(catalogue, missing))
    if (statSync(path).size > MAX_RESULTS_BYTES) {
      return JSON.stringify(errorPayload(catalogue, 'The checks job produced an oversized result.'))
    }
    const text = readFileSync(path, 'utf8')
    JSON.parse(text)
    return text
  } catch {
    return JSON.stringify(errorPayload(catalogue, missing))
  }
}

/**
 * Ids of the checks that ended `fail` in the JSON text sent to P4A. Only `fail`
 * counts: `error` means the harness reached no verdict and `skipped` means the
 * check did not apply. Never throws.
 */
export function failedCheckIds(body) {
  try {
    const results = JSON.parse(body)?.results
    if (!Array.isArray(results)) return []
    return results.filter((r) => r?.status === 'fail').map((r) => String(r.check_id))
  } catch {
    return []
  }
}

export async function requestOidcToken({ env, fetchImpl = fetch }) {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (!url || !bearer) throw new Error('no OIDC token available (id-token: write missing?)')
  const audience = encodeURIComponent(`p4a:${env.RUN_ID}`)
  const res = await fetchImpl(`${url}&audience=${audience}`, {
    headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`OIDC token request failed (${res.status})`)
  const body = await res.json()
  if (!body || typeof body.value !== 'string') throw new Error('OIDC token response had no value')
  return body.value
}

export async function report({ env, resultsPath, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  // The commit was already checked by validate-request; only the callback matters here.
  const problems = validateCallback({ run_id: env.RUN_ID, callback_url: env.CALLBACK_URL })
  if (problems.length > 0) throw new Error(`refusing to report: ${problems.join('; ')}`)

  const body = resolveBody(resultsPath)
  const token = await requestOidcToken({ env, fetchImpl })
  console.log(`::add-mask::${token}`)

  let lastStatus = 0
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const res = await fetchImpl(env.CALLBACK_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      lastStatus = res.status
      if (res.ok) return { status: res.status, attempts: attempt, failed: failedCheckIds(body) }
      // 4xx is final (401 bad token, 409 already reported, 422 rejected).
      if (res.status < 500) break
    } catch {
      lastStatus = 0
    }
    if (attempt < ATTEMPTS) await sleep(2000 * attempt)
  }
  throw new Error(`P4A did not accept the report (last status ${lastStatus})`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { status, attempts, failed } = await report({
      env: process.env,
      resultsPath: process.argv[2],
    })
    console.log(`Reported to P4A (${status}, attempt ${attempts}).`)
    // The results are already with P4A, so a red run only tells people looking
    // at the Actions list that the policy failed a check (#12).
    if (failed.length > 0) {
      console.log(`::error::Policy failed ${failed.length} check(s): ${failed.join(', ')}`)
      process.exit(1)
    }
  } catch (err) {
    console.log(`::error::${err instanceof Error ? err.message : 'report failed'}`)
    process.exit(1)
  }
}
