// Build preparation for a unified PDK policy. This mirrors the P4A worker's
// build prep (`buildPolicy` and its helpers in worker/index.ts), so a policy
// that builds in P4A also builds here and the other way round. Keep the two in
// step: a change to the worker's prep is a change here, with a test.
//
// Everything here works on the submitter's files, and only reads and rewrites
// files under the policy directory. Anything that runs a command (make, cargo,
// anypoint-cli-v4) is injected through `deps`, so the tests never need the PDK
// toolchain.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * The group id every check build uses. No real Anypoint org is involved.
 * It must be a well-formed UUID with a version and variant: the PDK plugin
 * (1.11) rejects the nil UUID with "Invalid group-id", and `make build` runs
 * `build-asset-files`, which checks it (#1413). The check is on the format
 * only, so this works offline.
 */
export const DUMMY_GROUP_ID = '00000000-0000-4000-8000-000000000000'

/** A problem with the policy itself (as opposed to the check's infrastructure). */
export class PolicyShapeError extends Error {}

// ---------------------------------------------------------------------------
// Pure helpers (worker: same names unless noted)
// ---------------------------------------------------------------------------

/** Strip `$(ORG_ARG)` / `--org-id` from `cargo anypoint build-policy` lines (#215). */
export function stripBuildPolicyOrgArg(makefile) {
  const lines = makefile.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!/\bcargo\s+anypoint\s+build-policy\b/.test(line)) continue
    let next = line
      .replace(/\s*\$\(ORG_ARG\)/g, '')
      .replace(/\s*--(?:org-id|orgId)(?:=\S+|\s+\S+)/g, '')
    next = next.replace(/[ \t]{2,}/g, ' ')
    if (next !== line) lines[i] = next
  }
  return lines.join('\n')
}

/** The `--output` path of the `cargo anypoint config-gen` line, without a leading `./`, or null. */
export function parseConfigGenOutput(makefile) {
  for (const line of makefile.split('\n')) {
    if (!/\bcargo\s+anypoint\s+config-gen\b/.test(line)) continue
    const m = line.match(/\s(?:-o|--output)(?:=|\s+)("[^"]+"|\S+)/)
    if (!m) continue
    return m[1].replace(/^"|"$/g, '').replace(/^\.\//, '')
  }
  return null
}

/** Parent dir of the `cargo anypoint config-gen` output, or null (#637). */
export function parseConfigGenOutputDir(makefile) {
  const out = parseConfigGenOutput(makefile)
  if (out === null) return null
  const dir = out.includes('/') ? out.slice(0, out.lastIndexOf('/')) : ''
  return dir === '' || dir === '.' ? null : dir
}

/** `mod.rs` contents declaring every generated `.rs` file, or null (#640). */
export function buildGeneratedModContents(fileNames) {
  const mods = fileNames
    .filter((f) => f.endsWith('.rs') && f !== 'mod.rs')
    .map((f) => f.slice(0, -'.rs'.length))
    .filter((stem) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(stem))
    .sort()
  if (mods.length === 0) return null
  return mods.map((m) => `pub mod ${m};`).join('\n') + '\n'
}

/** Rust reserved words that config-gen emits unescaped as struct fields (#662). */
export const RUST_KEYWORDS = new Set([
  'as', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern', 'false', 'fn', 'for',
  'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return',
  'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where',
  'while', 'async', 'await', 'dyn', 'abstract', 'become', 'box', 'do', 'final', 'macro',
  'override', 'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try',
])

/** Every key of every `properties:` map in a parsed gcl.yaml (#662). */
export function collectGclPropertyNames(doc) {
  const names = []
  const isMap = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (!isMap(node)) return
    const props = node.properties
    if (isMap(props)) {
      for (const key of Object.keys(props)) {
        names.push(key)
        walk(props[key])
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'properties') continue
      walk(value)
    }
  }
  walk(doc)
  return names
}

/** Property names whose snake_case form is a Rust keyword (#662). */
export function findRustKeywordCollisions(names) {
  const snakeCase = (s) =>
    s
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
      .replace(/[-\s]+/g, '_')
      .toLowerCase()
  const seen = new Set()
  const collisions = []
  for (const name of names) {
    if (seen.has(name)) continue
    seen.add(name)
    const kw = snakeCase(name)
    if (RUST_KEYWORDS.has(kw)) collisions.push({ name, keyword: kw })
  }
  return collisions
}

/** The worker's #662 error message for a set of collisions, or null. */
export function keywordCollisionMessage(collisions) {
  if (collisions.length === 0) return null
  const detail = collisions
    .map((c) => (c.name === c.keyword ? `'${c.name}'` : `'${c.name}' → '${c.keyword}'`))
    .join(', ')
  return (
    `gcl.yaml has a config property whose name collides with a Rust reserved keyword: ${detail}. ` +
    `cargo anypoint config-gen emits an invalid Rust struct field for it and aborts codegen. ` +
    `Rename the property (e.g. 'type' → 'fieldType') in definition/gcl.yaml.`
  )
}

const GCL_CANDIDATES = [
  'target/definition/gcl.yaml',
  'target/definition-dev/gcl.yaml',
  'definition/target/gcl.yaml',
  'definition/target/definition/gcl.yaml',
]

/**
 * Make the Makefile's `cp ".../gcl.yaml" <dst>` line probe every known
 * location (worker: patchPdkMakefileGclCp). Returns the new text, unchanged
 * when no line matched.
 */
export function patchGclCp(makefile) {
  const probe = GCL_CANDIDATES.join(' ')
  const replacement = (dst, prefix) =>
    `${prefix}SRC=""; ` +
    `for p in ${probe}; do ` +
    `  [ -f "$$p" ] && SRC="$$p" && break; ` +
    `done; ` +
    `if [ -z "$$SRC" ]; then ` +
    `  anypoint-cli-v4 pdk policy-project build-asset-files >/dev/null 2>&1 || true; ` +
    `  for p in ${probe}; do ` +
    `    [ -f "$$p" ] && SRC="$$p" && break; ` +
    `  done; ` +
    `fi; ` +
    `[ -n "$$SRC" ] || { echo "gcl.yaml not found in any known location" >&2; exit 1; }; ` +
    `cp "$$SRC" ${dst}`

  const lines = makefile.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!/^\t/.test(line)) continue
    if (!/\bcp\s+/.test(line)) continue
    const hardcoded = line.match(
      /^(\t@?)cp\s+("?(?:target|definition\/target)[^"\s]*\/gcl\.yaml"?)\s+(\S+|"[^"]*")\s*$/,
    )
    if (hardcoded) {
      lines[i] = replacement(hardcoded[3], hardcoded[1])
      continue
    }
    const viaVar = line.match(
      /^(\t@?)cp\s+("\$\([A-Z_]*GCL[A-Z_]*\)"|"\$\{[A-Z_]*GCL[A-Z_]*\}")\s+(\S+|"[^"]*")\s*$/,
    )
    if (viaVar) lines[i] = replacement(viaVar[3], viaVar[1])
  }
  return lines.join('\n')
}

