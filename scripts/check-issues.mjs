// Opens, updates and closes one GitHub issue per failing check (P4A #1358).
//
//   RESULTS_IN=<results.json> RESULTS_OUT=<linked.json> node scripts/check-issues.mjs
//
// Runs in the `issues` job: trusted code, `issues: write`, no id-token, no
// secrets beyond the job's own GITHUB_TOKEN. The results file is submitter
// influenced, so it is read as data only. Nothing from it is interpreted as
// code, every value that reaches an issue is sanitised, and the issue text is
// built here from fixed templates.
//
// Behaviour per result (severity always comes from the catalogue):
//   fail  -> open the issue for this submission and check, or update the open one.
//   pass  -> close any open issue for this submission and check.
//   other -> nothing. `warn` never gets an issue; `error` and `skipped` leave
//            existing issues as they are.
//
// Writes the results back with `issue_url` set on every fail result that has
// an issue, so `report` forwards the links to P4A in the first callback. It
// never fails the run: on any problem it writes what it can and exits 0.

import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createGithub } from './github-issues.mjs'
import { loadCatalogue } from './run-checks.mjs'
import { RUN_ID_RE, SHA_RE, validateRepo, validateSubmission } from './request.mjs'

export const MAX_CREATES = 10
export const MAX_WRITES = 25
const TITLE_MAX = 100
const EXCERPT_MAX = 2000
const MESSAGE_MAX = 500
const LOCATIONS_MAX = 20
const STATUSES = new Set(['pass', 'fail', 'warn', 'error', 'skipped'])

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Prefix shared by every marker of one submission. */
export const submissionPrefix = (submissionId) => `<!-- p4a-check: submission=${submissionId} `

/** The hidden key that ties an issue to one submission and one check. */
export const markerFor = (submissionId, checkId) =>
  `${submissionPrefix(submissionId)}check=${checkId} -->`

/**
 * Makes submitter-influenced text safe for an issue: control characters out,
 * no comment markers (so nothing can forge or break the hidden key), no
 * @mentions, no #issue references, and a length cap that keeps the start.
 */
export function sanitize(text, max) {
  const cleaned = String(text ?? '')
    .replace(/\r/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/<!--|-->/g, '')
    .replace(/@/g, '@\u200B')
    .replace(/#(\d)/g, '#\u200B$1')
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned
}

/** A code fence longer than any backtick run inside the text, so the text cannot close it. */
export function fenced(text) {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}text\n${text}\n${fence}`
}

export function buildTitle(checkId, message) {
  const firstLine = String(message ?? '').split('\n')[0]
  return `[${checkId}] ${sanitize(firstLine, Math.max(20, TITLE_MAX - checkId.length - 3))}`
}

/** The structured details of a result, sanitised. Unknown shapes are dropped. */
export function describeDetails(details) {
  const locations = []
  if (details && Array.isArray(details.locations)) {
    for (const loc of details.locations.slice(0, LOCATIONS_MAX)) {
      if (!loc || typeof loc.path !== 'string' || loc.path.length === 0) continue
      const path = sanitize(loc.path, 300).replace(/`/g, '')
      const line = Number.isInteger(loc.line) && loc.line > 0 ? `:${loc.line}` : ''
      locations.push(`${path}${line}`)
    }
  }
  const logExcerpt =
    details && typeof details.log_excerpt === 'string'
      ? sanitize(details.log_excerpt.slice(-EXCERPT_MAX), EXCERPT_MAX)
      : ''
  return { locations, logExcerpt }
}

export function buildBody({ submissionId, checkId, checkVersion, severity, message, details, ctx }) {
  const { locations, logExcerpt } = describeDetails(details)
  const lines = [
    markerFor(submissionId, checkId),
    '',
    `Automated check \`${checkId}\` failed on this submission.`,
    '',
    `- Submission: \`${submissionId}\``,
    `- Source at the checked commit: ${ctx.sourceUrl}`,
    `- Commit: \`${ctx.commitSha}\``,
    `- Severity: ${severity}. Check version ${checkVersion}.`,
    '',
    '**Outcome**',
    sanitize(message, MESSAGE_MAX),
  ]
  if (locations.length > 0) lines.push('', '**Locations**', ...locations.map((l) => `- \`${l}\``))
  if (logExcerpt) lines.push('', '**Log excerpt**', fenced(logExcerpt))
  lines.push(
    '',
    'This issue is updated by each automated check run. It closes when a run passes, or when the submission is rejected or withdrawn.',
  )
  return lines.join('\n')
}

/** Open issues for one submission, keyed by check id. A check may have duplicates (oldest first). */
export function indexExisting(issues, submissionId) {
  const byCheck = new Map()
  const prefix = new RegExp(`${escapeRe(submissionPrefix(submissionId))}check=([a-z0-9.-]+) -->`)
  for (const issue of issues) {
    const match = typeof issue.body === 'string' ? issue.body.match(prefix) : null
    if (!match) continue
    const list = byCheck.get(match[1]) ?? []
    list.push(issue)
    byCheck.set(match[1], list)
  }
  for (const list of byCheck.values()) list.sort((a, b) => a.number - b.number)
  return byCheck
}

