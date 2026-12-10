import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DUMMY_GROUP_ID,
  PolicyShapeError,
  buildGeneratedModContents,
  collectGclPropertyNames,
  ensureGeneratedModFile,
  findRustKeywordCollisions,
  keywordCollisionMessage,
  parseConfigGenOutputDir,
  patchGclCp,
  pinMakefileMetadata,
  prepareUnifiedPolicy,
  repointTargetDir,
  rewriteCargoGroupId,
  stripBuildPolicyOrgArg,
} from '../scripts/build-prep.mjs'

const CARGO_TOML = `[package]
name = "p"
version = "0.1.0"

[package.metadata.anypoint]
group_id = "11111111-2222-3333-4444-555555555555"
`

function policyDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'build-prep-test-'))
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, body)
  }
  return dir
}

describe('stripBuildPolicyOrgArg', () => {
  test('drops $(ORG_ARG) and --org-id from build-policy lines only', () => {
    const mk = 'build:\n\tcargo anypoint build-policy $(ORG_ARG) --org-id abc\n\techo --org-id stays\n'
    const out = stripBuildPolicyOrgArg(mk)
    assert.match(out, /cargo anypoint build-policy\n/)
    assert.doesNotMatch(out, /ORG_ARG|--org-id abc/)
    assert.match(out, /echo --org-id stays/)
  })
})

describe('parseConfigGenOutputDir', () => {
  test('returns the parent of the -o path', () => {
    assert.equal(parseConfigGenOutputDir('gen:\n\tcargo anypoint config-gen -o src/generated/config.rs\n'), 'src/generated')
  })
  test('returns null when the output is at the root or absent', () => {
    assert.equal(parseConfigGenOutputDir('gen:\n\tcargo anypoint config-gen -o config.rs\n'), null)
    assert.equal(parseConfigGenOutputDir('build:\n\tcargo build\n'), null)
  })
})

describe('buildGeneratedModContents', () => {
  test('declares each generated module, sorted, skipping mod.rs and non-identifiers', () => {
    assert.equal(
      buildGeneratedModContents(['config.rs', 'mod.rs', 'a_b.rs', 'bad-name.rs', 'notes.txt']),
      'pub mod a_b;\npub mod config;\n',
    )
  })
  test('returns null when there is nothing to declare', () => {
    assert.equal(buildGeneratedModContents(['mod.rs']), null)
  })
})

describe('rust keyword collisions', () => {
  test('flags property names whose snake_case form is a keyword', () => {
    const found = findRustKeywordCollisions(['type', 'fooBar', 'match', 'Type'])
    assert.deepEqual(found, [
      { name: 'type', keyword: 'type' },
      { name: 'match', keyword: 'match' },
      { name: 'Type', keyword: 'type' },
    ])
  })
  test('collects property keys at every depth of a gcl.yaml document', () => {
    const doc = {
      spec: { properties: { outer: { properties: { inner: {} } } } },
      properties: { top: {} },
    }
    assert.deepEqual(collectGclPropertyNames(doc).sort(), ['inner', 'outer', 'top'])
  })
  test('message names the property and suggests a rename', () => {
    const msg = keywordCollisionMessage([{ name: 'type', keyword: 'type' }])
    assert.match(msg, /'type'/)
    assert.match(msg, /fieldType/)
    assert.equal(keywordCollisionMessage([]), null)
  })
})

describe('Makefile rewrites', () => {
  test('patchGclCp makes a hardcoded gcl.yaml copy probe every known location', () => {
    const mk = '\tcp target/definition/gcl.yaml definition/gcl.yaml\n'
    const out = patchGclCp(mk)
    assert.notEqual(out, mk)
    assert.match(out, /for p in target\/definition\/gcl\.yaml/)
    assert.match(out, /cp "\$\$SRC" definition\/gcl\.yaml/)
  })
  test('patchGclCp leaves unrelated copies alone', () => {
    const mk = '\tcp README.md dist/README.md\n'
    assert.equal(patchGclCp(mk), mk)
  })
  test('repointTargetDir moves a stock TARGET_DIR to cargo’s target directory', () => {
    const mk = 'TARGET_DIR := ../../target/definition/\n'
    assert.equal(repointTargetDir(mk, '/cargo/target'), 'TARGET_DIR := /cargo/target/definition/\n')
  })
  test('pinMakefileMetadata replaces $(shell …) metadata with read values', () => {
    const mk = 'DEFINITION_NAME = $(shell anypoint-cli-v4 pdk policy-project definition get gcl-metadata-name)\nCRATE_NAME = $(shell cargo anypoint get-name)\n'
    const out = pinMakefileMetadata(mk, { definitionName: 'my-policy', crateName: 'my_crate' })
    assert.match(out, /^DEFINITION_NAME := my-policy$/m)
    assert.match(out, /^CRATE_NAME := my_crate$/m)
  })
})

