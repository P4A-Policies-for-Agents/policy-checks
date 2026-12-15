// Shared contract loader. Used by scripts/validate.mjs and the tests so both
// check the same rules. Lives at the repo root so nothing here is bundled into
// P4A or the submitter's build.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const read = (rel) => JSON.parse(readFileSync(join(root, rel), 'utf8'))

export const CHECK_ID_RE = /^tier[0-2]\.[a-z0-9]+(-[a-z0-9]+)*$/

// Checks allowed to default to send_back. Everything else ships as warn and is
// promoted by adding it here in its own change (Phase 2 calibration, #1386).
// Keep this list short: a blocker check must be calibrated first.
export const ENFORCED_AT_LAUNCH = new Set(['tier1.build'])

const ajv = new Ajv2020({ allErrors: true, strict: true })
addFormats(ajv)

const catalogueSchema = read('schema/catalogue.schema.json')
const payloadSchema = read('schema/check-run-payload.schema.json')

const validateCatalogueSchema = ajv.compile(catalogueSchema)
const validatePayloadSchema = ajv.compile(payloadSchema)

export const loadCatalogue = () => read('checks/catalogue.json')

const fmt = (errors) =>
  (errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')

/**
 * Validate a catalogue document. Returns a list of problems (empty = valid).
 */
export function checkCatalogue(doc) {
  const problems = []
  if (!validateCatalogueSchema(doc)) {
    problems.push(`schema: ${fmt(validateCatalogueSchema.errors)}`)
    return problems
  }

  const seen = new Set()
  for (const check of doc.checks) {
    if (seen.has(check.check_id)) {
      problems.push(`duplicate check_id ${check.check_id}`)
    }
    seen.add(check.check_id)

    const tierPrefix = check.check_id.split('.')[0]
    if (tierPrefix !== `tier${check.tier}`) {
      problems.push(`${check.check_id} has tier ${check.tier}, id says ${tierPrefix}`)
    }

    if (check.default_action === 'send_back' && !ENFORCED_AT_LAUNCH.has(check.check_id)) {
      problems.push(
        `${check.check_id} defaults to send_back but is not in ENFORCED_AT_LAUNCH; new checks ship as warn`,
      )
    }
  }
  return problems
}

/**
 * Validate a check-run payload (the body a runner posts back to P4A).
 * Returns a list of problems (empty = valid).
 */
export function checkPayload(doc) {
  if (!validatePayloadSchema(doc)) return [`schema: ${fmt(validatePayloadSchema.errors)}`]
  // Tier-0 checks are evaluated by P4A at submit time and never reported by a runner.
  const tier0 = (doc.results ?? []).filter((r) => r.check_id.startsWith('tier0.')).map((r) => r.check_id)
  return tier0.map((id) => `${id} is tier 0; runners must not report tier-0 checks`)
}
