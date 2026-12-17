import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { checkCatalogue, checkPayload, loadCatalogue } from '../scripts/contract.mjs'

const validResult = {
  check_id: 'tier1.build',
  check_version: '1.0.0',
  status: 'fail',
  severity: 'blocker',
  message: 'make build failed',
  details: {
    locations: [{ path: 'Cargo.toml', line: 3 }],
    log_excerpt: 'error[E0432]: unresolved import',
  },
}

const payload = (results) => ({ engine_version: '0.1.0', results })

describe('catalogue', () => {
  it('the shipped catalogue is valid', () => {
    assert.deepEqual(checkCatalogue(loadCatalogue()), [])
  })

  it('tier1.build is the only send_back check and is a blocker', () => {
    const build = loadCatalogue().checks.find((c) => c.check_id === 'tier1.build')
    assert.equal(build.severity, 'blocker')
    assert.equal(build.default_action, 'send_back')
  })

  it('rejects a new check that defaults to send_back', () => {
    const doc = loadCatalogue()
    doc.checks.push({ ...doc.checks[0], check_id: 'tier1.example-check', default_action: 'send_back' })
    const problems = checkCatalogue(doc)
    assert.ok(problems.some((p) => p.includes('tier1.example-check defaults to send_back')))
  })

  it('accepts a new check that ships as warn', () => {
    const doc = loadCatalogue()
    doc.checks.push({ ...doc.checks[0], check_id: 'tier1.example-check', default_action: 'warn' })
    assert.deepEqual(checkCatalogue(doc), [])
  })

  it('rejects a duplicate check_id', () => {
    const doc = loadCatalogue()
    doc.checks.push({ ...doc.checks[0] })
    assert.ok(checkCatalogue(doc).some((p) => p.includes('duplicate check_id')))
  })

  it('rejects an id whose tier prefix disagrees with the tier field', () => {
    const doc = loadCatalogue()
    doc.checks[0].tier = 2
    assert.ok(checkCatalogue(doc).some((p) => p.includes('has tier 2')))
  })

  for (const id of ['tier3.build', 'build', 'tier1.Build', 'tier1.build.extra']) {
    it(`rejects check_id ${id}`, () => {
      const doc = loadCatalogue()
      doc.checks[0].check_id = id
      assert.ok(checkCatalogue(doc).length > 0)
    })
  }
})

describe('check-run payload', () => {
  it('accepts a well-formed payload', () => {
    assert.deepEqual(checkPayload(payload([validResult])), [])
  })

  it('accepts every status value the contract defines', () => {
    for (const status of ['pass', 'fail', 'warn', 'error', 'skipped']) {
      assert.deepEqual(checkPayload(payload([{ ...validResult, status }])), [], status)
    }
  })

  it('rejects an unknown status', () => {
    assert.ok(checkPayload(payload([{ ...validResult, status: 'ERROR' }])).length > 0)
  })

  it('rejects a runner-supplied action (P4A sets it from the catalogue)', () => {
    assert.ok(checkPayload(payload([{ ...validResult, action: 'send_back' }])).length > 0)
  })

  it('rejects a run-level field smuggled into a result', () => {
    assert.ok(checkPayload(payload([{ ...validResult, commit_sha: 'a'.repeat(40) }])).length > 0)
  })

  it('rejects a tier-0 result: P4A evaluates tier 0 at submit time, never the runner', () => {
    const tier0 = { ...validResult, check_id: 'tier0.pdk-import', severity: 'warning' }
    assert.ok(checkPayload(payload([tier0])).length > 0)
  })

  it('rejects a check_id outside the dotted tier format', () => {
    assert.ok(checkPayload(payload([{ ...validResult, check_id: 'tier1' }])).length > 0)
  })

  it('rejects a non-semver engine_version', () => {
    const doc = { ...payload([validResult]), engine_version: '0.1' }
    assert.ok(checkPayload(doc).length > 0)
  })

  it('rejects an empty results array', () => {
    assert.ok(checkPayload(payload([])).length > 0)
  })

  it('rejects more than 50 results', () => {
    const many = Array.from({ length: 51 }, () => validResult)
    assert.ok(checkPayload(payload(many)).length > 0)
  })

  it('rejects an empty message', () => {
    assert.ok(checkPayload(payload([{ ...validResult, message: '' }])).length > 0)
  })

  it('rejects an unknown key inside details', () => {
    const bad = { ...validResult, details: { ...validResult.details, stdout: 'x' } }
    assert.ok(checkPayload(payload([bad])).length > 0)
  })

  it('rejects more than 50 locations', () => {
    const locations = Array.from({ length: 51 }, () => ({ path: 'a' }))
    const bad = { ...validResult, details: { locations } }
    assert.ok(checkPayload(payload([bad])).length > 0)
  })

  it('rejects a log_excerpt over 4000 characters', () => {
    const bad = { ...validResult, details: { log_excerpt: 'x'.repeat(4001) } }
    assert.ok(checkPayload(payload([bad])).length > 0)
  })

  it('rejects a non-https issue_url', () => {
    const bad = { ...validResult, issue_url: 'javascript:alert(1)' }
    assert.ok(checkPayload(payload([bad])).length > 0)
  })
})
