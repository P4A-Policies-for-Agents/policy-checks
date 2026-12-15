# policy-checks

Public check catalogue and result contract for P4A (Policies 4 Agents) policy
submission checks. Epic P4A #1357.

## What is in this repo

- `checks/catalogue.json`: every check, its stable id, severity and default action.
- `schema/`: JSON Schema for the catalogue and for the run payload a check run reports back.
- `docs/contract.md`: what each status means and how P4A maps it.
- `.github/workflows/check.yml`: the workflow P4A dispatches to run the checks.
- `.github/workflows/close-check-issues.yml`: closes a submission's check issues when P4A rejects or withdraws it (#1358).
- `scripts/`, `test/`: validate the catalogue and the contract. `npm run validate`, `npm test`.

## What is not in this repo

- **No submitter code.** Checks run against the commit the submitter pushed, in a
  checkout made by the workflow. Nothing from a submission is committed here.
- **No secrets.** The workflow reads no repository or organisation secrets. It asks for
  read-only `contents` scope, plus `issues: write` in the job that keeps the check issues in this
  repository (#1358). P4A holds the GitHub App key and the Anypoint credentials;
  they never reach this repo or its runners.
- **No P4A logic.** P4A validates results, maps statuses and decides send-back. That lives
  in the P4A web app.

## Check ids

Check ids are stable, dotted, and carry the tier: `tier<N>.<name>`.

| Tier | Runs | Example |
| --- | --- | --- |
| 0 | In the P4A web request, from the repository's files, at submit time | `tier0.pdk-import` (catalogue entry here, evaluated in P4A, never by the runner) |
| 1 | On GitHub-hosted runners in this repo, no secrets | `tier1.build` |
| 2 | Flex local-mode simulation | not built yet |

Phase 1 (MVP) enforces one check, `tier1.build`, as a blocker that sends the submission
back. Every other check ships as `warn` and is promoted one at a time (Phase 2, #1386).

A check run that ends with any `fail` result turns the workflow run red, after the results
have been sent to P4A (#12). `error` and `skipped` results stay green: P4A never treats them
as a failure of the submission. The red run is only a signal in the Actions list; P4A reads
the results from the callback, never the workflow conclusion.

## Working on this repo

```sh
npm install
npm run validate   # catalogue against the schema and the promotion rules
npm test           # contract tests
```

Changes to `checks/` or `schema/` change what P4A accepts. Review them as contract changes.
