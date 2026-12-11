import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_CREATES,
  buildBody,
  buildTitle,
  fenced,
  indexExisting,
  markerFor,
  parseResults,
  runFromEnv,
  sanitize,
  sourceUrlFor,
  syncIssues,
  validateInputs,
} from '../scripts/check-issues.mjs'
import { closeSubmissionIssues, runFromEnv as runClose } from '../scripts/close-check-issues.mjs'
import { createGithub, GithubError } from '../scripts/github-issues.mjs'

const SUB = '11111111-2222-4333-8444-555555555555'
const OTHER_SUB = '99999999-2222-4333-8444-555555555555'
const RUN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const SHA = 'a'.repeat(40)
const ctx = { runId: RUN, commitSha: SHA, sourceUrl: `https://github.com/acme/policy/tree/${SHA}` }

const catalogue = {
  checks: [
    { check_id: 'tier1.build', check_version: '1.0.0', severity: 'blocker' },
    { check_id: 'tier1.fmt', check_version: '1.0.0', severity: 'minor' },
  ],
}

const result = (check_id, status, extra = {}) => ({
  check_id,
  check_version: '1.0.0',
  status,
  severity: 'info', // ignored: severity always comes from the catalogue
  message: `${check_id} ${status}`,
  ...extra,
})

/** In-memory stand-in for the GitHub client. */
function fakeGithub({ failOn = new Set() } = {}) {
  const calls = []
  let next = 100
  const url = (n) => `https://github.com/P4A-Policies-for-Agents/policy-checks/issues/${n}`
  return {
    calls,
    async createIssue(title, body) {
      calls.push(['create', title, body])
      if (failOn.has('create')) throw new GithubError('POST', '/issues', 500)
      next += 1
      return { number: next, html_url: url(next) }
    },
    async updateIssue(number, title, body) {
      calls.push(['update', number, title, body])
      if (failOn.has('update')) throw new GithubError('PATCH', `/issues/${number}`, 500)
      return { number, html_url: url(number) }
    },
    async closeIssue(number, comment, stateReason) {
      calls.push(['close', number, comment, stateReason])
      if (failOn.has('close')) throw new GithubError('PATCH', `/issues/${number}`, 500)
      return { number }
    },
  }
}

const existingIssue = (number, submissionId, checkId) => ({
  number,
  body: `${markerFor(submissionId, checkId)}\n\nold body`,
})

