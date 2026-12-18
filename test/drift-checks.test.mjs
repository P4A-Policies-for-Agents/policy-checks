import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DRIFT_CHECK_ID,
  DRIFT_CHECK_IDS,
  RUNTIME_CHECK_ID,
  builtMinRuntime,
  cleanMakefile,
  declaredMinRuntime,
  diffLocations,
  driftOutcome,
  expandMakeValue,
  findBuiltMetadata,
  firstChangedLines,
  isSafeRelativePath,
  makeVariables,
  packageName,
  runDriftChecks,
  runtimeOutcome,
} from '../scripts/drift-checks.mjs'
import { CRATE_CHECK_IDS } from '../scripts/crate-checks.mjs'
import { parseConfigGenOutput, parseConfigGenOutputDir } from '../scripts/build-prep.mjs'
import { loadCatalogue } from '../scripts/contract.mjs'

const scratch = (prefix) => mkdtempSync(join(tmpdir(), `${prefix}-`))
const write = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

const MAKEFILE = `# SPDX
MIN_FLEX_VERSION := 1.9.3
CRATE_NAME = $(shell cargo anypoint get-name)

build:
\t@cargo build
\t@cargo anypoint build-policy --target=$(TARGET_DIR) --wasm=$(TARGET_DIR)/x.wasm --min-runtime-version=$(MIN_FLEX_VERSION)
`

describe('declared runtime version', () => {
  test('resolves the flag through MIN_FLEX_VERSION', () => {
    assert.deepEqual(declaredMinRuntime(MAKEFILE), { source: 'flag', value: '1.9.3' })
  })

  test('reads a literal flag, with = or a space', () => {
    assert.equal(declaredMinRuntime('build:\n\tcargo anypoint build-policy --min-runtime-version=1.10.0\n').value, '1.10.0')
    assert.equal(declaredMinRuntime('build:\n\tcargo anypoint build-policy -w a --min-runtime-version 1.11.0 -t b\n').value, '1.11.0')
  })

  test('joins backslash continuations', () => {
    const mk = 'V := 1.9.3\nbuild:\n\tcargo anypoint build-policy \\\n\t  --wasm=a.wasm \\\n\t  --min-runtime-version=$(V)\n'
    assert.deepEqual(declaredMinRuntime(mk), { source: 'flag', value: '1.9.3' })
  })

  test('ignores a flag that only appears in a comment or on another command', () => {
    const mk = 'MIN_FLEX_VERSION := 1.9.3\n# cargo anypoint build-policy --min-runtime-version=9.9.9\nbuild:\n\techo --min-runtime-version=8.8.8\n'
    assert.deepEqual(declaredMinRuntime(mk), { source: 'variable', value: '1.9.3' })
  })

  test('a variable without the flag is reported as such', () => {
    const mk = 'MIN_FLEX_VERSION := 1.9.3\nbuild:\n\tcargo anypoint build-policy --wasm=a.wasm\n'
    assert.deepEqual(declaredMinRuntime(mk), { source: 'variable', value: '1.9.3' })
  })

  test('nothing declared', () => {
    assert.deepEqual(declaredMinRuntime('build:\n\tcargo build\n'), { source: 'none', value: null })
  })

  test('a value that needs a shell call cannot be read', () => {
    const mk = 'build:\n\tcargo anypoint build-policy --min-runtime-version=$(shell cat v)\n'
    assert.deepEqual(declaredMinRuntime(mk), { source: 'flag', value: null })
  })

  test('?= does not override an earlier value, = and := do', () => {
    assert.equal(makeVariables('A := 1\nA ?= 2\n').A, '1')
    assert.equal(makeVariables('A := 1\nA = 3\n').A, '3')
    assert.equal(makeVariables('A ?= 2\n').A, '2')
    assert.equal(makeVariables('export A := 4\n').A, '4')
  })

  test('expandMakeValue resolves nested variables and strips quotes', () => {
    assert.equal(expandMakeValue('"$(A)"', { A: '${B}', B: '1.2.3' }), '1.2.3')
    assert.equal(expandMakeValue('$(MISSING)', {}), null)
  })

  test('cleanMakefile drops trailing comments', () => {
    assert.equal(cleanMakefile('A := 1 # note\n').trim(), 'A := 1')
  })
})

