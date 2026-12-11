import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EXCERPT_MAX_CHARS,
  EXCERPT_MAX_LINES,
  buildEnv,
  clipMessage,
  defaultDeps,
  logExcerpt,
  runBuildCheck,
  writeCredentialShim,
} from '../scripts/build-check.mjs'
import { DUMMY_GROUP_ID } from '../scripts/build-prep.mjs'

const SHA = 'a'.repeat(40)
const GH = 'https://github.com/example-org/my-policy'

const CARGO_TOML = '[package]\nname = "p"\nversion = "0.1.0"\n'

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'build-check-test-'))
  return { root, logPath: join(root, 'logs', 'build.log'), workRoot: join(root, 'work') }
}

// A clone stand-in that writes the given files into the work dir.
function cloneWriting(files) {
  return async ({ dir }) => {
    for (const [rel, body] of Object.entries(files)) {
      const abs = join(dir, rel)
      mkdirSync(join(abs, '..'), { recursive: true })
      writeFileSync(abs, body)
    }
    return { ok: true }
  }
}

// Prep deps that do nothing, so tests only exercise the build outcome.
const quietPrep = {
  probeCargoTargetDir: async () => undefined,
  makeTargetExists: async () => false,
  readMeta: async () => ({}),
}

const unifiedFiles = { 'Cargo.toml': CARGO_TOML, Makefile: 'build:\n\tcargo build\n' }

describe('buildEnv', () => {
  test('passes only allowlisted variables and the dummy group id', () => {
    const env = buildEnv({
      PATH: '/usr/bin',
      HOME: '/home/x',
      ANYPOINT_CLIENT_ID: 'id',
      ANYPOINT_CLIENT_SECRET: 'secret',
      GITHUB_TOKEN: 'ghp_x',
      AWS_SECRET_ACCESS_KEY: 'aws',
      DATABASE_URL: 'postgres://',
    })
    assert.equal(env.PATH, '/usr/bin')
    for (const key of ['ANYPOINT_CLIENT_ID', 'ANYPOINT_CLIENT_SECRET', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'DATABASE_URL']) {
      assert.equal(env[key], undefined, key)
    }
    for (const key of ['ANYPOINT_ORG', 'ANYPOINT_ORG_ID', 'GROUP_ID', 'POLICY_GROUP_ID', 'ASSET_GROUP_ID']) {
      assert.equal(env[key], DUMMY_GROUP_ID, key)
    }
    assert.equal(env.CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS, '-Clink-arg=--allow-undefined')
    assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  })

  test('sets the cargo target dir only when one is given', () => {
    assert.equal(buildEnv({}).CARGO_TARGET_DIR, undefined)
    assert.equal(buildEnv({}, { cargoTargetDir: '/t' }).CARGO_TARGET_DIR, '/t')
  })
})

describe('logExcerpt and clipMessage', () => {
  test('keeps the last 200 lines', () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n')
    const out = logExcerpt(lines).split('\n')
    assert.equal(out.length, EXCERPT_MAX_LINES)
    assert.equal(out.at(-1), 'line 499')
  })

  test('keeps the last 4000 characters when the tail is still too long', () => {
    const out = logExcerpt(`start ${'x'.repeat(10_000)} end`)
    assert.ok(out.length <= EXCERPT_MAX_CHARS)
    assert.ok(out.endsWith(' end'))
  })

  test('clips messages to 500 characters', () => {
    assert.equal(clipMessage('a'.repeat(600)).length, 500)
    assert.equal(clipMessage('short'), 'short')
  })
})

