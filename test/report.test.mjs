import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkPayload } from '../scripts/contract.mjs'
import { buildPlaceholderPayload, loadCatalogue, runnerChecks } from '../scripts/run-checks.mjs'
import {
  CALLBACK_ORIGIN_ALLOWLIST,
  callbackPathFor,
  validateRequest,
} from '../scripts/request.mjs'
import { MAX_RESULTS_BYTES, errorPayload, failedCheckIds, report, resolveBody } from '../scripts/report.mjs'

const RUN_ID = '3f2b1c9e-8a44-4d3e-9d0f-6a1b2c3d4e5f'
const SHA = 'a'.repeat(40)
const CALLBACK = `https://p4a.up.railway.app${callbackPathFor(RUN_ID)}`

const request = (over = {}) => ({ commit_sha: SHA, run_id: RUN_ID, callback_url: CALLBACK, ...over })

// Schema check plus: every runner check (tier 1+) appears exactly once and no tier-0 check does.
function assertPayload(payload, catalogue = loadCatalogue()) {
  assert.deepEqual(checkPayload(payload), [])
  const ids = payload.results.map((r) => r.check_id).sort()
  assert.deepEqual(ids, runnerChecks(catalogue).map((c) => c.check_id).sort())
  assert.ok(ids.every((id) => !id.startsWith('tier0.')))
}

describe('validateRequest', () => {
  it('accepts the dev origin www.p4a.dev', () => {
    const url = `https://www.p4a.dev${callbackPathFor(RUN_ID)}`
    assert.deepEqual(validateRequest(request({ callback_url: url })), [])
  })

  it('accepts every allowlisted origin with the exact path', () => {
    for (const origin of CALLBACK_ORIGIN_ALLOWLIST) {
      const url = `${origin}${callbackPathFor(RUN_ID)}`
      assert.deepEqual(validateRequest(request({ callback_url: url })), [])
    }
  })

  it('rejects anything that could steer the token elsewhere', () => {
    const bad = [
      `http://p4a.up.railway.app${callbackPathFor(RUN_ID)}`,
      `https://evil.example${callbackPathFor(RUN_ID)}`,
      `https://p4a.up.railway.app.evil.example${callbackPathFor(RUN_ID)}`,
      `https://p4a.up.railway.app@evil.example${callbackPathFor(RUN_ID)}`,
      `https://p4a.up.railway.app:8443${callbackPathFor(RUN_ID)}`,
      `https://localhost${callbackPathFor(RUN_ID)}`,
      `https://p4a.dev${callbackPathFor(RUN_ID)}`,
      `https://www.p4a.dev.evil.example${callbackPathFor(RUN_ID)}`,
      `https://www.p4a.dev@evil.example${callbackPathFor(RUN_ID)}`,
      `http://www.p4a.dev${callbackPathFor(RUN_ID)}`,
      `${CALLBACK}?x=1`,
      `${CALLBACK}#frag`,
      `${CALLBACK}/`,
      `https://p4a.up.railway.app/api/policy-checks/runs/${'b'.repeat(8)}-0000-4000-8000-000000000000/results`,
      'https://p4a.up.railway.app/other',
      '',
    ]
    for (const callback_url of bad) {
      assert.notDeepEqual(validateRequest(request({ callback_url })), [], callback_url)
    }
  })

  it('rejects a bad sha and a bad run id', () => {
    assert.equal(validateRequest(request({ commit_sha: 'main' })).length, 1)
    assert.ok(validateRequest(request({ run_id: 'nope' })).length >= 1)
    assert.ok(validateRequest(request({ commit_sha: SHA.toUpperCase() })).length >= 1)
  })
})

describe('placeholder results', () => {
  it('cover every runner check and satisfy the payload contract', () => {
    const payload = buildPlaceholderPayload()
    assertPayload(payload)
    assert.ok(payload.results.every((r) => r.status === 'skipped'))
  })
})