describe('built runtime version', () => {
  test('reads minRuntimeVersion from metadata.yaml', () => {
    assert.equal(builtMinRuntime('name: x\nminRuntimeVersion: 1.9.3\nother: 1\n'), '1.9.3')
    assert.equal(builtMinRuntime('minRuntimeVersion: "1.10.0"\n'), '1.10.0')
    assert.equal(builtMinRuntime('minRuntimeVersion: 1.9.3 # comment\n'), '1.9.3')
  })

  test('null when absent or nested', () => {
    assert.equal(builtMinRuntime('name: x\n'), null)
    assert.equal(builtMinRuntime('spec:\n  minRuntimeVersion: 1.9.3\n'), null)
  })

  test('packageName', () => {
    assert.equal(packageName('[package]\nname = "my-policy"\nversion = "1.0.0"\n'), 'my-policy')
    assert.equal(packageName('[workspace]\nmembers = []\n'), null)
  })
})

describe('findBuiltMetadata', () => {
  const built = (target, name) => {
    const path = join(target, 'wasm32-wasip1', 'release', name, 'implementation', 'metadata.yaml')
    write(path, 'minRuntimeVersion: 1.9.3\n')
    return path
  }

  test('finds the policy under CARGO_TARGET_DIR', () => {
    const root = scratch('drift-find')
    const crateDir = join(root, 'src', 'impl')
    mkdirSync(crateDir, { recursive: true })
    const path = built(join(root, 'target'), 'my_policy')
    assert.deepEqual(findBuiltMetadata({ crateDir, env: { CARGO_TARGET_DIR: join(root, 'target') } }), { path })
  })

  test('finds it two levels up, where a workspace Makefile points TARGET_DIR', () => {
    const root = scratch('drift-find-up')
    const crateDir = join(root, 'a', 'implementation')
    mkdirSync(crateDir, { recursive: true })
    const path = built(join(root, 'target'), 'p')
    assert.deepEqual(findBuiltMetadata({ crateDir, env: {} }), { path })
  })

  test('picks the crate by name when several policies were built', () => {
    const root = scratch('drift-find-many')
    const crateDir = join(root, 'impl')
    mkdirSync(crateDir, { recursive: true })
    built(join(root, 'target'), 'other_policy')
    const mine = built(join(root, 'target'), 'my_policy')
    const env = { CARGO_TARGET_DIR: join(root, 'target') }
    assert.deepEqual(findBuiltMetadata({ crateDir, env, crateName: 'my-policy' }), { path: mine })
    assert.match(findBuiltMetadata({ crateDir, env }).error, /could not tell which/)
  })

  test('reports a missing artifact', () => {
    const crateDir = scratch('drift-find-none')
    assert.match(findBuiltMetadata({ crateDir, env: {} }).error, /No built metadata\.yaml/)
  })
})

describe('tier1.min-runtime-version outcomes', () => {
  const flag = (value) => ({ source: 'flag', value })

  test('pass when they match', () => {
    assert.equal(runtimeOutcome({ declared: flag('1.9.3'), built: '1.9.3' }).status, 'pass')
  })

  test('fail when they differ, naming both', () => {
    const r = runtimeOutcome({ declared: flag('1.11.0'), built: '1.9.3' })
    assert.equal(r.status, 'fail')
    assert.match(r.message, /1\.9\.3/)
    assert.match(r.message, /1\.11\.0/)
  })

  test('fail with a hint when MIN_FLEX_VERSION is not passed to build-policy', () => {
    const r = runtimeOutcome({ declared: { source: 'variable', value: '1.9.3' }, built: '1.6.1' })
    assert.equal(r.status, 'fail')
    assert.match(r.message, /not passed --min-runtime-version/)
  })

  test('warn when the Makefile declares nothing', () => {
    const r = runtimeOutcome({ declared: { source: 'none', value: null }, built: '1.6.1' })
    assert.equal(r.status, 'warn')
    assert.match(r.message, /1\.6\.1/)
  })

  test('skipped when the declared value cannot be read', () => {
    assert.equal(runtimeOutcome({ declared: flag(null), built: '1.9.3' }).status, 'skipped')
    assert.equal(runtimeOutcome({ declared: { source: 'variable', value: null }, built: '1.9.3' }).status, 'skipped')
  })

  test('error when the built policy has no version', () => {
    assert.equal(runtimeOutcome({ declared: flag('1.9.3'), built: null }).status, 'error')
  })
})

