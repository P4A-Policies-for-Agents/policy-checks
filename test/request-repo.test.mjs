import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { validateRepo, validateSubmission } from '../scripts/request.mjs'

const OK = { repo_url: 'https://github.com/example-org/my-policy', sub_path: '', project_type: 'unified' }

describe('validateRepo', () => {
  it('accepts a root repository on each allowlisted host', () => {
    for (const host of ['github.com', 'gitlab.com', 'bitbucket.org']) {
      assert.deepEqual(validateRepo({ ...OK, repo_url: `https://${host}/example-org/my-policy` }), [], host)
    }
  })

  it('accepts a nested policy and the empty project type', () => {
    assert.deepEqual(validateRepo({ ...OK, sub_path: 'policies/my-policy', project_type: '' }), [])
    assert.deepEqual(validateRepo({ ...OK, project_type: 'split' }), [])
  })

  it('accepts a trailing slash on the repository URL', () => {
    assert.deepEqual(validateRepo({ ...OK, repo_url: `${OK.repo_url}/` }), [])
  })

  it('rejects URLs that could point the clone somewhere else', () => {
    const bad = [
      '',
      'not a url',
      'http://github.com/example-org/my-policy',
      'git@github.com:example-org/my-policy.git',
      'https://evil.example/example-org/my-policy',
      'https://github.com.evil.example/example-org/my-policy',
      'https://user:pass@github.com/example-org/my-policy',
      'https://github.com:8443/example-org/my-policy',
      'https://github.com/example-org/my-policy?ref=main',
      'https://github.com/example-org/my-policy#main',
      'https://github.com/example-org',
      'https://github.com/example-org/my-policy/extra',
      'https://github.com/../my-policy',
      'https://github.com/example-org/..',
      'file:///etc/passwd',
    ]
    for (const repo_url of bad) {
      assert.notDeepEqual(validateRepo({ ...OK, repo_url }), [], repo_url)
    }
  })

  it('rejects a sub_path that is absolute, traverses, or uses odd characters', () => {
    const bad = ['/abs', '../up', 'a/../b', 'a//b', 'a/./b', 'a b', 'a;rm -rf', 'a\\b', 'x'.repeat(201)]
    for (const sub_path of bad) {
      assert.notDeepEqual(validateRepo({ ...OK, sub_path }), [], sub_path)
    }
  })

  it('rejects an unknown project type', () => {
    assert.notDeepEqual(validateRepo({ ...OK, project_type: 'mixed' }), [])
  })

  it('treats a missing sub_path and project_type as the defaults', () => {
    assert.deepEqual(validateRepo({ repo_url: OK.repo_url }), [])
  })
})

describe('validateSubmission (#1358)', () => {
  it('accepts an empty id or a lowercase UUID', () => {
    assert.deepEqual(validateSubmission({ submission_id: '' }), [])
    assert.deepEqual(validateSubmission({}), [])
    assert.deepEqual(validateSubmission({ submission_id: '11111111-2222-4333-8444-555555555555' }), [])
  })

  for (const bad of ['nope', '11111111-2222-4333-8444-55555555555A', ' 11111111-2222-4333-8444-555555555555', 42]) {
    it(`rejects ${JSON.stringify(bad)}`, () => {
      assert.equal(validateSubmission({ submission_id: bad }).length, 1)
    })
  }
})
