// Closes every open check issue of one submission (P4A #1358). Dispatched by
// P4A when a submission is rejected or withdrawn, through the
// `close-check-issues.yml` workflow. Trusted code, `issues: write`, the job's
// own GITHUB_TOKEN only.
//
//   SUBMISSION_ID=<uuid> REASON=rejected|withdrawn node scripts/close-check-issues.mjs

import { pathToFileURL } from 'node:url'
import { createGithub } from './github-issues.mjs'
import { indexExisting } from './check-issues.mjs'
import { RUN_ID_RE } from './request.mjs'

export const MAX_CLOSES = 200
export const REASONS = Object.freeze(['rejected', 'withdrawn'])

/**
 * Closes the open issues of `submissionId`. Returns { closed, failed, matched }.
 * Issues are matched on the hidden key, so no other issue is touched.
 */
export async function closeSubmissionIssues({ github, submissionId, reason }) {
  const issues = await github.listOpenIssues()
  const matching = [...indexExisting(issues, submissionId).values()].flat()
  let closed = 0
  let failed = 0
  for (const issue of matching.slice(0, MAX_CLOSES)) {
    try {
      await github.closeIssue(
        issue.number,
        `The submission was ${reason}, so this check issue is closed.`,
        'not_planned',
      )
      closed += 1
    } catch {
      failed += 1
    }
  }
  return { closed, failed, matched: matching.length }
}

export async function runFromEnv(env, { fetchImpl, log = console.log } = {}) {
  const problems = []
  if (typeof env.SUBMISSION_ID !== 'string' || !RUN_ID_RE.test(env.SUBMISSION_ID)) {
    problems.push('SUBMISSION_ID must be a lowercase UUID')
  }
  if (!REASONS.includes(env.REASON)) problems.push(`REASON must be one of ${REASONS.join(', ')}`)
  if (!env.GITHUB_REPOSITORY) problems.push('GITHUB_REPOSITORY is not set')
  if (!env.GITHUB_TOKEN) problems.push('GITHUB_TOKEN is not set')
  if (problems.length > 0) {
    log(`::error::${problems.join('; ')}`)
    return 1
  }
  const github = createGithub({ repo: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, fetchImpl })
  try {
    const { closed, failed, matched } = await closeSubmissionIssues({
      github,
      submissionId: env.SUBMISSION_ID,
      reason: env.REASON,
    })
    log(`Closed ${closed} of ${matched} open check issue(s) for the submission.`)
    if (failed > 0) {
      log(`::error::${failed} check issue(s) could not be closed.`)
      return 1
    }
    return 0
  } catch (err) {
    log(`::error::Could not list check issues (${err?.message ?? 'unknown error'}).`)
    return 1
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runFromEnv(process.env).then((code) => process.exit(code))
}