const DIFF = `diff --git a/src/generated/config.rs b/src/generated/config.rs
index 111..222 100644
--- a/src/generated/config.rs
+++ b/src/generated/config.rs
@@ -3,2 +3,2 @@ pub struct Config {
-    pub old_field: u32,
-    pub another: String,
+    pub new_field: u32,
+    pub another: Option<String>,
@@ -20 +20 @@
-    pub x: u8,
+    pub x: u16,
`

describe('tier1.config-drift outcomes', () => {
  test('hunk locations and first changed lines', () => {
    assert.deepEqual(diffLocations(DIFF, 'src/generated/config.rs'), [
      { path: 'src/generated/config.rs', line: 3 },
      { path: 'src/generated/config.rs', line: 20 },
    ])
    assert.deepEqual(firstChangedLines(DIFF), [
      '-    pub old_field: u32,',
      '-    pub another: String,',
      '+    pub new_field: u32,',
      '+    pub another: Option<String>,',
    ])
  })

  test('an empty diff passes', () => {
    assert.equal(driftOutcome({ path: 'src/generated/config.rs', diff: '' }).status, 'pass')
    assert.equal(driftOutcome({ path: 'src/generated/config.rs', diff: '\n' }).status, 'pass')
  })

  test('a diff fails with the first lines in the message and details', () => {
    const r = driftOutcome({ path: 'src/generated/config.rs', diff: DIFF })
    assert.equal(r.status, 'fail')
    assert.match(r.message, /differs from what make build generates/)
    assert.match(r.message, /2 changed hunks/)
    assert.match(r.message, /-\s+pub old_field: u32,/)
    assert.ok(r.message.length <= 500)
    assert.equal(r.details.locations.length, 2)
    assert.match(r.details.log_excerpt, /pub new_field/)
  })

  test('the message stays within the contract limit for a very long diff', () => {
    const long = `@@ -1 +1 @@\n${'-x'.repeat(2000)}\n${'+y'.repeat(2000)}\n`
    assert.ok(driftOutcome({ path: 'src/generated/config.rs', diff: long }).message.length <= 500)
  })

  test('a single hunk reads as singular', () => {
    assert.match(driftOutcome({ path: 'p.rs', diff: '@@ -1 +1 @@\n-a\n+b\n' }).message, /1 changed hunk\)/)
  })
})

describe('config-gen output path', () => {
  test('parseConfigGenOutput keeps the file, parseConfigGenOutputDir the directory', () => {
    const mk = 'config-gen:\n\t@cargo anypoint config-gen --manifest ../d/gcl.yaml --output ./src/generated/config.rs\n'
    assert.equal(parseConfigGenOutput(mk), 'src/generated/config.rs')
    assert.equal(parseConfigGenOutputDir(mk), 'src/generated')
    assert.equal(parseConfigGenOutput('build:\n\tcargo build\n'), null)
    assert.equal(parseConfigGenOutputDir('config-gen:\n\tcargo anypoint config-gen -o config.rs\n'), null)
  })

  test('isSafeRelativePath', () => {
    assert.equal(isSafeRelativePath('src/generated/config.rs'), true)
    assert.equal(isSafeRelativePath('../x/config.rs'), false)
    assert.equal(isSafeRelativePath('a/../../b'), false)
    assert.equal(isSafeRelativePath('/etc/passwd'), false)
    assert.equal(isSafeRelativePath(''), false)
  })
})

