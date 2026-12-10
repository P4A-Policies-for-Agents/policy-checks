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

A runner posts this body back to P4A (see "Dispatch and callback" below):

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
- `issue_url` is accepted but P4A drops it before storing the run. It is not kept as data.

## Dispatch and callback (#1373)

P4A starts a run with `workflow_dispatch` on `check.yml` at `main`, through the
`p4a-policy-checks-dispatcher` GitHub App. The inputs are:

| Input | Meaning |
| --- | --- |
| `commit_sha` | Full 40-character SHA of the submitted policy. |
| `run_id` | The P4A `policy_check_runs` id. |
| `callback_url` | `<allowlisted origin>/api/policy-checks/runs/<run_id>/results`. |

The callback origin must be one of the entries in `CALLBACK_ORIGIN_ALLOWLIST` in
`scripts/request.mjs`. The same list is mirrored in P4A's `lib/policy-checks/config.ts`, and a
change must update both. The URL must be https, with no query, fragment, credentials or port.

The workflow has three jobs, split on purpose:

| Job | Permissions | Does |
| --- | --- | --- |
| `validate-request` | `contents: read` | Checks the inputs and the callback URL. |
| `build` | `contents: read`, no id-token, no secrets | Runs the checks and uploads `results.json`. This is the job that will run submitter code (#1374), so it cannot mint a token. |
| `report` | `contents: read`, `id-token: write` | Downloads the artifact and forwards it. It runs only trusted code from this repo and never executes anything from the artifact. |

`report` runs even when `build` failed. A missing or unreadable result is sent as `error` for
every check, which never blocks a submission.

**Auth.** `report` asks GitHub for an OIDC token with audience `p4a:<run_id>` and sends it as
`Authorization: Bearer`. P4A verifies the token against GitHub's JWKS. It checks the RS256
signature, the issuer, the audience, the time claims, the repository and the `check.yml`
workflow ref on `main`. Any failure returns the same 401.

**Responses from P4A.** The results route is `POST /api/policy-checks/runs/{id}/results`.

| Status | Meaning | Runner behaviour |
| --- | --- | --- |
| 200 | Stored. | Done. |
| 401 | Token missing or not valid for this run. | Final. Not retried. |
| 404 | Unknown run. | Final. |
| 409 | The run already finished (first write wins). | Final. |
| 413 | Body over 256 KiB. | Final. |
| 422 | The payload failed validation. The run is stored as `error`. | Final. |
| 5xx or network error | P4A error or no answer. | Retried, with backoff, for 3 attempts in total. |

**Placeholder.** Until #1374 lands, `build` writes every catalogue check as `skipped`. P4A
stores those results and never acts on them. Results are advisory: the P4A worker build stays
authoritative for a submission.

## Open decision: per-result fields

Issue #1362 asks for `engine_version` on every result, plus `started_at`, `finished_at`,
`commit_sha` and `tier` per result. The `policy_check_results` table merged in #1363 stores
`engine_version` once per run (`policy_check_runs`), and per-result `details` carries
`locations` and `log_excerpt`. This schema follows the table. Per-result `engine_version`
would need a new migration. Until that is decided, the engine version lives on the run.
