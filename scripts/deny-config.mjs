// Rules for the reviewed advisory ignore list in checks/deny.toml (#1539).
//
// `[advisories] ignore` is empty by default. An entry is added only when the advisory reaches a
// policy solely through a PDK crate (`pdk`, `pdk-*`) and no PDK release fixes it, so the author
// has nothing to change. Every entry is a table with an `id` and a `reason`, and the reason names
// the PDK crate on the path. Advisories that are not listed keep failing, including ones that come
// from the policy's own dependencies.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'smol-toml'

export const DENY_TOML = join(dirname(fileURLToPath(import.meta.url)), '..', 'checks', 'deny.toml')

const ADVISORY_ID_RE = /^RUSTSEC-\d{4}-\d{4}$/
/** The reason must name the PDK crate the advisory comes through, e.g. `pdk-jwt-lib`. */
const PDK_CRATE_IN_REASON_RE = /(^|[^a-z0-9-])pdk(-[a-z0-9]+)*($|[^a-z0-9-])/

export function loadDenyConfig(path = DENY_TOML) {
  return parse(readFileSync(path, 'utf8'))
}

/** Problems with the advisory ignore list in a parsed deny.toml. An empty array means it is valid. */
export function denyIgnoreProblems(config) {
  const ignore = config?.advisories?.ignore
  if (ignore === undefined) return []
  if (!Array.isArray(ignore)) return ['advisories.ignore must be an array']

  const problems = []
  const seen = new Set()
  ignore.forEach((entry, i) => {
    const at = `advisories.ignore[${i}]`
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${at}: use { id = "RUSTSEC-...", reason = "..." }, not a bare string`)
      return
    }
    if (typeof entry.id !== 'string' || !ADVISORY_ID_RE.test(entry.id)) {
      problems.push(`${at}: id must be a RustSec advisory id such as RUSTSEC-2023-0071`)
    } else if (seen.has(entry.id)) {
      problems.push(`${at}: ${entry.id} is listed twice`)
    } else {
      seen.add(entry.id)
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      problems.push(`${at}: reason is required`)
    } else if (!PDK_CRATE_IN_REASON_RE.test(entry.reason)) {
      problems.push(`${at}: reason must name the PDK crate the advisory comes through (pdk or pdk-*)`)
    }
  })
  return problems
}