describe('resolveBody', () => {
  const dir = mkdtempSync(join(tmpdir(), 'report-'))

  it('forwards a parseable file unchanged', () => {
    const p = join(dir, 'ok.json')
    const text = JSON.stringify(buildPlaceholderPayload())
    writeFileSync(p, text)
    assert.equal(resolveBody(p), text)
  })

  it('turns a missing, oversized or corrupt file into error results, never fail', () => {
    const big = join(dir, 'big.json')
    writeFileSync(big, 'x'.repeat(MAX_RESULTS_BYTES + 1))
    const corrupt = join(dir, 'bad.json')
    writeFileSync(corrupt, '{nope')
    for (const p of [join(dir, 'missing.json'), big, corrupt, undefined]) {
      const body = JSON.parse(resolveBody(p))
      assertPayload(body)
      assert.ok(body.results.every((r) => r.status === 'error'))
    }
  })

  it('errorPayload follows the catalogue', () => {
    assertPayload(errorPayload(loadCatalogue(), 'boom'))
  })
})

describe('report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'report-send-'))
  const results = join(dir, 'results.json')
  writeFileSync(results, JSON.stringify(buildPlaceholderPayload()))

  const env = {
    RUN_ID,
    CALLBACK_URL: CALLBACK,
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example/oidc?x=1',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runtime-bearer',
  }

  function fakeFetch(callbackStatuses) {
    const calls = []
    const queue = [...callbackStatuses]
    const impl = async (url, init = {}) => {
      calls.push({ url, init })
      if (String(url).startsWith('https://token.example/')) {
        return new Response(JSON.stringify({ value: 'jwt.value.sig' }), { status: 200 })
      }
      return new Response('{}', { status: queue.shift() ?? 200 })
    }
    return { impl, calls }
  }
  const noSleep = async () => {}

  it('asks for the run-bound audience and posts the results with the token', async () => {
    const { impl, calls } = fakeFetch([200])
    const out = await report({ env, resultsPath: results, fetchImpl: impl, sleep: noSleep })
    assert.equal(out.status, 200)
    assert.match(calls[0].url, /&audience=p4a%3A3f2b1c9e/)
    assert.equal(calls[0].init.headers.authorization, 'Bearer runtime-bearer')
    assert.equal(calls[1].url, CALLBACK)
    assert.equal(calls[1].init.headers.authorization, 'Bearer jwt.value.sig')
    assert.equal(calls[1].init.redirect, 'error')
    assert.equal(calls[1].init.body, readFileSync(results, 'utf8'))
  })

  it('retries a 5xx but not a 4xx', async () => {
    const retry = fakeFetch([503, 200])
    const ok = await report({ env, resultsPath: results, fetchImpl: retry.impl, sleep: noSleep })
    assert.equal(ok.attempts, 2)

    const final = fakeFetch([409, 200])
    await assert.rejects(
      report({ env, resultsPath: results, fetchImpl: final.impl, sleep: noSleep }),
      /last status 409/,
    )
    assert.equal(final.calls.filter((c) => c.url === CALLBACK).length, 1)
  })

  it('refuses a bad callback before requesting any token', async () => {
    const { impl, calls } = fakeFetch([200])
    await assert.rejects(
      report({
        env: { ...env, CALLBACK_URL: 'https://evil.example/x' },
        resultsPath: results,
        fetchImpl: impl,
        sleep: noSleep,
      }),
      /refusing to report/,
    )
    assert.equal(calls.length, 0)
  })

  it('fails clearly without an id-token', async () => {
    const { impl } = fakeFetch([200])
    await assert.rejects(
      report({
        env: { RUN_ID, CALLBACK_URL: CALLBACK },
        resultsPath: results,
        fetchImpl: impl,
        sleep: noSleep,
      }),
      /no OIDC token available/,
    )
  })
})