describe('runDriftChecks with fake tools', () => {
  const crateWith = (makefile = MAKEFILE) => {
    const dir = scratch('drift-run')
    write(join(dir, 'Makefile'), makefile)
    write(join(dir, 'Cargo.toml'), '[package]\nname = "my-policy"\nversion = "1.0.0"\n')
    return dir
  }
  const metadata = (dir, version) =>
    write(join(dir, 'target', 'wasm32-wasip1', 'release', 'my_policy', 'implementation', 'metadata.yaml'), `minRuntimeVersion: ${version}\n`)
  const git = (map) => (args) => {
    const key = args[0]
    const r = map[key]
    return typeof r === 'function' ? r(args) : r
  }
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', timedOut: false, spawnError: null })

  test('both pass when the build matches the repo', async () => {
    const dir = crateWith()
    metadata(dir, '1.9.3')
    const out = await runDriftChecks({
      crateDir: dir,
      env: { CARGO_TARGET_DIR: join(dir, 'target') },
      deps: { git: git({ 'ls-files': ok('src/generated/config.rs\n'), diff: ok('') }) },
    })
    assert.equal(out[RUNTIME_CHECK_ID].status, 'pass')
    assert.equal(out[DRIFT_CHECK_ID].status, 'pass')
  })

  test('a different built version and a diff both fail, independently', async () => {
    const dir = crateWith()
    metadata(dir, '1.6.1')
    const out = await runDriftChecks({
      crateDir: dir,
      env: { CARGO_TARGET_DIR: join(dir, 'target') },
      deps: { git: git({ 'ls-files': ok('x\n'), diff: ok(DIFF) }) },
    })
    assert.equal(out[RUNTIME_CHECK_ID].status, 'fail')
    assert.equal(out[DRIFT_CHECK_ID].status, 'fail')
  })

  test('an uncommitted config.rs is skipped, and the diff is not asked for', async () => {
    const dir = crateWith()
    metadata(dir, '1.9.3')
    let diffed = false
    const out = await runDriftChecks({
      crateDir: dir,
      env: { CARGO_TARGET_DIR: join(dir, 'target') },
      deps: {
        git: git({
          'ls-files': ok(''),
          diff: () => {
            diffed = true
            return ok('')
          },
        }),
      },
    })
    assert.equal(out[DRIFT_CHECK_ID].status, 'skipped')
    assert.equal(diffed, false)
  })

  test('uses the Makefile output path, and refuses one outside the checkout', async () => {
    const seen = []
    const inside = crateWith('config-gen:\n\t@cargo anypoint config-gen --output ./gen/cfg.rs\n')
    metadata(inside, '1.9.3')
    await runDriftChecks({
      crateDir: inside,
      env: {},
      deps: {
        git: (args) => {
          seen.push(args)
          return ok(args[0] === 'ls-files' ? 'gen/cfg.rs\n' : '')
        },
      },
    })
    assert.equal(seen[0].at(-1), 'gen/cfg.rs')

    const outside = crateWith('config-gen:\n\t@cargo anypoint config-gen --output ../../x/config.rs\n')
    const out = await runDriftChecks({ crateDir: outside, env: {}, deps: { git: git({}) } })
    assert.equal(out[DRIFT_CHECK_ID].status, 'error')
    assert.match(out[DRIFT_CHECK_ID].message, /outside the checkout/)
  })

  test('git failures are errors, never fail', async () => {
    const dir = crateWith()
    metadata(dir, '1.9.3')
    const bad = (r) => runDriftChecks({ crateDir: dir, env: { CARGO_TARGET_DIR: join(dir, 'target') }, deps: { git: () => r } })
    assert.equal((await bad({ code: 128, stdout: '', stderr: 'fatal', timedOut: false, spawnError: null }))[DRIFT_CHECK_ID].status, 'error')
    assert.equal((await bad({ code: null, stdout: '', stderr: '', timedOut: true, spawnError: null }))[DRIFT_CHECK_ID].status, 'error')
    assert.equal((await bad({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT' }))[DRIFT_CHECK_ID].status, 'error')
  })

  test('a thrown exception becomes an error for that check only', async () => {
    const dir = crateWith()
    metadata(dir, '1.9.3')
    const out = await runDriftChecks({
      crateDir: dir,
      env: { CARGO_TARGET_DIR: join(dir, 'target') },
      deps: {
        git: () => {
          throw new Error('boom')
        },
      },
    })
    assert.equal(out[RUNTIME_CHECK_ID].status, 'pass')
    assert.equal(out[DRIFT_CHECK_ID].status, 'error')
    assert.match(out[DRIFT_CHECK_ID].message, /boom/)
  })

  test('no built metadata is an error for the runtime check', async () => {
    const dir = crateWith()
    const out = await runDriftChecks({ crateDir: dir, env: {}, deps: { git: git({ 'ls-files': ok(''), diff: ok('') }) } })
    assert.equal(out[RUNTIME_CHECK_ID].status, 'error')
  })

  test('no Makefile is an error for the runtime check', async () => {
    const dir = scratch('drift-nomk')
    const out = await runDriftChecks({ crateDir: dir, env: {}, deps: { git: git({ 'ls-files': ok(''), diff: ok('') }) } })
    assert.equal(out[RUNTIME_CHECK_ID].status, 'error')
  })
})

describe('runDriftChecks with real git', () => {
  const gitIn = (cwd, ...args) =>
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
    })

  const repo = () => {
    const root = scratch('drift-git')
    const crate = join(root, 'impl')
    write(join(crate, 'Makefile'), MAKEFILE)
    write(join(crate, 'Cargo.toml'), '[package]\nname = "my-policy"\nversion = "1.0.0"\n')
    write(join(crate, 'src', 'generated', 'config.rs'), 'pub struct Config {\n    pub a: u32,\n}\n')
    gitIn(root, 'init', '-q')
    gitIn(root, 'add', '-A')
    gitIn(root, 'commit', '-q', '-m', 'init')
    write(join(crate, 'target', 'wasm32-wasip1', 'release', 'my_policy', 'implementation', 'metadata.yaml'), 'minRuntimeVersion: 1.9.3\n')
    return crate
  }
  const run = (crate) => runDriftChecks({ crateDir: crate, env: { PATH: process.env.PATH, CARGO_TARGET_DIR: join(crate, 'target') } })

  test('an untouched config.rs passes', async () => {
    const out = await run(repo())
    assert.equal(out[DRIFT_CHECK_ID].status, 'pass')
    assert.equal(out[RUNTIME_CHECK_ID].status, 'pass')
  })

  test('a config.rs the build rewrote differs, and the first lines are reported', async () => {
    const crate = repo()
    write(join(crate, 'src', 'generated', 'config.rs'), 'pub struct Config {\n    pub a: String,\n}\n')
    const r = (await run(crate))[DRIFT_CHECK_ID]
    assert.equal(r.status, 'fail')
    assert.match(r.message, /-\s+pub a: u32,/)
    assert.match(r.message, /\+\s+pub a: String,/)
    assert.deepEqual(r.details.locations, [{ path: 'src/generated/config.rs', line: 2 }])
  })

  test('a change elsewhere in the tree (the prep edits Cargo.toml) is not drift', async () => {
    const crate = repo()
    write(join(crate, 'Cargo.toml'), '[package]\nname = "my-policy"\nversion = "9.9.9"\n')
    assert.equal((await run(crate))[DRIFT_CHECK_ID].status, 'pass')
  })

  test('a config.rs that is not committed is skipped', async () => {
    const crate = repo()
    gitIn(crate, 'rm', '-q', '--cached', 'src/generated/config.rs')
    assert.equal((await run(crate))[DRIFT_CHECK_ID].status, 'skipped')
  })

  test('outside any git repository it is an error, not a fail', async () => {
    const dir = scratch('drift-nogit')
    write(join(dir, 'Makefile'), MAKEFILE)
    const r = (await runDriftChecks({ crateDir: dir, env: { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: tmpdir() } }))[DRIFT_CHECK_ID]
    assert.equal(r.status, 'error')
  })
})

describe('catalogue', () => {
  test('both checks are listed, tier 1, shipping as warn', () => {
    const cat = loadCatalogue()
    for (const id of DRIFT_CHECK_IDS) {
      const c = cat.checks.find((x) => x.check_id === id)
      assert.ok(c, `${id} is in the catalogue`)
      assert.equal(c.tier, 1)
      assert.equal(c.default_action, 'warn')
    }
  })

  test('the crate runner reports both', () => {
    for (const id of DRIFT_CHECK_IDS) assert.ok(CRATE_CHECK_IDS.includes(id))
  })
})
