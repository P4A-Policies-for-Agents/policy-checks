// Produces results.json for one run.
//
// PLACEHOLDER (#1373): the build check lands with #1374. Until then every check
// in the catalogue is reported as `skipped`, which P4A stores but never acts on.
// This job holds no id-token permission and no secrets; the report job (the
// only one that can mint an OIDC token) just forwards the file.

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

export function loadCatalogue() {
  return JSON.parse(readFileSync(join(root, 'checks/catalogue.json'), 'utf8'))
}

export function buildPlaceholderPayload(catalogue = loadCatalogue()) {
  return {
    engine_version: catalogue.engine_version,
    results: catalogue.checks.map((c) => ({
      check_id: c.check_id,
      check_version: c.check_version,
      status: 'skipped',
      severity: c.severity,
      message: `${c.check_id} is not implemented in this runner yet.`,
    })),
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = process.argv[2] ?? 'results.json'
  writeFileSync(out, `${JSON.stringify(buildPlaceholderPayload(), null, 2)}\n`)
  console.log(`wrote ${out}`)
}