describe('check.yml', () => {
  const text = readFileSync(new URL('../.github/workflows/check.yml', import.meta.url), 'utf8')
  const job = (name) => {
    const start = text.indexOf(`\n  ${name}:\n`)
    assert.notEqual(start, -1, `job ${name} exists`)
    const rest = text.slice(start + 1)
    const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/)
    return next === -1 ? rest : rest.slice(0, next + 1)
  }

  it('only the report job can mint an OIDC token', () => {
    assert.match(job('report'), /id-token: write/)
    assert.doesNotMatch(job('build'), /id-token/)
    assert.doesNotMatch(job('validate-request'), /id-token/)
    // Top-level permissions, ignoring the header comments (which mention id-token by name).
    const topLevel = text
      .split('\njobs:')[0]
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n')
    assert.doesNotMatch(topLevel, /id-token/)
  })

  it('pins every action to a commit SHA', () => {
    const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1])
    assert.ok(uses.length > 0)
    for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u)
  })

  it('takes callback_url on both triggers', () => {
    assert.equal([...text.matchAll(/callback_url:/g)].length >= 2, true)
  })

  it('takes the repository inputs on both triggers, with safe defaults', () => {
    for (const key of ['repo_url', 'sub_path', 'project_type', 'implementation_repo_url', 'implementation_sub_path', 'implementation_commit_sha', 'submission_id']) {
      assert.equal([...text.matchAll(new RegExp(`\\n {6}${key}:\\n`, 'g'))].length, 2, key)
    }
    assert.equal([...text.matchAll(/\n {8}default: ''\n/g)].length, 12)
  })

  it('keeps the build log for 7 days and the results for 1', () => {
    assert.match(job('build'), /name: build-log[\s\S]*?retention-days: 7/)
    assert.match(job('build'), /name: results[\s\S]*?retention-days: 1/)
    assert.doesNotMatch(job('build'), /secrets\./)
  })

  it('runs the build with the pinned toolchain and a bounded timeout', () => {
    assert.match(text, /\n {2}RUST_TOOLCHAIN: 1\.98\.1\n/)
    assert.match(text, /\n {2}CARGO_ANYPOINT_VERSION: 1\.8\.0\n/)
    assert.match(job('build'), /timeout-minutes: 60/)
  })

  it('pins cargo-deny and installs rustfmt and clippy with the toolchain (#1376)', () => {
    assert.match(text, /\n {2}CARGO_DENY_VERSION: 0\.21\.0\n/)
    for (const name of ['tools', 'build']) {
      assert.match(job(name), /--component rustfmt --component clippy/, `${name} installs the components`)
      assert.match(job(name), /cargo install cargo-deny --version "\$CARGO_DENY_VERSION" --locked/, `${name} installs cargo-deny`)
      assert.match(job(name), /~\/\.cargo\/bin\/cargo-deny/, `${name} caches cargo-deny`)
    }
  })

  it('reports even after a failed build, but not after a bad request', () => {
    assert.match(job('report'), /always\(\) && needs\.validate-request\.result == 'success'/)
  })

  it('only the trusted tools job writes the tool cache; build restores it and never saves', () => {
    assert.match(job('tools'), /actions\/cache\/save@/)
    assert.doesNotMatch(job('build'), /actions\/cache\/save/)
    assert.doesNotMatch(job('build'), /actions\/cache@/)
    assert.match(job('build'), /actions\/cache\/restore@/)
    assert.doesNotMatch(job('report'), /actions\/cache/)
  })

  it('the tools job runs no repo code and reads no inputs', () => {
    const tools = job('tools')
    assert.doesNotMatch(tools, /actions\/checkout/)
    assert.doesNotMatch(tools, /inputs\./)
    assert.doesNotMatch(tools, /id-token/)
    assert.doesNotMatch(tools, /secrets\./)
  })

  it('build waits for tools but still runs when the cache step fails', () => {
    assert.match(job('build'), /needs: \[validate-request, tools\]/)
    assert.match(job('build'), /needs\.tools\.result != 'cancelled'/)
  })
})

