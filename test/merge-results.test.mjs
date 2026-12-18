import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mergeResults } from '../scripts/merge-results.mjs'
import { loadCatalogue } from '../scripts/run-checks.mjs'

const catalogue = loadCatalogue()
const DOCKER = 'tier1.docker-integration'
const MISSING = 'The Docker integration job did not produce a result.'

/** A build-job payload: the build check's real result, and the Docker checks as skipped placeholders. */
function basePayload() {
  return {
    engine_version: catalogue.engine_version,
    results: [
      { check_id: 'tier1.build', check_version: '1.0.0', status: 'pass', severity: 'blocker', message: 'Built.' },
      { check_id: DOCKER, check_version: '1.0.0', status: 'skipped', severity: 'warning', message: 'Runs in the docker-integration job (#1379).' },
    ],
  }
}

const dockerResult = (status, message = 'Docker message.') => ({
  results: [{ check_id: DOCKER, check_version: '1.0.0', status, severity: 'warning', message }],
})

const find = (payload, id) => payload.results.find((r) => r.check_id === id)

describe('mergeResults', () => {
  it('replaces the Docker placeholder with the Docker job result and keeps the build result', () => {
    const merged = mergeResults(basePayload(), dockerResult('pass', '2 PDK integration tests passed against Flex.'), catalogue)
    assert.equal(merged.results.length, 2)
    assert.deepEqual(find(merged, 'tier1.build'), basePayload().results[0])
    assert.equal(find(merged, DOCKER).status, 'pass')
    assert.equal(find(merged, DOCKER).message, '2 PDK integration tests passed against Flex.')
    assert.equal(find(merged, DOCKER).severity, 'warning')
    assert.equal(merged.engine_version, catalogue.engine_version)
  })

  it('keeps a fail, with its details', () => {
    const extra = {
      results: [
        {
          check_id: DOCKER,
          check_version: '1.0.0',
          status: 'fail',
          severity: 'warning',
          message: '1 PDK integration test failed: x.',
          details: { log_excerpt: 'FAILED' },
        },
      ],
    }
    const merged = mergeResults(basePayload(), extra, catalogue)
    assert.equal(find(merged, DOCKER).status, 'fail')
    assert.deepEqual(find(merged, DOCKER).details, { log_excerpt: 'FAILED' })
  })

  it('turns a missing Docker result into an error, never a skip or a pass', () => {
    const merged = mergeResults(basePayload(), undefined, catalogue)
    assert.equal(find(merged, DOCKER).status, 'error')
    assert.equal(find(merged, DOCKER).message, MISSING)
  })

  it('turns an unreadable or unknown-status Docker result into an error', () => {
    for (const extra of [{ results: [{ check_id: DOCKER, status: 'great', message: 'x' }] }, { results: 'nope' }, null]) {
      const merged = mergeResults(basePayload(), extra, catalogue)
      assert.equal(find(merged, DOCKER).status, 'error')
      assert.equal(find(merged, DOCKER).message, MISSING)
    }
  })

  it('uses an error payload for a missing build result, and still carries the Docker result', () => {
    const merged = mergeResults(undefined, dockerResult('fail', 'Tests failed.'), catalogue)
    assert.equal(find(merged, DOCKER).status, 'fail')
    assert.ok(merged.results.some((r) => r.status === 'error' && r.check_id !== DOCKER))
  })

  it('never duplicates the Docker check id', () => {
    const merged = mergeResults(basePayload(), dockerResult('pass'), catalogue)
    assert.equal(merged.results.filter((r) => r.check_id === DOCKER).length, 1)
  })
})
