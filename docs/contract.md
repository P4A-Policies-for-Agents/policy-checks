# Check contract

The contract between a check run in this repo and P4A. Validated by
`schema/check-run-payload.schema.json` and `scripts/contract.mjs`.

## Catalogue

Each entry in `checks/catalogue.json` has:

| Field | Meaning |
| --- | --- |
| `check_id` | Stable dotted id, `tier<N>.<name>`. Never reused once published. |
| `tier` | 0, 1 or 2. Must match the id prefix. |
| `check_version` | Semver. Bump when the check's behaviour changes. |
| `severity` | `blocker`, `warning` or `info`. |
| `default_action` | `send_back` or `warn`. P4A reads this. A runner never sends it. |

**Promotion rule.** A check may default to `send_back` only if it is in
`ENFORCED_AT_LAUNCH` in `scripts/contract.mjs`. New checks ship as `warn`. Promoting a check
means a separate change that adds it to that list after calibration (#1386).

## Status

| Status | Meaning | P4A maps it to |
| --- | --- | --- |
| `pass` | The check ran and the policy passed. | `pass` |
| `fail` | The check ran and the policy failed. | `fail`. A `blocker` with `send_back` blocks the submission. |
| `warn` | The check ran and found something below the bar. | `warn`. Never blocks. |
| `error` | The check could not run (infrastructure, timeout, bad input). | `error`. **Never `fail`.** A runner outage must not send a submission back. |
| `skipped` | The check did not apply to this submission. | `skipped` |

The `error` → `fail` mapping must never happen. The P4A-side validator has a test for this (#1362).

## Run payload

A runner posts this body back to P4A (the callback lands with #1373):

```json
{
  "engine_version": "0.1.0",
  "results": [
    {
      "check_id": "tier1.build",
      "check_version": "1.0.0",
      "status": "fail",
      "severity": "blocker",
      "message": "make build failed",
      "issue_url": "https://github.com/P4A-Policies-for-Agents/policy-checks/issues/1",
      "details": {
        "locations": [{ "path": "Cargo.toml", "line": 3 }],
        "log_excerpt": "error[E0432]: unresolved import"
      }
    }
  ]
}
```

Rules:

- `additionalProperties: false` everywhere. An unknown key fails validation.
- `action` is **not** in the payload. P4A sets it from the catalogue, so a runner cannot
  downgrade a blocker.
- `commit_sha`, `tier`, `started_at` and `finished_at` are **not** in the payload. P4A holds
  them on the `policy_check_runs` row, and the callback is authenticated against that run.
- Up to 50 results per run. Message up to 500 characters. Log excerpt up to 4000.

## Open decision: per-result fields

Issue #1362 asks for `engine_version` on every result, plus `started_at`, `finished_at`,
`commit_sha` and `tier` per result. The `policy_check_results` table merged in #1363 stores
`engine_version` once per run (`policy_check_runs`), and per-result `details` carries
`locations` and `log_excerpt`. This schema follows the table. Per-result `engine_version`
would need a new migration. Until that is decided, the engine version lives on the run.
