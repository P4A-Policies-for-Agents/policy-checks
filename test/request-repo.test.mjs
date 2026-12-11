import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { validateImplementation, validateRepo, validateSubmission } from '../scripts/request.mjs'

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

describe('validateImplementation', () => {
  const IMPL = {
    project_type: 'split',
    implementation_repo_url: 'https://github.com/example-org/my-policy',
    implementation_sub_path: 'my-flex',
    implementation_commit_sha: 'a'.repeat(40),
  }

  it('accepts a dispatch with no implementation inputs, for any project type', () => {
    for (const project_type of ['', 'unified', 'split']) assert.deepEqual(validateImplementation({ project_type }), [])
  })

  it('accepts a full split dispatch, with or without a sub path', () => {
    assert.deepEqual(validateImplementation(IMPL), [])
    assert.deepEqual(validateImplementation({ ...IMPL, implementation_sub_path: '' }), [])
  })

  it('rejects implementation inputs on a non-split policy', () => {
    assert.match(validateImplementation({ ...IMPL, project_type: 'unified' }).join(), /only valid when project_type is 'split'/)
  })

  it('requires the repository and a full SHA once any input is set', () => {
    assert.match(validateImplementation({ ...IMPL, implementation_repo_url: '' }).join(), /implementation_repo_url is required/)
    assert.match(validateImplementation({ ...IMPL, implementation_commit_sha: 'abc' }).join(), /full 40-character/)
    assert.match(validateImplementation({ ...IMPL, implementation_commit_sha: '' }).join(), /full 40-character/)
  })

  it('applies the repository rules to the implementation repo and sub path', () => {
    assert.match(validateImplementation({ ...IMPL, implementation_repo_url: 'https://evil.example/o/r' }).join(), /host is not allowed/)
    assert.match(validateImplementation({ ...IMPL, implementation_sub_path: '../x' }).join(), /sub_path/)
    assert.match(validateImplementation({ ...IMPL, implementation_repo_url: 'http://github.com/o/r' }).join(), /must be https/)
  })
})