const MAKEFILE_TARGET_DIR_RE = /^(\s*TARGET_DIR\s*[:?]?=\s*)((?:\.\.\/)+target\/)([^\s]*)/m

/** Point a stock `TARGET_DIR := ../../target/...` at cargo's real target dir (#13). */
export function repointTargetDir(makefile, cargoTargetDir) {
  const m = makefile.match(MAKEFILE_TARGET_DIR_RE)
  if (!m) return makefile
  return makefile.replace(MAKEFILE_TARGET_DIR_RE, `${m[1]}${cargoTargetDir}/${m[3]}`)
}

/** Replace `$(shell ...)` metadata lines with values read once (worker: pinPdkMakefileMetadata). */
export function pinMakefileMetadata(makefile, meta) {
  const replacements = [
    [/^DEFINITION_NAME\s*=\s*\$\(shell[^)]*\)\s*$/m, meta.definitionName, 'DEFINITION_NAME'],
    [/^DEFINITION_NAMESPACE\s*=\s*\$\(shell[^)]*\)\s*$/m, meta.definitionNamespace, 'DEFINITION_NAMESPACE'],
    [/^CRATE_NAME\s*=\s*\$\(shell[^)]*\)\s*$/m, meta.crateName, 'CRATE_NAME'],
  ]
  let src = makefile
  for (const [re, value, key] of replacements) {
    if (!value) continue
    if (re.test(src)) src = src.replace(re, `${key} := ${value}`)
  }
  return src
}

