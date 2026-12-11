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

/**
 * Problems with the submission id (empty = acceptable). Optional: '' means the
 * run has no submission, so no check issues are written for it.
 */
export function validateSubmission({ submission_id = '' }) {
  if (submission_id === '') return []
  if (typeof submission_id !== 'string' || !RUN_ID_RE.test(submission_id)) {
    return ['submission_id must be a lowercase UUID or empty']
  }
  return []
}

// Hosts a policy may be cloned from. The build check only builds GitHub
// repositories for now (others report skipped); the allowlist is wider so a
// later check can cover them without a contract change.
export const REPO_HOST_ALLOWLIST = Object.freeze(['github.com', 'gitlab.com', 'bitbucket.org'])
export const PROJECT_TYPES = Object.freeze(['', 'unified', 'split'])

const SEGMENT_RE = /^[A-Za-z0-9._-]+$/

/** A path segment safe to join onto a checkout: no separators, no traversal. */
const safeSegment = (s) => SEGMENT_RE.test(s) && s !== '.' && s !== '..'

/**
 * Problems with the policy's repository coordinates (empty = acceptable).
 * repo_url is https://<allowlisted host>/<owner>/<repo>, with no credentials,
 * port, query or fragment. sub_path is '' or a relative path of safe segments.
 */
export function validateRepo({ repo_url, sub_path = '', project_type = '' }) {
  const problems = []
  if (typeof repo_url !== 'string' || repo_url.length === 0) {
    problems.push('repo_url is required')
  } else {
    let url = null
    try {
      url = new URL(repo_url)
    } catch {
      problems.push('repo_url is not a valid URL')
    }
    if (url) {
      const pathSegments = url.pathname.replace(/^\/|\/$/g, '').split('/')
      if (url.protocol !== 'https:') problems.push('repo_url must be https')
      if (!REPO_HOST_ALLOWLIST.includes(url.hostname)) problems.push('repo_url host is not allowed')
      if (url.username || url.password || url.port) problems.push('repo_url must not carry credentials or a port')
      if (url.search || url.hash || repo_url.includes('?') || repo_url.includes('#')) {
        problems.push('repo_url must not carry a query or fragment')
      }
      if (pathSegments.length !== 2 || !pathSegments.every(safeSegment)) {
        problems.push('repo_url path must be /<owner>/<repo>')
      }
    }
  }
  if (typeof sub_path !== 'string') {
    problems.push('sub_path must be a string')
  } else if (sub_path !== '') {
    const segments = sub_path.split('/')
    if (sub_path.length > 200 || sub_path.startsWith('/') || !segments.every(safeSegment)) {
      problems.push('sub_path must be a relative path of plain segments')
    }
  }
  if (!PROJECT_TYPES.includes(project_type)) problems.push("project_type must be '', 'unified' or 'split'")
  return problems
}

/**
 * Problems with the implementation repository of a split-model policy
 * (empty = acceptable). All three values are optional: a dispatch without them
 * still validates, and the build check reports `skipped` for a split policy it
 * has no implementation for. When any is set, the repository follows the same
 * rules as `repo_url`, the commit must be a full SHA, and the policy must be
 * a split one.
 */
export function validateImplementation({
  project_type = '',
  implementation_repo_url = '',
  implementation_sub_path = '',
  implementation_commit_sha = '',
}) {
  const given = [implementation_repo_url, implementation_sub_path, implementation_commit_sha].some(
    (v) => v !== '' && v !== undefined,
  )
  if (!given) return []
  const problems = []
  if (project_type !== 'split') problems.push("implementation_* inputs are only valid when project_type is 'split'")
  if (implementation_repo_url === '') problems.push('implementation_repo_url is required when other implementation_* inputs are set')
  else {
    problems.push(
      ...validateRepo({ repo_url: implementation_repo_url, sub_path: implementation_sub_path, project_type })
        .map((p) => `implementation: ${p}`),
    )
  }
  if (typeof implementation_commit_sha !== 'string' || !SHA_RE.test(implementation_commit_sha)) {
    problems.push('implementation_commit_sha must be a full 40-character lowercase SHA')
  }
  return problems
}

// CLI for the workflow: reads the values from the environment (never
// interpolated into the shell script).
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = [
    ...validateRequest({
      commit_sha: process.env.COMMIT_SHA,
      run_id: process.env.RUN_ID,
      callback_url: process.env.CALLBACK_URL,
    }),
    ...validateSubmission({ submission_id: process.env.SUBMISSION_ID ?? '' }),
    ...validateRepo({
      repo_url: process.env.REPO_URL,
      sub_path: process.env.SUB_PATH ?? '',
      project_type: process.env.PROJECT_TYPE ?? '',
    }),
    ...validateImplementation({
      project_type: process.env.PROJECT_TYPE ?? '',
      implementation_repo_url: process.env.IMPLEMENTATION_REPO_URL ?? '',
      implementation_sub_path: process.env.IMPLEMENTATION_SUB_PATH ?? '',
      implementation_commit_sha: process.env.IMPLEMENTATION_COMMIT_SHA ?? '',
    }),
  ]
  for (const p of problems) console.log(`::error::${p}`)
  process.exit(problems.length === 0 ? 0 : 1)
}