describe('sanitize', () => {
  it('neutralises mentions, issue references and comment markers', () => {
    const out = sanitize('ping @octocat about #12 <!-- p4a-check: x --> done', 200)
    assert.doesNotMatch(out, /@octocat/)
    assert.doesNotMatch(out, /#12/)
    assert.doesNotMatch(out, /<!--|-->/)
    assert.match(out, /done$/)
  })

  it('drops control characters and caps the length', () => {
    const out = sanitize(`a\u0000b\u0007c${'x'.repeat(50)}`, 10)
    assert.equal(out.length, 10)
    assert.ok(out.startsWith('abc'))
    assert.ok(out.endsWith('…'))
  })
})

describe('fenced', () => {
  it('uses a fence longer than any backtick run in the text', () => {
    const out = fenced('a ```` b')
    assert.ok(out.startsWith('`````text\n'))
    assert.ok(out.endsWith('\n`````'))
  })
})

describe('buildTitle and buildBody', () => {
  it('titles with the check id and the first line of the message', () => {
    assert.equal(buildTitle('tier1.build', 'make build failed\nmore'), '[tier1.build] make build failed')
  })

  it('carries exactly one hidden key, and a forged key in the message cannot add another', () => {
    const body = buildBody({
      submissionId: SUB,
      checkId: 'tier1.build',
      checkVersion: '1.0.0',
      severity: 'blocker',
      message: `boom ${markerFor(OTHER_SUB, 'tier1.build')}`,
      details: { locations: [{ path: 'src/lib.rs', line: 4 }], log_excerpt: 'error[E0432]' },
      ctx,
    })
    assert.equal([...body.matchAll(/<!-- p4a-check:/g)].length, 1)
    assert.ok(body.startsWith(markerFor(SUB, 'tier1.build')))
    assert.match(body, /- `src\/lib\.rs:4`/)
    assert.match(body, /error\[E0432\]/)
    assert.match(body, new RegExp(ctx.sourceUrl.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')))
  })

  it('drops malformed locations', () => {
    const body = buildBody({
      submissionId: SUB,
      checkId: 'tier1.build',
      checkVersion: '1.0.0',
      severity: 'blocker',
      message: 'x',
      details: { locations: [null, { path: '' }, { path: 42 }, { path: 'ok.rs', line: -1 }] },
      ctx,
    })
    assert.match(body, /- `ok\.rs`$/m)
    assert.equal([...body.matchAll(/^- `/gm)].length, 1)
  })
})

describe('indexExisting', () => {
  it('keys issues of one submission by check and ignores the rest', () => {
    const map = indexExisting(
      [
        existingIssue(7, SUB, 'tier1.build'),
        existingIssue(3, SUB, 'tier1.build'),
        existingIssue(5, OTHER_SUB, 'tier1.build'),
        { number: 9, body: null },
      ],
      SUB,
    )
    assert.deepEqual([...map.keys()], ['tier1.build'])
    assert.deepEqual(
      map.get('tier1.build').map((i) => i.number),
      [3, 7],
    )
  })
})

describe('syncIssues', () => {
  it('opens an issue for a new failure and links it in the results', async () => {
    const github = fakeGithub()
    const raw = { results: [result('tier1.build', 'fail')] }
    const { notes } = await syncIssues({ raw, catalogue, github, existing: [], submissionId: SUB, ctx })
    assert.deepEqual(notes, [])
    assert.equal(github.calls[0][0], 'create')
    assert.match(github.calls[0][2], /Severity: blocker/)
    assert.equal(raw.results[0].issue_url, 'https://github.com/P4A-Policies-for-Agents/policy-checks/issues/101')
  })

  it('updates the oldest open issue instead of opening a duplicate', async () => {
    const github = fakeGithub()
    const raw = { results: [result('tier1.build', 'fail')] }
    const existing = [existingIssue(8, SUB, 'tier1.build'), existingIssue(4, SUB, 'tier1.build')]
    await syncIssues({ raw, catalogue, github, existing, submissionId: SUB, ctx })
    assert.deepEqual(
      github.calls.map((c) => [c[0], c[1]]),
      [['update', 4]],
    )
    assert.match(raw.results[0].issue_url, /\/issues\/4$/)
  })

  it('does not reuse another submission\'s issue', async () => {
    const github = fakeGithub()
    const raw = { results: [result('tier1.build', 'fail')] }
    await syncIssues({
      raw,
      catalogue,
      github,
      existing: [existingIssue(8, OTHER_SUB, 'tier1.build')],
      submissionId: SUB,
      ctx,
    })
    assert.equal(github.calls[0][0], 'create')
  })

  it('closes every open issue for a check that now passes', async () => {
    const github = fakeGithub()
    const raw = { results: [result('tier1.build', 'pass')] }
    const existing = [existingIssue(8, SUB, 'tier1.build'), existingIssue(4, SUB, 'tier1.build')]
    await syncIssues({ raw, catalogue, github, existing, submissionId: SUB, ctx })
    assert.deepEqual(
      github.calls.map((c) => [c[0], c[1]]),
      [
        ['close', 4],
        ['close', 8],
      ],
    )
    assert.equal(raw.results[0].issue_url, undefined)
  })

  it('leaves issues alone on warn, error and skipped, and ignores unknown checks', async () => {
    const github = fakeGithub()
    const raw = {
      results: [
        result('tier1.build', 'error'),
        result('tier1.fmt', 'warn'),
        result('tier1.fmt', 'skipped'),
        result('tier9.unknown', 'fail'),
        result('tier1.build', 'bogus'),
      ],
    }
    const existing = [existingIssue(4, SUB, 'tier1.build')]
    await syncIssues({ raw, catalogue, github, existing, submissionId: SUB, ctx })
    assert.deepEqual(github.calls, [])
  })

  it('caps the number of new issues per run', async () => {
    const big = {
      checks: Array.from({ length: MAX_CREATES + 3 }, (_, i) => ({
        check_id: `tier1.c${i}`,
        check_version: '1.0.0',
        severity: 'minor',
      })),
    }
    const github = fakeGithub()
    const raw = { results: big.checks.map((c) => result(c.check_id, 'fail')) }
    const { notes } = await syncIssues({ raw, catalogue: big, github, existing: [], submissionId: SUB, ctx })
    assert.equal(github.calls.filter((c) => c[0] === 'create').length, MAX_CREATES)
    assert.equal(notes.length, 3)
    assert.equal(raw.results.filter((r) => r.issue_url).length, MAX_CREATES)
  })

  it('a failed write is a note, not a crash, and leaves the result unlinked', async () => {
    const github = fakeGithub({ failOn: new Set(['create']) })
    const raw = { results: [result('tier1.build', 'fail')] }
    const { notes } = await syncIssues({ raw, catalogue, github, existing: [], submissionId: SUB, ctx })
    assert.equal(notes.length, 1)
    assert.match(notes[0], /could not write the issue/)
    assert.equal(raw.results[0].issue_url, undefined)
  })
})

describe('parseResults', () => {
  it('accepts a results document and rejects anything else', () => {
    assert.deepEqual(parseResults('{"results":[]}'), { results: [] })
    assert.equal(parseResults('{"results":{}}'), null)
    assert.equal(parseResults('not json'), null)
    assert.equal(parseResults(''), null)
  })
})

const goodEnv = (dir) => ({
  RESULTS_IN: join(dir, 'in.json'),
  RESULTS_OUT: join(dir, 'out.json'),
  SUBMISSION_ID: SUB,
  RUN_ID: RUN,
  COMMIT_SHA: SHA,
  REPO_URL: 'https://github.com/acme/policy',
  SUB_PATH: 'policies/foo',
  GITHUB_REPOSITORY: 'P4A-Policies-for-Agents/policy-checks',
  GITHUB_TOKEN: 'token',
})

describe('validateInputs', () => {
  it('accepts a well-formed environment', () => {
    assert.deepEqual(validateInputs(goodEnv('/tmp')), [])
  })

  it('rejects a missing or malformed submission id', () => {
    assert.ok(validateInputs({ ...goodEnv('/tmp'), SUBMISSION_ID: '' }).length > 0)
    assert.ok(validateInputs({ ...goodEnv('/tmp'), SUBMISSION_ID: 'nope' }).length > 0)
  })

  it('rejects a non-GitHub repo url', () => {
    assert.ok(validateInputs({ ...goodEnv('/tmp'), REPO_URL: 'https://example.com/acme/policy' }).length > 0)
  })
})

describe('sourceUrlFor', () => {
  it('points at the checked commit, with the sub-path when there is one', () => {
    assert.equal(
      sourceUrlFor({ repoUrl: 'https://github.com/acme/policy/', commitSha: SHA, subPath: 'a/b' }),
      `https://github.com/acme/policy/tree/${SHA}/a/b`,
    )
    assert.equal(
      sourceUrlFor({ repoUrl: 'https://github.com/acme/policy', commitSha: SHA, subPath: '' }),
      `https://github.com/acme/policy/tree/${SHA}`,
    )
  })
})

/** fetch stand-in that answers the GitHub REST calls the client makes. */
function fakeFetch({ listStatus = 200, issues = [] } = {}) {
  const calls = []
  const impl = async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search
    calls.push([init.method, path, init.body ? JSON.parse(init.body) : undefined, init.headers])
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body })
    if (init.method === 'POST' && path.endsWith('/labels')) return json(422, {})
    if (init.method === 'GET') return listStatus === 200 ? json(200, issues) : json(listStatus, {})
    if (init.method === 'POST' && path.endsWith('/issues'))
      return json(201, { number: 1, html_url: 'https://github.com/P4A-Policies-for-Agents/policy-checks/issues/1' })
    return json(200, {})
  }
  return { impl, calls }
}

describe('runFromEnv', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'check-issues-'))

  it('writes the linked results and calls only the workflow repo with the job token', async () => {
    const dir = tmp()
    const env = goodEnv(dir)
    writeFileSync(env.RESULTS_IN, JSON.stringify({ engine_version: '0.1.0', results: [result('tier1.build', 'fail')] }))
    const { impl, calls } = fakeFetch()
    const code = await runFromEnv(env, { fetchImpl: impl, log: () => {} })
    assert.equal(code, 0)
    const out = JSON.parse(readFileSync(env.RESULTS_OUT, 'utf8'))
    assert.equal(out.results[0].issue_url, 'https://github.com/P4A-Policies-for-Agents/policy-checks/issues/1')
    for (const [, path, , headers] of calls) {
      assert.ok(path.startsWith('/repos/P4A-Policies-for-Agents/policy-checks/'), path)
      assert.equal(headers.Authorization, 'Bearer token')
    }
  })

  it('writes the results unlinked when the open issues cannot be listed', async () => {
    const dir = tmp()
    const env = goodEnv(dir)
    writeFileSync(env.RESULTS_IN, JSON.stringify({ results: [result('tier1.build', 'fail')] }))
    const { impl, calls } = fakeFetch({ listStatus: 500 })
    const code = await runFromEnv(env, { fetchImpl: impl, log: () => {} })
    assert.equal(code, 0)
    assert.equal(JSON.parse(readFileSync(env.RESULTS_OUT, 'utf8')).results[0].issue_url, undefined)
    assert.ok(!calls.some(([m, p]) => m === 'POST' && p.endsWith('/issues')))
  })

  it('writes nothing when there is no results file', async () => {
    const dir = tmp()
    const env = goodEnv(dir)
    const code = await runFromEnv(env, { fetchImpl: fakeFetch().impl, log: () => {} })
    assert.equal(code, 0)
    assert.throws(() => readFileSync(env.RESULTS_OUT))
  })

  it('exits 1 on bad inputs without calling GitHub', async () => {
    const { impl, calls } = fakeFetch()
    const code = await runFromEnv({ ...goodEnv(tmp()), RUN_ID: 'x' }, { fetchImpl: impl, log: () => {} })
    assert.equal(code, 1)
    assert.deepEqual(calls, [])
  })
})