describe('DUMMY_GROUP_ID', () => {
  // The PDK plugin rejects the nil UUID ("Invalid group-id") and accepts any
  // UUID with a version (1-5) and RFC 4122 variant (8-b). See #1413.
  test('is a well-formed UUID with a version and variant, not the nil UUID', () => {
    assert.match(DUMMY_GROUP_ID, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.notEqual(DUMMY_GROUP_ID, '00000000-0000-0000-0000-000000000000')
  })
})

describe('rewriteCargoGroupId', () => {
  test('replaces an existing group_id', () => {
    const out = rewriteCargoGroupId(CARGO_TOML, DUMMY_GROUP_ID)
    assert.match(out, new RegExp(`group_id = "${DUMMY_GROUP_ID}"`))
    assert.doesNotMatch(out, /11111111/)
  })
  test('adds the key when the section exists without it', () => {
    const out = rewriteCargoGroupId('[package]\nname = "p"\n\n[package.metadata.anypoint]\nother = 1\n', DUMMY_GROUP_ID)
    assert.match(out, new RegExp(`\\[package\\.metadata\\.anypoint\\]\\ngroup_id = "${DUMMY_GROUP_ID}"`))
    assert.match(out, /other = 1/)
  })
  test('adds the whole section when it is missing', () => {
    const out = rewriteCargoGroupId('[package]\nname = "p"', DUMMY_GROUP_ID)
    assert.match(out, new RegExp(`\\[package\\.metadata\\.anypoint\\]\\ngroup_id = "${DUMMY_GROUP_ID}"\\n$`))
  })
})

describe('prepareUnifiedPolicy', () => {
  const makefile = [
    'TARGET_DIR := ../../target/definition/',
    'DEFINITION_NAME = $(shell anypoint-cli-v4 pdk policy-project definition get gcl-metadata-name)',
    'build:',
    '\tcargo anypoint build-policy $(ORG_ARG) --org-id x',
    'gen:',
    '\tcargo anypoint config-gen -o src/generated/config.rs',
    '',
  ].join('\n')

  function fakeDeps(overrides = {}) {
    const calls = []
    const deps = {
      log: () => {},
      probeCargoTargetDir: async () => '/cargo/target',
      makeTargetExists: async (t) => (calls.push(['exists', t]), t === 'build-asset-files'),
      runMakeTarget: async (t) => (calls.push(['run', t]), { code: 0, timedOut: false }),
      readMeta: async () => ({ definitionName: 'my-policy', definitionNamespace: 'ns', crateName: 'my_crate' }),
      ...overrides,
    }
    return { deps, calls }
  }

  test('runs the worker prep: dummy group id, patched Makefile, generated module, pinned metadata', async () => {
    const dir = policyDir({
      'Cargo.toml': CARGO_TOML,
      Makefile: makefile,
      'definition/gcl.yaml': 'spec:\n  properties:\n    fieldType: {}\n',
    })
    try {
      const { deps, calls } = fakeDeps({
        runMakeTarget: async (t) => {
          calls.push(['run', t])
          // Stand in for config-gen writing its output.
          mkdirSync(join(dir, 'src/generated'), { recursive: true })
          writeFileSync(join(dir, 'src/generated/config.rs'), '// generated\n')
          return { code: 0, timedOut: false }
        },
      })
      await prepareUnifiedPolicy(dir, deps)

      assert.match(readFileSync(join(dir, 'Cargo.toml'), 'utf8'), new RegExp(DUMMY_GROUP_ID))
      const mk = readFileSync(join(dir, 'Makefile'), 'utf8')
      assert.match(mk, /TARGET_DIR := \/cargo\/target\/definition\//)
      assert.match(mk, /^DEFINITION_NAME := my-policy$/m)
      assert.doesNotMatch(mk, /--org-id x/)
      assert.equal(readFileSync(join(dir, 'src/generated/mod.rs'), 'utf8'), 'pub mod config;\n')
      assert.deepEqual(calls.filter(([k]) => k === 'run'), [['run', 'build-asset-files']])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a Rust keyword property is a policy shape error, before any make target runs', async () => {
    const dir = policyDir({
      'Cargo.toml': CARGO_TOML,
      Makefile: makefile,
      'definition/gcl.yaml': 'spec:\n  properties:\n    type:\n      type: string\n',
    })
    try {
      const { deps, calls } = fakeDeps()
      await assert.rejects(prepareUnifiedPolicy(dir, deps), (err) => {
        assert.ok(err instanceof PolicyShapeError)
        assert.match(err.message, /reserved keyword/)
        return true
      })
      assert.deepEqual(calls.filter(([k]) => k === 'run'), [])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('skips build-asset-files when the Makefile has no such target', async () => {
    const dir = policyDir({ 'Cargo.toml': CARGO_TOML, Makefile: 'build:\n\tcargo build\n' })
    try {
      const { deps, calls } = fakeDeps({ makeTargetExists: async () => false })
      await prepareUnifiedPolicy(dir, deps)
      assert.deepEqual(calls.filter(([k]) => k === 'run'), [])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a failing build-asset-files is a policy shape error', async () => {
    const dir = policyDir({ 'Cargo.toml': CARGO_TOML, Makefile: makefile })
    try {
      const { deps } = fakeDeps({ runMakeTarget: async () => ({ code: 2, timedOut: false }) })
      await assert.rejects(prepareUnifiedPolicy(dir, deps), PolicyShapeError)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a timed-out build-asset-files is an infrastructure error, not a policy error', async () => {
    const dir = policyDir({ 'Cargo.toml': CARGO_TOML, Makefile: makefile })
    try {
      const { deps } = fakeDeps({ runMakeTarget: async () => ({ code: null, timedOut: true }) })
      await assert.rejects(prepareUnifiedPolicy(dir, deps), (err) => {
        assert.ok(!(err instanceof PolicyShapeError))
        return /timed out/.test(err.message)
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('ensureGeneratedModFile', () => {
  test('does not overwrite an existing mod.rs', () => {
    const dir = policyDir({
      Makefile: 'gen:\n\tcargo anypoint config-gen -o src/generated/config.rs\n',
      'src/generated/config.rs': '',
      'src/generated/mod.rs': 'pub mod keep;\n',
    })
    try {
      assert.equal(ensureGeneratedModFile(dir), null)
      assert.equal(readFileSync(join(dir, 'src/generated/mod.rs'), 'utf8'), 'pub mod keep;\n')
      assert.ok(existsSync(join(dir, 'src/generated/config.rs')))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
