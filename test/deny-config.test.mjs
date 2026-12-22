import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { parse } from 'smol-toml'
import { denyIgnoreProblems, loadDenyConfig } from '../scripts/deny-config.mjs'

const REASON = 'rsa comes only through pdk-jwt-lib 1.11.0, which pins rsa ^0.9.10'
const config = (ignore) => ({ advisories: { ignore } })

describe('checks/deny.toml advisory ignores', () => {
  test('the shipped list is valid', () => {
    assert.deepEqual(denyIgnoreProblems(loadDenyConfig()), [])
  })

  test('the shipped list holds the rsa advisory that reaches policies through pdk-jwt-lib', () => {
    const ignore = loadDenyConfig().advisories.ignore
    const rsa = ignore.find((e) => e.id === 'RUSTSEC-2023-0071')
    assert.ok(rsa, 'RUSTSEC-2023-0071 is listed')
    assert.match(rsa.reason, /pdk-jwt-lib/)
  })

  test('an empty or absent list is valid', () => {
    assert.deepEqual(denyIgnoreProblems(config([])), [])
    assert.deepEqual(denyIgnoreProblems({ advisories: {} }), [])
  })

  test('an entry with an id and a PDK reason is valid, as parsed from TOML', () => {
    const toml = `[advisories]\nignore = [{ id = "RUSTSEC-2023-0071", reason = "${REASON}" }]\n`
    assert.deepEqual(denyIgnoreProblems(parse(toml)), [])
  })

  test('an entry with no reason is rejected', () => {
    const problems = denyIgnoreProblems(config([{ id: 'RUSTSEC-2023-0071' }]))
    assert.equal(problems.length, 1)
    assert.match(problems[0], /ignore\[0\]: reason is required/)
  })

  test('a blank reason is rejected', () => {
    assert.match(denyIgnoreProblems(config([{ id: 'RUSTSEC-2023-0071', reason: '   ' }]))[0], /reason is required/)
  })

  test('a bare id string is rejected, because it cannot carry a reason', () => {
    assert.match(denyIgnoreProblems(config(['RUSTSEC-2023-0071']))[0], /not a bare string/)
  })

  test('a reason that does not name a PDK crate is rejected', () => {
    const problems = denyIgnoreProblems(config([{ id: 'RUSTSEC-2023-0071', reason: 'we do not use the vulnerable function' }]))
    assert.match(problems[0], /must name the PDK crate/)
  })

  test('a crate whose name merely contains pdk does not count as a PDK crate', () => {
    const problems = denyIgnoreProblems(config([{ id: 'RUSTSEC-2023-0071', reason: 'comes through mypdk-thing' }]))
    assert.match(problems[0], /must name the PDK crate/)
  })

  test('a malformed or repeated id is rejected', () => {
    assert.match(denyIgnoreProblems(config([{ id: 'CVE-2023-0071', reason: REASON }]))[0], /RustSec advisory id/)
    const dup = denyIgnoreProblems(config([{ id: 'RUSTSEC-2023-0071', reason: REASON }, { id: 'RUSTSEC-2023-0071', reason: REASON }]))
    assert.match(dup[0], /listed twice/)
  })

  test('a list that is not an array is rejected', () => {
    assert.match(denyIgnoreProblems({ advisories: { ignore: 'RUSTSEC-2023-0071' } })[0], /must be an array/)
  })
})
