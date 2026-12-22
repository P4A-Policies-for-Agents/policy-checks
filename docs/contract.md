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
- `issue_url` is the GitHub issue the `issues` job opened for a `fail` result (#1358). P4A
  stores it only when it points at an issue in this repository. Any other value is dropped.

## Dispatch and callback (#1373)

P4A starts a run with `workflow_dispatch` on `check.yml` at `main`, through the
`p4a-policy-checks-dispatcher` GitHub App. The inputs are:

| Input | Meaning |
| --- | --- |
| `commit_sha` | Full 40-character SHA of the submitted policy. |
| `run_id` | The P4A `policy_check_runs` id. |
| `callback_url` | `<allowlisted origin>/api/policy-checks/runs/<run_id>/results`. |
| `repo_url` | `https://<host>/<owner>/<repo>`. Host is `github.com`, `gitlab.com` or `bitbucket.org`. No credentials, port, query or fragment. |
| `sub_path` | Directory of the policy inside the repository, `''` for the root. Relative, plain segments only (no `..`, no absolute paths). |
| `project_type` | `unified`, `split`, or `''` when P4A does not know. |
| `implementation_repo_url` | Split model only. `https://<host>/<owner>/<repo>` of the implementation repository, same rules as `repo_url`. `''` when the policy is not split or P4A does not send it. |
| `implementation_sub_path` | Split model only. Directory of the implementation inside its repository, `''` for the root. |
| `implementation_commit_sha` | Split model only. Full 40-character SHA of the implementation commit. Required when `implementation_repo_url` is set. |
| `submission_id` | The P4A `policy_submissions` id, or `''` when the run has no submission. Lowercase UUID. Check issues are written only when it is set (#1358). |

`validate-request` checks all of these before any code runs (`validateRequest` and `validateRepo`
and `validateSubmission` and `validateImplementation` in `scripts/request.mjs`). `sub_path`,
`project_type`, the three `implementation_*` inputs and `submission_id` default to `''` on both
triggers. The `implementation_*` inputs are valid only when `project_type` is `split`.

The callback origin must be one of the entries in `CALLBACK_ORIGIN_ALLOWLIST` in
`scripts/request.mjs`. The same list is mirrored in P4A's `lib/policy-checks/config.ts`, and a
change must update both. The URL must be https, with no query, fragment, credentials or port.

The workflow has these jobs, split on purpose (`tools` only restores and saves the toolchain cache):

| Job | Permissions | Does |
| --- | --- | --- |
| `validate-request` | `contents: read` | Checks the inputs and the callback URL. |
| `build` | `contents: read`, no id-token, no secrets | Installs the pinned toolchain, clones the policy at `commit_sha`, runs the checks, and uploads `results.json` and the build log. This is the job that runs submitter code, so it cannot mint a token. The checks see an allowlisted environment only. |
| `issues` | `contents: read`, `issues: write`, no id-token, no secrets | Runs only when `submission_id` is set. Opens, updates and closes the check issues for the submission (see below) and uploads `results-linked`, a copy of `results.json` with `issue_url` set. Trusted code from this repo only. It reads the results as data. |
| `report` | `contents: read`, `id-token: write` | Downloads `results-linked` if present, otherwise `results`, and forwards it. It runs only trusted code from this repo and never executes anything from the artifact. |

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

**`tier1.build` (#1374).** `build` clones the policy at `commit_sha`, prepares it the way the
P4A worker does, and runs `make build` with a dummy group id and no credentials. Results:

| Status | When |
| --- | --- |
| `pass` | `make build` exited 0. |
| `fail` | The policy did not build: `make build` exited non-zero, a shape problem was found during prep (for example a `gcl.yaml` property named after a Rust keyword), or there is no `Makefile` or `Cargo.toml` at `sub_path`. `details.log_excerpt` carries the end of the log. |
| `error` | The check could not run: the clone failed, the build ran longer than 12 minutes, or the toolchain or prep hit an infrastructure failure. |
| `skipped` | Outside this check's scope: a host other than `github.com`, or a split policy dispatched without its implementation repository. |

Scope: unified and split-model policies. The check runs on `github.com` repositories only for now.

**Split model (#1451).** The check clones the definition at `commit_sha` and the implementation at
`implementation_commit_sha` (one clone when both are the same repository and commit, so sibling path
dependencies keep resolving). It then runs two builds:

1. `make build` in the definition root. It must exit 0 and leave `target/definition/`.
2. The implementation root's own `make build`, with the `Cargo.toml` `group_id` set to the dummy id.
   Its Makefile calls two `anypoint-cli-v4 pdk` subcommands that demand an Exchange login before they
   do any local work (`fetch-policy`, `install-policy`; see `docs/decisions/1360-secretless-split-build.md`).
   A small shim script, written outside the submitter's tree and first on `PATH` for this step only,
   answers them: `fetch-policy` copies the locally built `target/definition/` into
   `~/.exchange/exchange_modules/<group>/<asset>/<version>/`, and `install-policy` exits 0. Every other
   command runs the real CLI. No credential is involved and the build also passes with the network removed.

A definition that does not build, a missing `target/definition/`, or an implementation that does not compile
is `fail` with the log excerpt; `fail` messages say which root. Timeouts, clone failures and a missing CLI are `error`.

The dummy group id is a well-formed UUID (`00000000-0000-4000-8000-000000000000`), not the nil UUID: the PDK plugin
rejects the nil UUID, and `make build` runs `build-asset-files`, which checks the id's format (it does not look the
organization up, so this works without credentials).

The full log is written to the `build-log` artifact and kept for 7 days. The excerpt is the last
200 lines, cut to the last 4000 characters.

**Crate checks (#1376, #1377, #1378).** After `tier1.build` passes, the runner runs eight crate checks on the
same checkout, before it is removed: `tier1.min-runtime-version`, `tier1.config-drift`, `tier1.fmt`,
`tier1.clippy`, `tier1.deny-licenses`, `tier1.deny-advisories`, `tier1.unit-tests` and
`tier1.local-mode`. The two drift checks run first, so nothing but the build can have changed the tree. They run only when the build
passed; otherwise they are `skipped` with "Not run, because tier1.build did not pass." The unified
policy is checked at its root; the split model is checked at the implementation root (the crate that
holds `Cargo.toml`). Each check writes its own log next to the build log (`tier1-<check>.log`), runs
with the same allowlisted environment as the build, and needs no secrets. A crash in one check is
`error` for that check only.

Tool versions are pinned in `.github/workflows/check.yml`: the Rust toolchain (which carries `rustfmt`
and `clippy`) and `cargo-deny`.

**`tier1.min-runtime-version` (#1378).** Compares the runtime version the build wrote with the one the
Makefile declares. The build writes `minRuntimeVersion` to
`<target>/wasm32-wasip1/release/<crate>/implementation/metadata.yaml`, taken from the
`--min-runtime-version` flag of `cargo anypoint build-policy` (the tool default is 1.6.1 when the flag is
missing). The declared value is that flag, with `$(VAR)` resolved from the Makefile, or the
`MIN_FLEX_VERSION` variable when no flag can be read. The check does not read `Cargo.toml` or `gcl.yaml`,
because neither declares a runtime version.

| Status | When |
| --- | --- |
| `pass` | The built and declared versions are equal. |
| `fail` | They differ. The message names both. When only `MIN_FLEX_VERSION` is set, it says the variable is not passed to `build-policy`. |
| `warn` | The Makefile declares no runtime version, so the build used the tool default. The message names that version. |
| `skipped` | A declared value exists but cannot be read without running make (for example `$(shell ...)`). |
| `error` | No built `metadata.yaml` was found, it has no version, or the Makefile cannot be read. Never `fail`. |

**`tier1.config-drift` (#1378).** After the build, runs `git diff` on the generated config file only, to
see whether `make build` rewrote it. `make build` runs `config-gen`, so a `config.rs` that was edited by
hand, or left stale after `gcl.yaml` changed, differs from the committed file. The path is the
`--output` of the Makefile's `config-gen` line, or `src/generated/config.rs`. Build preparation edits
other files (`Cargo.toml`, the Makefile), so the rest of the tree is not compared. The check never
writes to the checkout.

| Status | When |
| --- | --- |
| `pass` | The file is unchanged by the build. |
| `fail` | The build changed the file. The message gives the hunk count and the first changed lines; `details.log_excerpt` carries the diff and `details.locations` one entry per hunk. |
| `skipped` | The file is not committed, so there is nothing to compare. |
| `error` | `git` failed or timed out, or the Makefile points outside the checkout. Never `fail`. |

**`tier1.fmt` (#1376).** Runs `cargo fmt --check`. Generated code under `src/generated/` is not
checked.

| Status | When |
| --- | --- |
| `pass` | No formatting difference, or the only differences are in `src/generated/`. |
| `fail` | `rustfmt` would change a file the author wrote. The message names the files (up to 20) and the fix. `details.locations` has one entry per hunk. |
| `error` | `rustfmt` did not report diffs and did not exit cleanly (for example a parse error), the timeout (5 minutes), or a spawn failure. Never `fail`. |

**`tier1.clippy` (#1376).** Runs `cargo clippy --target wasm32-wasip1`, the target the build uses. Any
warning counts, because clippy exits 0 with warnings. Warnings in `src/generated/` are ignored.

| Status | When |
| --- | --- |
| `pass` | No warning outside `src/generated/`. |
| `fail` | At least one warning (the message shows the first three and the count, `details.locations` lists them), or the crate does not compile under clippy. |
| `error` | clippy produced neither warnings nor a compile error and exited non-zero, the timeout (10 minutes), or a spawn failure. Never `fail`. |

**`tier1.deny-licenses` and `tier1.deny-advisories` (#1376).** Run `cargo deny check licenses` and
`cargo deny check advisories` with the configuration in `checks/deny.toml`, so a submitted policy needs
no `deny.toml` of its own. They are two check ids, so a licence problem and an advisory problem are
reported and triaged separately.

The licence allow-list is permissive licences only (see `checks/deny.toml`). The licence check skips
two groups of crates, because the allow-list cannot apply to them: the crates the policy itself
defines (most policy crates declare no `license` field) and the PDK family (`pdk`, `pdk-*`), which
MuleSoft ships under its own licence file. Licence warnings are not reported. cargo-deny raises one
for every allow-list entry the dependency tree does not use.

| Check | Status | When |
| --- | --- | --- |
| `tier1.deny-licenses` | `pass` | Every other dependency licence is on the allow-list. |
| `tier1.deny-licenses` | `fail` | A dependency has a licence that is not allowed, or no licence. The message names the crates (up to 20). |
| `tier1.deny-advisories` | `pass` | No RustSec advisory applies to the dependency tree, apart from reviewed ignores (below). |
| `tier1.deny-advisories` | `fail` | A vulnerability or unsound advisory applies. The message names the crates and advisory ids. |
| `tier1.deny-advisories` | `warn` | Only unmaintained or yanked crates. cargo-deny reports an unmaintained crate as an error, so this is mapped by advisory type, not by severity. |
| both | `error` | cargo-deny produced no result: it needs `Cargo.lock` and, for advisories, the network to fetch the advisory database. A timeout (5 minutes each) or a spawn failure is also `error`. Never `fail`. |

**Reviewed advisory ignores (#1539).** `[advisories] ignore` in `checks/deny.toml` is empty by default. An
entry is added only when an advisory reaches the policy solely through a PDK crate (`pdk`, `pdk-*`) and no
PDK release fixes it, so the author has nothing to change. Each entry is `{ id, reason }` and the reason
names the PDK crate on the path, for example `pdk-jwt-lib`. The list is re-reviewed on every PDK release
and an entry is removed once a release fixes it. An advisory that is not listed keeps failing, including
one in the policy's own dependencies. cargo-deny does not report a listed advisory, so it no longer fails
the check. Its notes about the list itself (an entry that matched nothing in this tree, or an unknown id)
are not findings and never turn a `pass` into a `warn`. `scripts/deny-config.mjs` enforces the entry
shape in `npm run validate` and `npm test`. Changing the list changes the check's behaviour, so it bumps
`check_version`.

**`tier1.unit-tests` (#1377).** Runs `cargo test` for the crate. Docker integration tests (files under
`tests/` that use `pdk_test`) are excluded; they run in the Docker integration job (`tier1.docker-integration`, below).

| Status | When |
| --- | --- |
| `pass` | `cargo test` exited 0 and at least one test ran. The message gives the count. |
| `fail` | A test failed, or the crate does not compile. `details.log_excerpt` carries the end of the log. Failing test names are in the message (up to 20). |
| `skipped` | No `#[test]` in `src/` or `tests/`, so the message is the warning to add unit tests. Also `skipped` when the run had no tests to execute. |
| `error` | The run could not complete: the timeout (10 minutes) or a spawn failure. Never `fail`. |

**`tier1.local-mode` (#1377).** If the crate uses `pdk_unit::UnitTestBuilder`, at least one call to
`.local_mode()` must appear in the crate. Without it, pdk-unit fakes Anypoint data, so the tests do not
exercise the policy without a control plane. `fail` lists the `UnitTestBuilder` call sites in
`details.locations`. A crate that does not use `UnitTestBuilder` is `skipped`. Comments are ignored by the
scan.

**`tier1.docker-integration` (#1379).** Runs the policy's pdk-test integration tests (top-level `tests/*.rs`
files that use `pdk_test`) against a Flex Gateway container. It runs in its own job, after the same
no-secrets build as `tier1.build`, and its job has `contents: read` only, no `id-token` and no secrets. The
job makes the Flex registration itself, with `flexctl registration create --mode disconnected` from a
digest-pinned `mulesoft/flex-gateway` 1.13.0 image. That writes `tests/config/registration.yaml`, which is
gitignored and removed when the check ends. The Flex version the tests run against comes from the policy's
own FlexConfig, not from this image. The job runs submitter code with access to the Docker daemon on an
ephemeral runner, and it has no secrets. The job's logs are kept for 7 days when the result is not a pass.

| Status | When |
| --- | --- |
| `pass` | `cargo test` ran the integration tests and all passed. The message gives the count. |
| `fail` | An integration test failed (named in the message, up to 20), or the tests do not compile. `details.log_excerpt` carries the end of the log. |
| `skipped` | No top-level `tests/*.rs` file uses `pdk_test`, or `tier1.build` did not pass. |
| `error` | Docker, the registration or the image could not complete (including a pull failure or no daemon), `cargo test` ran no tests, or the run timed out (registration 5 minutes, tests 20 minutes). Never `fail`. |

**`tier2.flex-simulation` (#1380).** Starts the built policy in a Flex Gateway container in local mode and
sends it a short request sequence: a plain `GET /`, a `POST /` with a JSON body, and an MCP `tools/list`
`POST /`. It runs in the same Docker job as `tier1.docker-integration`, after those tests, so it has the
same isolation: `contents: read` only and no secrets. The gateway container gets no environment variables.
It mounts only the two `gcl.yaml` files that `make build` installed (definition and implementation, with
the WASM embedded in the implementation) and a generated `ApiInstance`, read-only. The registration is the
same disconnected `flexctl` registration the integration tests use, made into a temporary directory that is
removed when the check ends. The upstream is a mock HTTP server on the runner that answers 200 to every
request, so no real backend is involved.

The policy's configuration is derived from its definition. Every property that is required, or has a
default, gets a value: its default, else the first enum value, else a placeholder that satisfies its type,
`minLength`, `minimum` and `minItems`. A definition that needs a `format: service` reference (an outbound
call to a real service) cannot be simulated, and the check is `skipped`. This check proves the policy loads
and its configuration is accepted. It does not judge what the policy does with the traffic, and it does not
measure performance. The gateway's log is kept for 7 days when the result is not a pass.

| Status | When |
| --- | --- |
| `pass` | Flex added the listener, logged no error for the policy or its configuration, and answered every simulated request. The message gives the statuses and how many requests the mock upstream saw. |
| `fail` | The gateway rejected the configuration (its message is quoted), could not load the WASM or refused the policy, logged another agent error, trapped on a request, or did not answer a request. `details.log_excerpt` carries the lines. |
| `skipped` | The build installed no policy, the definition needs a service reference, or `tier1.build` did not pass. |
| `error` | Docker, the registration or the image could not complete, the container stopped on its own, or the listener did not come up within 2 minutes. Never `fail`. |

The Docker job's result is folded into the build job's results before the issues and report jobs run
(`scripts/merge-results.mjs`). It carries both Docker-job checks, and each is merged independently. A
missing Docker result is an `error`, never a skip or a pass.

**Other checks.** Every other runner check is written as `skipped`. P4A stores those results and never
acts on them. Results are advisory: the P4A worker build stays authoritative for a submission.

**Tier 0 is not in the payload.** `tier0.*` checks are evaluated by P4A in the submit request (#1366)
from the repository's files, and stored on the same run as the runner's results. The runner never
reports them, so a payload that carries a `tier0.*` check is rejected. The catalogue still lists them,
so P4A can read their severity and default action from the same pinned source.

## Check issues (#1358)

When a run has a `submission_id`, the `issues` job keeps one open issue per failing check per
submission, in this repository. Issues are not opened on the submitter's repository: a workflow
token can only write to the repository it runs in, and P4A holds no write access to submitter
repositories. Each issue links to the submitted source at the checked commit.

| Result | Effect |
| --- | --- |
| `fail` | Opens the issue, or updates the open one (title, body, latest run). |
| `pass` | Closes any open issue for that check, with a comment naming the run. |
| `warn`, `error`, `skipped` | No change. A `warn` never opens an issue. |

- **Key.** Each issue body starts with `<!-- p4a-check: submission=<id> check=<check_id> -->`.
  Issues carry the `policy-check` label, and only labelled issues are read. A re-run updates the
  oldest matching issue rather than opening another.
- **Title.** `[<check_id>] <first line of the message>`.
- **Severity** comes from the catalogue, never from the result.
- **Untrusted text.** The message, locations and log excerpt are sanitised: comment markers are
  stripped (so the key cannot be forged), `@mentions` and `#123` references are broken, control
  characters are removed, and lengths are capped. The log excerpt sits in a fence longer than
  any backtick run inside it.
- **Limits.** At most 10 new issues and 25 writes per run. Anything over the limit is logged and
  left unlinked.
- **Failures never block the report.** If the open issues cannot be listed, no issue is written
  (a re-run could otherwise open duplicates) and the unlinked results are forwarded. If the job
  fails outright, `report` forwards `results.json` as before.

**Closing on reject or withdraw.** `close-check-issues.yml` is a `workflow_dispatch`-only
workflow with inputs `submission_id` (UUID) and `reason` (`rejected` or `withdrawn`). P4A
dispatches it through the same App when a submission is rejected or withdrawn. It closes every
open issue keyed to that submission as `not_planned`, with a comment giving the reason, and no
other issue. It checks out only this repository and runs nothing from a submission.

## Open decision: per-result fields

Issue #1362 asks for `engine_version` on every result, plus `started_at`, `finished_at`,
`commit_sha` and `tier` per result. The `policy_check_results` table merged in #1363 stores
`engine_version` once per run (`policy_check_runs`), and per-result `details` carries
`locations` and `log_excerpt`. This schema follows the table. Per-result `engine_version`
would need a new migration. Until that is decided, the engine version lives on the run.