describe('runBuildCheck outcomes', () => {
  test('pass: make build exits 0', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { commitSha: SHA, repoUrl: GH, subPath: '', projectType: 'unified' },
        {
          ...ws,
          deps: {
            clone: cloneWriting(unifiedFiles),
            ...quietPrep,
            runMake: async () => ({ code: 0 }),
          },
        },
      )
      assert.equal(r.status, 'pass')
      assert.equal(r.message, 'make build succeeded.')
      assert.match(readFileSync(ws.logPath, 'utf8'), /tier1\.build at a{40}/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('fail: make build exits non-zero, with a log excerpt from the log', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { commitSha: SHA, repoUrl: GH, subPath: '', projectType: 'unified' },
        {
          ...ws,
          deps: {
            clone: cloneWriting(unifiedFiles),
            ...quietPrep,
            runMake: async ({ logPath }) => {
              appendFileSync(logPath, 'error[E0425]: cannot find value `x`\n')
              return { code: 2 }
            },
          },
        },
      )
      assert.equal(r.status, 'fail')
      assert.equal(r.message, 'make build failed (exit 2).')
      assert.match(r.details.log_excerpt, /E0425/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('fail: a Rust keyword property is reported as a policy problem with the excerpt', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { commitSha: SHA, repoUrl: GH, subPath: '', projectType: 'unified' },
        {
          ...ws,
          deps: {
            clone: cloneWriting({
              ...unifiedFiles,
              'definition/gcl.yaml': 'spec:\n  properties:\n    type:\n      type: string\n',
            }),
            ...quietPrep,
            runMake: async () => {
              throw new Error('make must not run after a shape error')
            },
          },
        },
      )
      assert.equal(r.status, 'fail')
      assert.match(r.message, /reserved keyword/)
      assert.ok(r.details.log_excerpt.length > 0)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('fail: no Makefile or Cargo.toml at the policy path', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { commitSha: SHA, repoUrl: GH, subPath: 'nested/policy', projectType: 'unified' },
        { ...ws, deps: { clone: cloneWriting({ 'other/Cargo.toml': CARGO_TOML }), ...quietPrep } },
      )
      assert.equal(r.status, 'fail')
      assert.match(r.message, /No Makefile or Cargo\.toml at "nested\/policy"/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('error: the clone fails', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { commitSha: SHA, repoUrl: GH, subPath: '', projectType: 'unified' },
        { ...ws, deps: { clone: async () => ({ ok: false, reason: 'git fetch failed' }) } },
      )
      assert.equal(r.status, 'error')
      assert.match(r.message, /Could not fetch commit a{12}/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('error: make build times out', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { commitSha: SHA, repoUrl: GH, subPath: '', projectType: 'unified' },
        {
          ...ws,
          buildTimeoutMs: 60_000,
          deps: {
            clone: cloneWriting(unifiedFiles),
            ...quietPrep,
            runMake: async () => ({ code: null, timedOut: true }),
          },
        },
      )
      assert.equal(r.status, 'error')
      assert.match(r.message, /did not finish within 1 minutes/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('error: an unexpected exception becomes an error result, never a throw', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { commitSha: SHA, repoUrl: GH, subPath: '', projectType: 'unified' },
        {
          ...ws,
          deps: {
            clone: async () => {
              throw new Error('disk on fire')
            },
          },
        },
      )
      assert.equal(r.status, 'error')
      assert.match(r.message, /disk on fire/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('skipped: a split policy dispatched without its implementation repository', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck({ commitSha: SHA, repoUrl: GH, subPath: '', projectType: 'split' }, ws)
      assert.equal(r.status, 'skipped')
      assert.match(r.message, /implementation repository/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('skipped: hosts other than github.com', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { commitSha: SHA, repoUrl: 'https://gitlab.com/example/my-policy', subPath: '', projectType: 'unified' },
        ws,
      )
      assert.equal(r.status, 'skipped')
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('every result message fits the 500-character contract limit', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { commitSha: SHA, repoUrl: GH, subPath: 'x'.repeat(2000), projectType: 'unified' },
        { ...ws, deps: { clone: cloneWriting({}) } },
      )
      assert.ok(r.message.length <= 500)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })
})

describe('defaultDeps.clone against a real local repository', () => {
  test('fetches the pinned commit and checks it out detached, without hooks or submodules', async () => {
    const ws = workspace()
    const origin = join(ws.root, 'origin')
    const dir = join(ws.root, 'clone')
    mkdirSync(origin, { recursive: true })
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(ws.root, 'logs'), { recursive: true })
    try {
      const git = (cwd, ...args) =>
        execFileSync('git', args, {
          cwd,
          env: { PATH: process.env.PATH, HOME: ws.root, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
          stdio: 'pipe',
        }).toString().trim()
      git(origin, 'init', '-q')
      writeFileSync(join(origin, 'Cargo.toml'), CARGO_TOML)
      git(origin, 'add', '.')
      git(origin, 'commit', '-q', '-m', 'init')
      const sha = git(origin, 'rev-parse', 'HEAD')

      const result = await defaultDeps().clone({
        repoUrl: `file://${origin}`,
        commitSha: sha,
        dir,
        env: buildEnv(process.env),
        logPath: ws.logPath,
      })
      assert.deepEqual(result, { ok: true })
      assert.equal(readFileSync(join(dir, 'Cargo.toml'), 'utf8'), CARGO_TOML)
      assert.equal(git(dir, 'rev-parse', 'HEAD'), sha)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('reports which step failed when the commit does not exist', async () => {
    const ws = workspace()
    const origin = join(ws.root, 'origin')
    const dir = join(ws.root, 'clone')
    mkdirSync(origin, { recursive: true })
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(ws.root, 'logs'), { recursive: true })
    try {
      execFileSync('git', ['init', '-q'], { cwd: origin, stdio: 'pipe' })
      const result = await defaultDeps().clone({
        repoUrl: `file://${origin}`,
        commitSha: SHA,
        dir,
        env: buildEnv(process.env),
        logPath: ws.logPath,
      })
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'git fetch failed')
      assert.ok(existsSync(ws.logPath))
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })
})

const IMPL_SHA = 'b'.repeat(40)
const splitInput = {
  commitSha: SHA,
  repoUrl: GH,
  subPath: 'my-definition',
  projectType: 'split',
  implementationRepoUrl: GH,
  implementationSubPath: 'my-flex',
  implementationCommitSha: SHA,
}
const splitFiles = {
  'my-definition/Makefile': 'build:\n\ttrue\n',
  'my-definition/target/definition/gcl.yaml': 'x: 1\n',
  'my-flex/Makefile': 'build:\n\ttrue\n',
  'my-flex/Cargo.toml': CARGO_TOML,
}

describe('runBuildCheck, split model', () => {
  const baseDeps = (over = {}) => ({
    clone: cloneWriting(splitFiles),
    probeCargoTargetDir: async () => undefined,
    makeTargetExists: async () => false,
    findCli: () => '/usr/local/bin/anypoint-cli-v4',
    runMake: async () => ({ code: 0 }),
    ...over,
  })

  test('pass: builds the definition, then the implementation behind the shim', async () => {
    const ws = workspace()
    try {
      const calls = []
      const r = await runBuildCheck(splitInput, {
        ...ws,
        deps: baseDeps({
          runMake: async ({ policyDir, env, target }) => {
            calls.push({ dir: policyDir.split('/').slice(-2).join('/'), target, shimmed: env.PATH.split(':')[0].endsWith('/shim') })
            return { code: 0 }
          },
        }),
      })
      assert.equal(r.status, 'pass')
      assert.deepEqual(calls.map((c) => [c.dir, c.target, c.shimmed]), [
        ['src/my-definition', 'build', false],
        ['src/my-flex', 'build', true],
      ])
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('runs build-asset-files before build when the implementation has it', async () => {
    const ws = workspace()
    try {
      const targets = []
      const r = await runBuildCheck(splitInput, {
        ...ws,
        deps: baseDeps({
          makeTargetExists: async ({ target }) => target === 'build-asset-files',
          runMake: async ({ policyDir, target }) => {
            targets.push(`${policyDir.split('/').pop()}:${target}`)
            return { code: 0 }
          },
        }),
      })
      assert.equal(r.status, 'pass')
      assert.deepEqual(targets, ['my-definition:build', 'my-flex:build-asset-files', 'my-flex:build'])
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('uses two clones when the implementation is a different repository or commit', async () => {
    const ws = workspace()
    try {
      const cloned = []
      const r = await runBuildCheck(
        { ...splitInput, implementationCommitSha: IMPL_SHA },
        {
          ...ws,
          deps: baseDeps({
            clone: async ({ repoUrl, commitSha, dir }) => {
              cloned.push([repoUrl, commitSha.slice(0, 1), dir.split('/').pop()])
              return cloneWriting(splitFiles)({ dir })
            },
          }),
        },
      )
      assert.equal(r.status, 'pass')
      assert.deepEqual(cloned, [[GH, 'a', 'def-src'], [GH, 'b', 'impl-src']])
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('fail: the definition does not build', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(splitInput, {
        ...ws,
        deps: baseDeps({
          runMake: async ({ logPath }) => {
            appendFileSync(logPath, 'error: bad gcl\n')
            return { code: 2 }
          },
        }),
      })
      assert.equal(r.status, 'fail')
      assert.match(r.message, /^definition: make build failed \(exit 2\)/)
      assert.match(r.details.log_excerpt, /error: bad gcl/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('fail: the definition build leaves no target/definition', async () => {
    const ws = workspace()
    try {
      const { 'my-definition/target/definition/gcl.yaml': _drop, ...files } = splitFiles
      const r = await runBuildCheck(splitInput, { ...ws, deps: baseDeps({ clone: cloneWriting(files) }) })
      assert.equal(r.status, 'fail')
      assert.match(r.message, /did not produce target\/definition/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('fail: the implementation does not compile, with the log excerpt', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(splitInput, {
        ...ws,
        deps: baseDeps({
          runMake: async ({ policyDir, logPath }) => {
            if (!policyDir.endsWith('my-flex')) return { code: 0 }
            appendFileSync(logPath, 'error[E0425]: cannot find value\n')
            return { code: 101 }
          },
        }),
      })
      assert.equal(r.status, 'fail')
      assert.match(r.message, /^implementation: make build failed \(exit 101\)/)
      assert.match(r.details.log_excerpt, /E0425/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('fail: a Makefile or Cargo.toml is missing at a root', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(splitInput, {
        ...ws,
        deps: baseDeps({ clone: cloneWriting({ 'my-definition/Makefile': 'x:\n' }) }),
      })
      assert.equal(r.status, 'fail')
      assert.match(r.message, /implementation root "my-flex"/)
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })

  test('error, never fail: timeouts, clone failures and a missing CLI', async () => {
    for (const [name, deps, re] of [
      ['definition timeout', baseDeps({ runMake: async () => ({ code: null, timedOut: true }) }), /did not finish/],
      ['implementation timeout', baseDeps({ runMake: async ({ policyDir }) => (policyDir.endsWith('my-flex') ? { code: null, timedOut: true } : { code: 0 }) }), /did not finish/],
      ['clone failure', baseDeps({ clone: async () => ({ ok: false, reason: 'git fetch failed' }) }), /Could not fetch the definition commit/],
      ['missing CLI', baseDeps({ findCli: () => undefined }), /Anypoint CLI is not installed/],
    ]) {
      const ws = workspace()
      try {
        const r = await runBuildCheck(splitInput, { ...ws, deps })
        assert.equal(r.status, 'error', name)
        assert.match(r.message, re, name)
      } finally {
        rmSync(ws.root, { recursive: true, force: true })
      }
    }
  })

  test('skipped: a split policy on a host other than github.com', async () => {
    const ws = workspace()
    try {
      const r = await runBuildCheck(
        { ...splitInput, implementationRepoUrl: 'https://gitlab.com/example/impl' },
        { ...ws, deps: baseDeps() },
      )
      assert.equal(r.status, 'skipped')
    } finally {
      rmSync(ws.root, { recursive: true, force: true })
    }
  })
})

describe('writeCredentialShim', () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'shim-test-'))
    const definitionOutput = join(root, 'def-out')
    mkdirSync(definitionOutput, { recursive: true })
    writeFileSync(join(definitionOutput, 'gcl.yaml'), 'x: 1\n')
    const realCli = join(root, 'real-cli')
    writeFileSync(realCli, '#!/bin/sh\necho "real:$*"\n', { mode: 0o755 })
    const dir = writeCredentialShim({ dir: join(root, 'shim'), definitionOutput, realCli })
    const run = (...args) =>
      execFileSync(join(dir, 'anypoint-cli-v4'), args, { env: { PATH: '/usr/bin:/bin', HOME: join(root, 'home') }, encoding: 'utf8' })
    return { root, run }
  }

  test('fetch-policy seeds the Exchange cache from the local definition', () => {
    const { root, run } = setup()
    try {
      const out = run('pdk', 'fetch-policy', '--gav=g1:my-asset:1.2.3')
      assert.match(out, /seeded/)
      assert.equal(readFileSync(join(root, 'home/.exchange/exchange_modules/g1/my-asset/1.2.3/gcl.yaml'), 'utf8'), 'x: 1\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('fetch-policy rejects a malformed or path-like --gav', () => {
    const { root, run } = setup()
    try {
      for (const gav of ['--gav=../../etc:a:1', '--gav=g;rm:a:1.0.0', '--gav=g:a:1:2', '--gav=']) {
        assert.throws(() => run('pdk', 'fetch-policy', gav), undefined, gav)
      }
      assert.equal(existsSync(join(root, 'home')), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('install-policy is a no-op and every other command goes to the real CLI', () => {
    const { root, run } = setup()
    try {
      assert.match(run('pdk', 'install-policy', '--target', 't', '--path', 'p'), /skipped/)
      assert.equal(run('pdk', 'policy-project', 'definition', 'get', 'x').trim(), 'real:pdk policy-project definition get x')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
