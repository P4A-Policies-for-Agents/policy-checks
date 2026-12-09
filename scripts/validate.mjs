// Validates checks/catalogue.json against the published schema and the
// promotion rules in scripts/contract.mjs. Exits non-zero on any problem.

import { checkCatalogue, loadCatalogue } from './contract.mjs'

const problems = checkCatalogue(loadCatalogue())

if (problems.length > 0) {
  for (const p of problems) console.error(`catalogue: ${p}`)
  process.exit(1)
}

console.log('catalogue ok')
