# Decision record: static analysis beyond clippy for tier-1 checks (#1375)

- **Issue:** P4A-Policies-for-Agents/Policies-4-Agents-P4A-#1375 (spike, time-boxed to 2 days)
- **Date:** 2026-12-18
- **Spike branch:** `docs/1375-static-analysis-spike`
- **Method:** local runs on macOS arm64 against copies of the three #1360 sample policies, at the commits the #1360 record uses. No CI runs and no tool was adopted.
- **Samples:** `mcp-apps-policy` @ `87c5333` (unified), `mcp-tool-rate-limit-policy` @ `0727468` (split, implementation crate), `secret-credential-blocker-policy` @ `8fd366c` (split, flex crate)
- **Tool versions:** clippy with the pinned toolchain `1.98.1` (the version `check.yml` uses); semgrep `1.190.0` with the `p/rust` registry pack; CodeQL CLI `2.27.7` with `codeql/rust-queries` `0.1.48`, suite `rust-security-extended`; SonarQube Cloud not run

## Decision

| Tool | Call | Reason |
| --- | --- | --- |
| **clippy** (already `tier1.clippy`) | **Keep.** Nothing to adopt. | Free and toolchain-native. It is the only tool here that reports anything on these samples: 18 and 11 warnings on two of them. One warning, `Arc` not Send/Sync, matches the proxy-wasm no-`Arc` rule in the policy guidance. Most of the rest are style. |
| **semgrep** (`p/rust`) | **Reject** for the tier-1 gate | Zero findings on all three samples. The pack has 11 rules, and a positive control confirmed they fire. The Semgrep Rules Licence allows only internal business use, so it is a poor fit for a public runner that scans third-party code and reports results. The Rust rules that add value beyond clippy are Pro rules, which are paid. |
| **CodeQL** (CLI, `rust-security-extended`) | **Reject** for the submission gate | Zero findings on two samples. On the third, 19 of 20 findings sit in `#[cfg(test)]` modules (`hard-coded-cryptographic-value` on test fixtures). The one production finding is a real but minor default. The CLI licence allows automated database creation in CI only for OSI-licensed codebases. Submitted policies are public but their licences vary, so a runner that scans them would need a licence review or a paid GitHub Advanced Security licence. |
| **SonarQube Cloud** | **Reject** for the submission gate | Not run live: it needs an account and token that were not created without authorisation. The decision rests on the vendor terms and on the data-handling question below. Its free tier is for public OSI-licensed projects only. Analysing submitted third-party source means sending it to a SaaS. The clippy import it offers would duplicate `tier1.clippy`. |

No paid tier is recommended. Adoption of any tool would be a separate follow-up issue, which this spike does not file.

## Findings on the three samples

| Sample | Clippy (1.98.1) | Semgrep `p/rust` | CodeQL `rust-security-extended` |
| --- | --- | --- | --- |
| `mcp-apps-policy` (unified) | 18 warnings: 14 doc-list indentation, 3 `manual check for common ascii range`, 1 redundant closure | 0 | 0 (12 of 12 policy files extracted; 15 dependency files had extraction errors, inferred from the counts) |
| `mcp-tool-rate-limit-policy` (split, implementation) | 11 warnings: 6 unnecessary `u64 -> u64` casts, 3 `usage of an Arc that is not Send and Sync`, 2 `manually reimplementing div_ceil` | 0 | 0 (7 of 7 policy files extracted) |
| `secret-credential-blocker-policy` (split, flex) | 0 | 0 | 20 results, all `rust/hard-coded-cryptographic-value`. 19 are in `#[cfg(test)]` modules, for example empty-string salts and `"hello"` test vectors. 1 is production code: `settings.rs:118`, `unwrap_or("")` as the default fingerprint salt. |

What this means:

- **Clippy finds the most on these samples.** Its findings are the ones that match P4A's own rules. The policy-checks runner already fails any clippy warning in author code. So `mcp-apps-policy` and `mcp-tool-rate-limit-policy` would already be sent back by `tier1.clippy`, and the #1360 record did not mention that.
- **Neither security tool adds anything the samples need.** Semgrep found nothing. CodeQL's one real-looking result is a minor default in production code, and the rest is test noise that the runner would have to filter.
- The CodeQL noise rule is `hard-coded-cryptographic-value`. Suppressing it would need a per-repo filter, and that is a maintenance cost for every submission.

