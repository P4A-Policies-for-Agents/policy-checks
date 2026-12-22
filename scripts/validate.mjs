// Validates checks/catalogue.json against the published schema and the
// promotion rules in scripts/contract.mjs. Exits non-zero on any problem.

import { checkCatalogue, loadCatalogue } from './contract.mjs'
import { denyIgnoreProblems, loadDenyConfig } from './deny-config.mjs'

const catalogueProblems = checkCatalogue(loadCatalogue()).map((p) => `catalogue: ${p}`)
const denyProblems = denyIgnoreProblems(loadDenyConfig()).map((p) => `deny.toml: ${p}`)
const problems = [...catalogueProblems, ...denyProblems]

if (problems.length > 0) {
  for (const p of problems) console.error(p)
  process.exit(1)
}

console.log('catalogue ok')
console.log('deny.toml ok')
