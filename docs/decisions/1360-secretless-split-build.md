# Decision record: secretless builds for split-model policies (#1360)

- **Issue:** P4A-Policies-for-Agents/Policies-4-Agents-P4A-#1360 (sub-issue of epic #1357)
- **Date:** 2026-12-10
- **Spike branch (throwaway, not merged):** `docs/1360-secretless-split-build-spike` @ `6b42b52`
- **Evidence runs:** 48649242368, 48650407714, 48651940979 (`spike-1360.yml`, `ubuntu-latest`, no secrets)

## Decision

| Model | Secretless `make build` on a GitHub-hosted runner | Call |
| --- | --- | --- |
| Unified | Builds online and with the network removed, using the dummy `group_id` | **GO** |
| Split | Fails at `pdk install-policy` with "No authentication mechanism was provided", even with a seeded definition cache and no network calls needed | **NO-GO** for the current `make build` contract |

The check keeps skipping split policies (`scripts/build-check.mjs`, which reports `skipped` until #1360 closes). Nothing changes for submitters until the split path below is verified.

## Answers to the spike questions

### 1. Which steps need Exchange access or credentials?

Three steps in the split-model implementation Makefile. Line numbers are from `implementation/Makefile` in the `mcp-tool-rate-limit-policy` sample at `0727468`; the `secret-credential-blocker-policy` sample at `8fd366c` is one line later (its Makefile has an extra blank line).

| Step | Makefile line | Needs credentials | Observed |
| --- | --- | --- | --- |
| `build-asset-files`: `anypoint-cli-v4 pdk fetch-policy --gav=…` | 24 (scb: 25) | Yes | `No authentication mechanism was provided` (exit 2) |
| `build`: `cargo anypoint build-policy` | 30 (scb: 31) | No, but it reads the definition from `~/.exchange/exchange_modules/<groupId>/<assetId>/<version>/` | Without that cache: bare `No such file or directory (os error 2)`. With the cache seeded from the local definition build: passes |
| `build`: `anypoint-cli-v4 pdk install-policy --target … --path …` | 31 (scb: 32) | **Yes, on every invocation** | `No authentication mechanism was provided` (exit 2), with the cache seeded and the network removed |

Why `install-policy` fails even with `--path` and no fetch: the command extends the CLI's `AuthenticationBaseCommand`. Its `init()` calls `login.authenticate()` before the command body runs, and with no bearer, client id or username set it throws. The body (copying `gcl.yaml` from a local `exchange.json`) never needs the network. Note that a developer's machine can pass this step because the CLI keeps a stored login there. Local success is therefore not evidence that the step is secretless.

### 2. Does `make build` complete with a dummy `group_id`?

- **Unified (`mcp-apps-policy` @ `87c5333`):** yes. Exit 0 with the network on, and again after a clean with the network namespace emptied (E1 and E2). Build step 69–74 s.
- **Split (both samples):** no. The dummy id is accepted by `cargo` and `cargo anypoint`. The failure comes from the credential requirement above. Without a seeded cache the build fails earlier, at `build-policy` (bare ENOENT).

### 3. Does the Flex local-mode image pull from Docker Hub without rate-limit trouble?

Yes, in the spike. `mulesoft/flex-gateway:1.10.0` (143,793,982 bytes) was pulled three times per run, anonymously, in 3–4 s each. Docker Hub reported 100 of 100 anonymous pulls remaining in the window. The image is not needed by the tier-1 build itself; this check only confirms it is reachable from the runner.

### 4. Wall-clock time and runner minutes

Job durations from the GitHub Actions API, one job per sample per run. Runner minutes are the job duration rounded up to the next whole minute, as GitHub bills.

| Sample | Model | Run 1 | Run 2 | Run 3 | Billed min (runs 1 / 2 / 3) |
| --- | --- | --- | --- | --- | --- |
| `unified-mcp-apps` | unified | 3m18s | 4m20s | 4m08s | 4 / 5 / 5 |
| `split-dir-mcp-tool-rate-limit` | split | 3m21s | 5m41s | 6m42s | 4 / 6 / 7 |
| `split-flex-secret-credential-blocker` | split | 3m49s | 6m49s | 6m34s | 4 / 7 / 7 |
| `docker-hub` (image pull check) | n/a | 16s | 14s | 13s | 1 / 1 / 1 |

Run 3 step timings inside the job:

| Step | Unified | Split (rate-limit) | Split (secret-blocker) |
| --- | --- | --- | --- |
| Toolchain install, cold (rustup, cargo-anypoint, anypoint-cli-v4, PDK plugin) | 103 s | 108 s | 102 s |
| `make build`, network on (E1) | 70 s, exit 0 | 56 s, exit 2 (ENOENT at `build-policy`) | 55 s, exit 2 (ENOENT at `build-policy`) |
| `make build`, network off after clean (E2) | 69 s, exit 0 | 55 s, exit 2 | 55 s, exit 2 |
| `build-asset-files` (E3, no creds) | n/a | 2 s, exit 2 (auth) | 1 s, exit 2 (auth) |
| Definition root `make build` (E4a, local) | n/a | 2 s, exit 0 | 2 s, exit 0 |
| Seeded cache, `make build`, network off (E5) | n/a | 57 s, exit 2 (auth at `install-policy`) | 56 s, exit 2 (auth at `install-policy`) |
| Script total | 245 s | 398 s | 387 s |

Cold toolchain install dominates the split runs, at about 100–110 s per job, and is the only step that cargo caching could remove. Build time without the toolchain is about 1 minute per sample.

### 5. Exchange requirement, stated per step

Exchange is required by `pdk fetch-policy` (`build-asset-files`) and by `pdk install-policy` (`build`). The `install-policy` requirement is a CLI login check, not a data fetch. `cargo anypoint build-policy` needs no Exchange access as long as the definition cache is present.

## Options for split policies

- **A. Credential-free split path (recommended to verify next).** Skip `build-asset-files` and `pdk install-policy`. Run `cargo build` and `cargo anypoint build-policy`, with `~/.exchange/exchange_modules/<groupId>/<assetId>/<version>/` seeded from the locally built definition (`definition/target/definition/*`). E5 showed `build-policy` completes with that seed and no network, so the failure moves to `install-policy`. Not yet verified: that the wasm and the `build-policy` output are everything the check needs, and that the seeded `groupId` matches the implementation's dependency coordinates in every sample.
- **B. Read-only Exchange credential for split builds.** Works, but it reverses the secretless design in the epic and gives the check a secret that unified policies never need. Only if A fails.
- **C. Keep split as `skipped` (current).** No behaviour change. This is the state until A is verified.

**Recommendation:** C now, A as one more spike run, then decide. Do not choose B unless A fails.

## Notes that do not block the decision

- `cargo anypoint config-gen` output differs from the committed `src/generated/config.rs` in `mcp-tool-rate-limit-policy` (committed file is stale) and matches it in `secret-credential-blocker-policy`. This is not a build failure, but split repos can drift from their definition. Record it for the repos' owners.
- Local reproduction: the seeded definition cache and the `make build` chain succeed for `secret-credential-blocker` on a developer machine, but only because that machine has a stored CLI login. Do not use local runs as evidence for the secretless question; use the CI runs.

## Follow-ups

- Verify option A on `ubuntu-latest` with no secrets (one spike run on the spike branch).
- After A passes: replace the split `skipped` branch in `scripts/build-check.mjs` with the credential-free split path, and update the epic.
- Report to Anypoint CLI owners that `pdk install-policy --path` requires a login even when it reads only local files.
- Sample repo owners: refresh the committed `config.rs` in `mcp-tool-rate-limit-policy`.

## Update (#1451): option A verified

Option A was verified on `ubuntu-latest` with no secrets (run 48799016797, spike branch `spike/1451-split-shim`), on both split samples. A throwaway `anypoint-cli-v4` wrapper answered the two login-gated subcommands: `pdk fetch-policy` copied the locally built definition into the Exchange cache, and `pdk install-policy` exited 0. Everything else ran the real CLI, and the submitter's own `make build` ran unchanged.

| Sample | `make build-asset-files` | `make build`, network on | `make build`, network removed, after clean |
| --- | --- | --- | --- |
| `split-dir-mcp-tool-rate-limit` | exit 0, 0 s | exit 0, 44 s | exit 0, 44 s |
| `split-flex-secret-credential-blocker` | exit 0, 0 s | exit 0, 44 s | exit 0, 43 s |

Both produced the policy `.wasm` and `target/policy-ref-name.txt`. The cold toolchain install was 85–89 s in this run. `tier1.build` now uses this path for split policies (`writeCredentialShim` in `scripts/build-check.mjs`). Option B is not needed.