/** Set `[package.metadata.anypoint] group_id`, adding the section or key if missing. */
export function rewriteCargoGroupId(cargoToml, newGroupId) {
  const sectionRe = /(\[package\.metadata\.anypoint\][\s\S]*?)(?=\n\[|$)/
  const match = cargoToml.match(sectionRe)
  if (!match) {
    const sep = cargoToml.endsWith('\n') ? '' : '\n'
    return `${cargoToml}${sep}\n[package.metadata.anypoint]\ngroup_id = "${newGroupId}"\n`
  }
  const section = match[1]
  if (/^\s*group_id\s*=/m.test(section)) {
    const rewritten = section.replace(/^\s*group_id\s*=\s*"[^"]*"/m, `group_id = "${newGroupId}"`)
    return cargoToml.replace(section, rewritten)
  }
  const rewritten = section.replace(
    /\[package\.metadata\.anypoint\]\n?/,
    `[package.metadata.anypoint]\ngroup_id = "${newGroupId}"\n`,
  )
  return cargoToml.replace(section, rewritten)
}

// ---------------------------------------------------------------------------
// File-system steps
// ---------------------------------------------------------------------------

function rewriteFile(path, fn) {
  if (!existsSync(path)) return false
  const before = readFileSync(path, 'utf8')
  const after = fn(before)
  if (after === before) return false
  writeFileSync(path, after, 'utf8')
  return true
}

/** Parse definition/gcl.yaml and throw PolicyShapeError on a keyword collision. */
export async function assertNoRustKeywordPropertyNames(policyDir) {
  const gclPath = join(policyDir, 'definition', 'gcl.yaml')
  if (!existsSync(gclPath)) return
  // Loaded lazily so that importing this module never needs node_modules.
  const { load } = await import('js-yaml')
  let doc
  try {
    doc = load(readFileSync(gclPath, 'utf8'))
  } catch {
    return // malformed YAML: the build surfaces the real parse error
  }
  const message = keywordCollisionMessage(findRustKeywordCollisions(collectGclPropertyNames(doc)))
  if (message) throw new PolicyShapeError(message)
}

export function ensureConfigGenOutputDir(policyDir) {
  const mkPath = join(policyDir, 'Makefile')
  if (!existsSync(mkPath)) return null
  const dir = parseConfigGenOutputDir(readFileSync(mkPath, 'utf8')) ?? 'src/generated'
  mkdirSync(join(policyDir, dir), { recursive: true })
  return dir
}

export function ensureGeneratedModFile(policyDir) {
  const mkPath = join(policyDir, 'Makefile')
  const dir = existsSync(mkPath)
    ? (parseConfigGenOutputDir(readFileSync(mkPath, 'utf8')) ?? 'src/generated')
    : 'src/generated'
  const absDir = join(policyDir, dir)
  if (!existsSync(absDir)) return null
  const modPath = join(absDir, 'mod.rs')
  if (existsSync(modPath)) return null
  const contents = buildGeneratedModContents(readdirSync(absDir))
  if (contents === null) return null
  writeFileSync(modPath, contents, 'utf8')
  return `${dir}/mod.rs`
}

export function stageGeneratedGclYaml(policyDir) {
  const source = GCL_CANDIDATES.map((rel) => join(policyDir, rel)).find((abs) => existsSync(abs))
  if (!source) return null
  for (const rel of GCL_CANDIDATES) {
    const dst = join(policyDir, rel)
    if (dst === source || existsSync(dst)) continue
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(source, dst)
  }
  return source
}

/**
 * Run the worker's prep, in the worker's order, on a cloned unified policy.
 *
 * deps:
 *   log(line)                     progress line for the build log
 *   probeCargoTargetDir()         -> absolute target dir, or undefined
 *   makeTargetExists(target)      -> boolean
 *   runMakeTarget(target)         -> { code, timedOut }
 *   readMeta()                    -> { definitionName?, definitionNamespace?, crateName? }
 *
 * Throws PolicyShapeError for a policy problem (reported as fail) and Error
 * for anything else (reported as error). Returns nothing.
 */
export async function prepareUnifiedPolicy(policyDir, deps, { groupId = DUMMY_GROUP_ID } = {}) {
  const log = deps.log ?? (() => {})
  const mkPath = join(policyDir, 'Makefile')

  await assertNoRustKeywordPropertyNames(policyDir)

  if (rewriteFile(join(policyDir, 'Cargo.toml'), (s) => rewriteCargoGroupId(s, groupId))) {
    log(`prep: set Cargo.toml group_id to ${groupId}`)
  }
  if (rewriteFile(mkPath, patchGclCp)) log('prep: patched the Makefile gcl.yaml copy')

  const cargoTargetDir = await deps.probeCargoTargetDir()
  if (cargoTargetDir && rewriteFile(mkPath, (s) => repointTargetDir(s, cargoTargetDir))) {
    log(`prep: pointed TARGET_DIR at ${cargoTargetDir}`)
  }
  if (rewriteFile(mkPath, stripBuildPolicyOrgArg)) log('prep: removed --org-id from build-policy')

  if (!(await deps.makeTargetExists('build-asset-files'))) return

  const outDir = ensureConfigGenOutputDir(policyDir)
  if (outDir) log(`prep: ensured ${outDir}/ exists`)
  const assets = await deps.runMakeTarget('build-asset-files')
  if (assets.timedOut) throw new Error('make build-asset-files timed out')
  if (assets.code !== 0) throw new PolicyShapeError(`make build-asset-files failed (exit ${assets.code}).`)
  const mod = ensureGeneratedModFile(policyDir)
  if (mod) log(`prep: wrote ${mod}`)
  stageGeneratedGclYaml(policyDir)
  const meta = await deps.readMeta()
  if (rewriteFile(mkPath, (s) => pinMakefileMetadata(s, meta))) log('prep: pinned Makefile metadata')
}