describe('failedCheckIds', () => {
  const body = (...statuses) =>
    JSON.stringify({
      results: statuses.map((status, i) => ({ check_id: `tier1.c${i}`, status })),
    })

  it('lists only the checks that failed', () => {
    assert.deepEqual(failedCheckIds(body('pass', 'fail', 'warn', 'fail')), ['tier1.c1', 'tier1.c3'])
  })

  it('does not count error or skipped results', () => {
    assert.deepEqual(failedCheckIds(body('error', 'skipped', 'pass')), [])
  })

  it('returns nothing for a payload it cannot read', () => {
    assert.deepEqual(failedCheckIds('not json'), [])
    assert.deepEqual(failedCheckIds('{}'), [])
  })

  it('is reported by report() after the callback was accepted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'report-fail-'))
    const path = join(dir, 'results.json')
    writeFileSync(path, body('fail'))
    const impl = async (url) =>
      String(url).startsWith('https://token.example/')
        ? new Response(JSON.stringify({ value: 'jwt.value.sig' }), { status: 200 })
        : new Response('{}', { status: 200 })
    const out = await report({
      env: {
        RUN_ID,
        CALLBACK_URL: CALLBACK,
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example/oidc?x=1',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runtime-bearer',
      },
      resultsPath: path,
      fetchImpl: impl,
      sleep: async () => {},
    })
    assert.equal(out.status, 200)
    assert.deepEqual(out.failed, ['tier1.c0'])
  })
})

describe('check issues (#1358)', () => {
  const read = (f) => readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), 'utf8')
  const text = read('check.yml')
  const job = (name) => {
    const start = text.indexOf(`\n  ${name}:\n`)
    assert.notEqual(start, -1, `job ${name} exists`)
    const rest = text.slice(start + 1)
    const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/)
    return next === -1 ? rest : rest.slice(0, next + 1)
  }

  it('the issues job is the only job with issues: write, and it has no id-token or secrets', () => {
    assert.match(job('issues'), /issues: write/)
    assert.doesNotMatch(job('issues'), /id-token/)
    assert.doesNotMatch(job('issues'), /secrets\./)
    for (const other of ['validate-request', 'tools', 'build', 'report']) {
      assert.doesNotMatch(job(other), /issues: write/, other)
    }
  })

  it('the issues job runs only for a submission, and never checks out the submitted repo', () => {
    assert.match(job('issues'), /inputs\.submission_id != ''/)
    assert.match(job('issues'), /persist-credentials: false/)
    assert.doesNotMatch(job('issues'), /repository: \$\{\{ inputs\.repo_url/)
    assert.doesNotMatch(job('issues'), /ref: \$\{\{ inputs\.commit_sha/)
  })

  it('report waits for the issues job and prefers the linked results', () => {
    assert.match(job('report'), /needs: \[validate-request, build, docker-integration, issues\]/)
    assert.match(job('report'), /name: results-linked/)
    assert.match(job('report'), /linked\/results\.json/)
  })

  it('the Docker results are folded in before issues and report read the results (#1379)', () => {
    assert.match(job('docker-integration'), /needs: \[validate-request, tools\]/)
    assert.match(job('docker-integration'), /timeout-minutes: 60/)
    assert.match(job('docker-integration'), /contents: read/)
    const dockerJob = job('docker-integration').replace(/^\s*#.*$/gm, '')
    assert.doesNotMatch(dockerJob, /id-token|secrets\.|issues: write/)
    assert.match(job('docker-integration'), /name: results-docker/)
    for (const name of ['issues', 'report']) {
      assert.match(job(name), /name: results-docker/, name)
      assert.match(job(name), /node scripts\/merge-results\.mjs artifact\/results\.json docker\/results\.json/, name)
    }
    const issues = job('issues')
    assert.ok(issues.indexOf('merge-results.mjs') < issues.indexOf('check-issues.mjs'), 'merge before check-issues')
    assert.doesNotMatch(job('build'), /name: results-docker/)
  })

  it('the close workflow is dispatch-only, closes with the job token, and runs no submitted code', () => {
    const close = read('close-check-issues.yml')
    assert.match(close, /\non:\n {2}workflow_dispatch:\n/)
    assert.doesNotMatch(close, /workflow_call|pull_request|push:/)
    assert.match(close, /issues: write/)
    assert.doesNotMatch(close, /id-token|secrets\./)
    assert.match(close, /options: \[rejected, withdrawn\]/)
    const uses = [...close.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1])
    for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u)
  })
})