## Cost and effort

Runner minutes are estimates unless marked measured. `policy-checks` is a public repository, so GitHub-hosted runner minutes should be free for it. That is from the GitHub billing docs, which were not re-fetched in this spike.

| Tool | Measured locally | Extra per sample on a runner (estimate) | Setup effort (estimate) |
| --- | --- | --- | --- |
| clippy | 10–13 s per sample after the build's own dependency compile, with the toolchain already installed | ~0 min (already in `tier1.clippy`) | none |
| semgrep | scan 1.3–1.5 s per sample; pip install of semgrep not timed | ~1 min (install plus scan) | half a day, plus runner network access to the registry |
| CodeQL | database create 2:04 (unified), 1:12 (rate-limit), 1:48 (secret-blocker); analysis 1:31 (unified, others not timed) | ~3–4 min (CLI download, database, analysis) | 1–2 days: a build command per crate, the pack download, and dependency extraction errors to handle |
| SonarQube Cloud | not run | ~2 min (scanner plus upload), estimate | 1–2 days: account, org, token, one project per submission, and a data-handling review |

## Vendor terms (accessed 2026-12-18)

These pages show no effective date beyond copyright footers, so each claim carries the access date.

| Claim | Source | Note |
| --- | --- | --- |
| SonarQube Cloud is free for public OSI-licensed repos, with the same features as Pro | https://www.sonarsource.com/plans-and-pricing/sonarcloud/ | No analysis cap stated for public OSI projects. Private projects get the Team plan free up to 50k LOC. |
| Sonar supports Rust, with clippy import through `sonar.rust.clippyReport.reportPaths` | https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/languages/rust/ | Clippy import needs CI-based analysis (SonarScanner for Cargo or the CLI). The page gives no rule count. |
| CodeQL supports Rust (editions 2021 and 2024) | https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning-with-codeql | No maturity label on the page. |
| Code scanning, secret scanning and dependency review are free on public repos | https://docs.github.com/en/code-security/getting-started/github-security-features | Private repos need GitHub Advanced Security or Code Security. |
| CodeQL CLI licence is limited to open-source codebases; automated database creation in CI is allowed only on GitHub.com; other CI or CD use is prohibited | https://github.com/github/codeql-cli-binaries/blob/main/LICENSE.md | Read as written, not legal advice. Needs a legal read before any CI use on submissions. |
| Semgrep Code and Supply Chain free tiers are $0 for up to 10 contributors and 10 repos (private); public repos are unlimited | https://semgrep.dev/pricing | Sign-in is via GitHub or GitLab. The page does not say the OSS engine is free for every use. |
| Semgrep Rules Licence v1.0: internal business use only; no distribution or offering as a service | https://semgrep.dev/legal/rules-license | Page says "Last updated: December 13th, 2024". Runs on third-party code with published results would need a licence read. |
| Semgrep supports Rust (GA for Code and Supply Chain); cross-function dataflow and 40+ rules are Pro | https://docs.semgrep.dev/supported-languages | The page does not say whether the OSS engine does dataflow. |

## Limits of this spike

- SonarQube Cloud was not run. Its decision rests on vendor terms only.
- Semgrep used the `p/rust` registry pack only, with no Pro rules and no custom rules.
- CodeQL used the `rust-security-extended` suite only. The default suite was not run, and the test-module findings were not suppressed or re-scored.
- CodeQL's "15 / 29 dependency files with extraction errors" is inferred from the counts, not checked file by file.
- All runs were local (macOS arm64). Ubuntu runner behaviour, and any difference from the runner's dependency cache, is unverified.
- The runner-minute figures above are estimates, except where marked measured.

## Follow-ups (not filed)

1. Ask the user whether to run a live SonarQube Cloud trial. That needs an account and token from the user.
2. Get a licence read on the CodeQL CLI for scanning submitted policies. This decides whether CodeQL is ever usable on the submission gate without GitHub Advanced Security.
3. Tell the owners of `mcp-apps-policy` and `mcp-tool-rate-limit-policy` that clippy warnings would fail `tier1.clippy`, and that the `Arc` warning in the rate-limit sample matches the no-`Arc` rule.
4. Consider a note in the #1360 record that clippy already blocks two of its three samples.