describe('createGithub', () => {
  it('accepts an existing label and pages the open issue list, skipping pull requests', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, body: '' }))
    const page2 = [{ number: 500, body: '' }, { number: 501, body: '', pull_request: {} }]
    const seen = []
    const github = createGithub({
      repo: 'o/r',
      token: 't',
      fetchImpl: async (url, init) => {
        seen.push(url)
        if (init.method === 'POST') return { ok: false, status: 422, json: async () => ({}) }
        const page = new URL(url).searchParams.get('page')
        return { ok: true, status: 200, json: async () => (page === '1' ? page1 : page2) }
      },
    })
    await github.ensureLabel()
    const issues = await github.listOpenIssues()
    assert.equal(issues.length, 101)
    assert.equal(seen.filter((u) => u.includes('/issues?')).length, 2)
  })

  it('throws a GithubError on any other failure', async () => {
    const github = createGithub({
      repo: 'o/r',
      token: 't',
      fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
    })
    await assert.rejects(github.ensureLabel(), GithubError)
  })
})

describe('closeSubmissionIssues', () => {
  it('closes only the submission\'s issues, as not planned', async () => {
    const github = fakeGithub()
    github.listOpenIssues = async () => [
      existingIssue(4, SUB, 'tier1.build'),
      existingIssue(5, SUB, 'tier1.fmt'),
      existingIssue(6, OTHER_SUB, 'tier1.build'),
    ]
    const out = await closeSubmissionIssues({ github, submissionId: SUB, reason: 'rejected' })
    assert.deepEqual(out, { closed: 2, failed: 0, matched: 2 })
    assert.deepEqual(
      github.calls.map((c) => [c[0], c[1], c[3]]),
      [
        ['close', 4, 'not_planned'],
        ['close', 5, 'not_planned'],
      ],
    )
    assert.match(github.calls[0][2], /was rejected/)
  })

  it('counts failures', async () => {
    const github = fakeGithub({ failOn: new Set(['close']) })
    github.listOpenIssues = async () => [existingIssue(4, SUB, 'tier1.build')]
    assert.deepEqual(await closeSubmissionIssues({ github, submissionId: SUB, reason: 'withdrawn' }), {
      closed: 0,
      failed: 1,
      matched: 1,
    })
  })
})

