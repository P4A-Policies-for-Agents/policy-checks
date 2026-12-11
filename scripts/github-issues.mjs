// Minimal GitHub REST client for the check-result issues (#1358). Dependency-free
// and fetch-injectable, so tests never touch the network.
//
// Every call is scoped to the repository the workflow runs in and uses that
// job's built-in token. Nothing here can reach another repository, and no
// personal or App credential is ever read.

export const ISSUE_LABEL = 'policy-check'
export const ISSUE_LABEL_COLOUR = '8a7d5e'
const API = 'https://api.github.com'
const TIMEOUT_MS = 15_000
const PAGE_SIZE = 100
export const MAX_PAGES = 10

export class GithubError extends Error {
  constructor(method, path, status) {
    super(`GitHub ${method} ${path} failed (HTTP ${status})`)
    this.name = 'GithubError'
    this.status = status
  }
}

/**
 * Returns the operations the sync needs, bound to one repository. `repo` is
 * `owner/name`, `token` the job's GITHUB_TOKEN.
 */
export function createGithub({ repo, token, fetchImpl = fetch }) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
    'User-Agent': 'p4a-policy-checks',
  }

  async function call(method, path, body) {
    const res = await fetchImpl(`${API}/repos/${repo}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) throw new GithubError(method, path, res.status)
    return res.status === 204 ? null : res.json()
  }

  return {
    /** Creates the label if missing. An existing label (422) is fine. */
    async ensureLabel() {
      try {
        await call('POST', '/labels', {
          name: ISSUE_LABEL,
          color: ISSUE_LABEL_COLOUR,
          description: 'Opened by an automated policy check run (P4A #1358).',
        })
      } catch (err) {
        if (!(err instanceof GithubError && err.status === 422)) throw err
      }
    },

    /** Every open issue with the label (pull requests excluded), capped at MAX_PAGES pages. */
    async listOpenIssues() {
      const out = []
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const items = await call(
          'GET',
          `/issues?state=open&labels=${ISSUE_LABEL}&per_page=${PAGE_SIZE}&page=${page}`,
        )
        for (const item of items) if (!item.pull_request) out.push(item)
        if (items.length < PAGE_SIZE) break
      }
      return out
    },

    createIssue: (title, body) => call('POST', '/issues', { title, body, labels: [ISSUE_LABEL] }),

    updateIssue: (number, title, body) => call('PATCH', `/issues/${number}`, { title, body }),

    /** Comments, then closes. `stateReason` is `completed` (fixed) or `not_planned`. */
    async closeIssue(number, comment, stateReason = 'completed') {
      await call('POST', `/issues/${number}/comments`, { body: comment })
      return call('PATCH', `/issues/${number}`, { state: 'closed', state_reason: stateReason })
    },
  }
}