/**
 * Applies the sync. `github` is the client from github-issues.mjs (or a fake
 * in tests). Mutates and returns `raw` with issue_url set on fail results.
 */
export async function syncIssues({ raw, catalogue, github, existing, submissionId, ctx }) {
  const notes = []
  let creates = 0
  let writes = 0
  const byCheck = indexExisting(existing, submissionId)
  const catalogueById = new Map(catalogue.checks.map((c) => [c.check_id, c]))

  for (const result of raw.results) {
    const check = catalogueById.get(result?.check_id)
    if (!check || !STATUSES.has(result.status)) continue
    const open = byCheck.get(check.check_id) ?? []

    if (result.status === 'fail') {
      if (writes >= MAX_WRITES) {
        notes.push(`${check.check_id}: issue write cap reached, not written`)
        continue
      }
      const title = buildTitle(check.check_id, result.message)
      const body = buildBody({
        submissionId,
        checkId: check.check_id,
        checkVersion: check.check_version,
        severity: check.severity,
        message: result.message,
        details: result.details,
        ctx,
      })
      try {
        if (open.length > 0) {
          const issue = await github.updateIssue(open[0].number, title, body)
          writes += 1
          result.issue_url = issue.html_url
        } else {
          if (creates >= MAX_CREATES) {
            notes.push(`${check.check_id}: issue create cap reached, not opened`)
            continue
          }
          const issue = await github.createIssue(title, body)
          creates += 1
          writes += 1
          result.issue_url = issue.html_url
        }
      } catch (err) {
        notes.push(`${check.check_id}: could not write the issue (${err?.message ?? 'unknown error'})`)
      }
    } else if (result.status === 'pass') {
      for (const issue of open) {
        if (writes >= MAX_WRITES) {
          notes.push(`${check.check_id}: issue write cap reached, not closed`)
          break
        }
        try {
          await github.closeIssue(issue.number, `Passed in the latest automated check run (\`${ctx.runId}\`). Closing.`)
          writes += 1
        } catch (err) {
          notes.push(`${check.check_id}: could not close #${issue.number} (${err?.message ?? 'unknown error'})`)
        }
      }
    }
  }
  return { raw, notes }
}

/** Parses the results file. Null when it is not a results document. Never throws. */
export function parseResults(text) {
  try {
    const doc = JSON.parse(text)
    return doc && typeof doc === 'object' && Array.isArray(doc.results) ? doc : null
  } catch {
    return null
  }
}

/** Validates the inputs the job was given. Empty = acceptable. */
export function validateInputs(env) {
  const problems = [...validateSubmission({ submission_id: env.SUBMISSION_ID })]
  if (!env.SUBMISSION_ID) problems.push('submission_id is required for check issues')
  if (typeof env.RUN_ID !== 'string' || !RUN_ID_RE.test(env.RUN_ID)) problems.push('run_id must be a lowercase UUID')
  if (typeof env.COMMIT_SHA !== 'string' || !SHA_RE.test(env.COMMIT_SHA)) problems.push('commit_sha must be a full SHA')
  problems.push(...validateRepo({ repo_url: env.REPO_URL, sub_path: env.SUB_PATH ?? '' }))
  if (!env.GITHUB_REPOSITORY) problems.push('GITHUB_REPOSITORY is not set')
  if (!env.GITHUB_TOKEN) problems.push('GITHUB_TOKEN is not set')
  return problems
}

export function sourceUrlFor({ repoUrl, commitSha, subPath }) {
  const base = repoUrl.replace(/\/+$/, '')
  return `${base}/tree/${commitSha}${subPath ? `/${subPath}` : ''}`
}

/** The whole job. Returns the exit code; never throws. */
export async function runFromEnv(env, { fetchImpl, log = console.log } = {}) {
  const problems = validateInputs(env)
  if (problems.length > 0) {
    log(`::error::${problems.join('; ')}`)
    return 1
  }
  const raw = parseResults(safeRead(env.RESULTS_IN))
  if (!raw) {
    log('::notice::No results to link to issues. Nothing written.')
    return 0
  }

  const github = createGithub({ repo: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, fetchImpl })
  let existing
  try {
    await github.ensureLabel()
    existing = await github.listOpenIssues()
  } catch (err) {
    // Without the open list a re-run could open duplicates, so no issue is written.
    // The results still go to P4A, just without links.
    log(`::warning::Could not list check issues (${err?.message ?? 'unknown error'}). No issues written.`)
    writeFileSync(env.RESULTS_OUT, `${JSON.stringify(raw, null, 2)}\n`)
    return 0
  }

  const { notes } = await syncIssues({
    raw,
    catalogue: loadCatalogue(),
    github,
    existing,
    submissionId: env.SUBMISSION_ID,
    ctx: {
      runId: env.RUN_ID,
      commitSha: env.COMMIT_SHA,
      sourceUrl: sourceUrlFor({ repoUrl: env.REPO_URL, commitSha: env.COMMIT_SHA, subPath: env.SUB_PATH ?? '' }),
    },
  })
  for (const note of notes) log(`::warning::${note}`)
  writeFileSync(env.RESULTS_OUT, `${JSON.stringify(raw, null, 2)}\n`)
  return 0
}

function safeRead(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runFromEnv(process.env).then((code) => process.exit(code))
}