describe('close runFromEnv', () => {
  const env = {
    SUBMISSION_ID: SUB,
    REASON: 'withdrawn',
    GITHUB_REPOSITORY: 'P4A-Policies-for-Agents/policy-checks',
    GITHUB_TOKEN: 'token',
  }

  it('rejects a bad reason or submission id without calling GitHub', async () => {
    for (const bad of [{ REASON: 'deleted' }, { SUBMISSION_ID: 'x' }]) {
      const { impl, calls } = fakeFetch()
      assert.equal(await runClose({ ...env, ...bad }, { fetchImpl: impl, log: () => {} }), 1)
      assert.deepEqual(calls, [])
    }
  })

  it('exits 0 after closing the matching issues', async () => {
    const { impl, calls } = fakeFetch({ issues: [existingIssue(4, SUB, 'tier1.build')] })
    assert.equal(await runClose(env, { fetchImpl: impl, log: () => {} }), 0)
    const patch = calls.find(([m]) => m === 'PATCH')
    assert.deepEqual(patch[2], { state: 'closed', state_reason: 'not_planned' })
  })

  it('exits 1 when the list fails', async () => {
    const { impl } = fakeFetch({ listStatus: 500 })
    assert.equal(await runClose(env, { fetchImpl: impl, log: () => {} }), 1)
  })
})
