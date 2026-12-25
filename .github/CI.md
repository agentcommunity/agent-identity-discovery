# How CI works here

One rule: **a required check fails only because of the change under review.** Anything the outside world can break is watched on a schedule instead, and reported in a GitHub issue.

## The three layers

| Layer             | When it runs                                        | What it may depend on                                                                           | How it reports                                         |
| ----------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Required checks   | Every pull request and every push to `main`         | The code in the pull request, local servers on `127.0.0.1`, and package registries for installs | A red check                                            |
| Live checks       | On a schedule                                       | Real DNS and real endpoints                                                                     | One issue                                              |
| Dependency policy | A gate on pull requests, plus a full scan every day | The OSV advisory database                                                                       | A red check for new advisories, one issue for the rest |

### Required checks

| Check                                    | Workflow            | What it does                                                                                         |
| ---------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------- |
| `build`                                  | `ci-typescript.yml` | Generated files, build, lint, tests, end-to-end tests, script tests                                  |
| `parity`                                 | `ci-parity.yml`     | TypeScript, Go and Python agree, and the packages match what we say about them                       |
| `go`, `rust`, `python`, `java`, `dotnet` | `ci-<language>.yml` | The tests of that SDK                                                                                |
| `Security Scanning (<language>)`         | `security.yml`      | CodeQL, secret scan and license check. The `javascript-typescript` one also runs the dependency gate |

`CI (Docs Authority)` and `CodeQL` also run on pull requests, but are not required.

These names are listed in the branch rules. If you rename a job, pull requests wait forever for the old name.

### Scheduled monitors

| Job            | Workflow          | Schedule                        | Issue label       |
| -------------- | ----------------- | ------------------------------- | ----------------- |
| `live`         | `live-checks.yml` | Every 6 hours                   | `ci-live`         |
| `dependencies` | `live-checks.yml` | Daily                           | `ci-dependencies` |
| `macos`        | `live-checks.yml` | Daily                           | `ci-macos`        |
| `report`       | `security.yml`    | After the nightly security scan | `ci-security`     |

Each monitor keeps at most one open issue. It opens the issue on the first failure, updates it while the failure lasts, and closes it when the monitor passes. A separate job does the reporting, so a monitor that breaks or is cancelled is reported too. Live probes are tried three times before they count as failed.

You can also start `Live Checks` by hand from the Actions tab. Only runs on `main` touch the issues.

## When an issue opens

1. Read the title. "The monitor itself did not finish" means there is no result: the job broke or was cancelled. Open the run link in the issue. If a macOS job was cancelled because it never got a runner, wait for the next run. Otherwise fix the workflow or its setup.
2. Otherwise fix what the issue names:
   - `ci-live`: a DNS record or an endpoint. The showcase records are in `showcase/terraform/`.
   - `ci-dependencies`: upgrade the package, or [add an exception](#add-an-exception).
   - `ci-macos`: run `pnpm e2e` on a Mac.
   - `ci-security`: open the run link and read the failed job.
3. Do not close the issue by hand. The next passing run closes it. If you close it early, the next failing run opens a new one.

### What the monitors cannot tell you

- **A macOS job that waits for a runner is reported late.** GitHub sometimes has none free. Nothing is reported until GitHub cancels the job, which can take a day. Until then the run shows as queued in the Actions tab.
- Reporting is a separate job on a Linux runner. If that job fails too, for example because GitHub is down, no issue changes. It shows as a failed run.
- GitHub turns off scheduled workflows in public repositories after 60 days without activity. Turn them on again in the Actions tab.

## Dependency policy

An advisory blocks when its CVSS score is 7.0 or higher, or when it has no score.

- **On a pull request**, only advisories that the pull request introduces block it. If it changes no dependency file, nothing is scanned. If the scan cannot run after three attempts, the check fails and says so. Running it again helps when the advisory service was down. It does not help when the message names an unreadable file, such as a lockfile in the pull request itself: fix that file.
- **Every day**, all lockfiles are scanned and every blocking advisory is listed in the `ci-dependencies` issue.

The scan does **not** see everything:

- Python: there is no lockfile, so its dependencies are not scanned.
- Java: it is scanned only through `packages/aid-java/gradle.lockfile`. Without that file it is not scanned.
- .NET: only the packages named in the `.csproj` files are scanned, not the packages those pull in.
- Go standard library: advisories against the Go toolchain itself are not reported, only those against modules in `go.mod`. Run `govulncheck ./...` in `packages/aid-go` to see them.

Dependabot still proposes weekly updates for Python, Java and .NET.

Dependabot alerts are a second, separate signal: GitHub raises them in the Security tab, and they never block a pull request.

### Add an exception

Do this only when you cannot upgrade. Add an entry to `osv-scanner.toml`:

```toml
[[IgnoredVulns]]
id = "GHSA-xxxx-xxxx-xxxx"
ignoreUntil = 2027-01-31
reason = "No fixed version yet; the vulnerable code path is not used."
```

All three keys are required. `ignoreUntil` may be at most 90 days away. After that date the exception stops working. Unrelated pull requests are not blocked, because they only see advisories they introduce; the daily `ci-dependencies` issue lists the advisory again.

## Run the checks locally

Use the Node version in `.nvmrc` and run `pnpm install` first.

| To run                                                             | Command                                  |
| ------------------------------------------------------------------ | ---------------------------------------- |
| Build, lint, tests                                                 | `pnpm build && pnpm lint && pnpm test`   |
| End-to-end tests (local servers only)                              | `pnpm e2e`                               |
| Language parity (needs Go and Python)                              | `pnpm test:parity`                       |
| Package claims (needs Python)                                      | `pnpm verify:package-claims`             |
| Script and workflow rule tests (needs Python, takes over a minute) | `pnpm test:scripts`                      |
| Only the workflow rules                                            | `node --test scripts/ci-policy.test.mjs` |
| Java                                                               | `./gradlew :aid-java:test`               |
| Go                                                                 | `cd packages/aid-go && go test ./...`    |
| Other languages                                                    | The commands in `ci-<language>.yml`      |

The live checks need the built CLI and the Python SDK:

```bash
pnpm exec turbo run build --filter=@agentcommunity/aid-doctor
python3 -m venv .venv && .venv/bin/pip install './packages/aid-py[pka]'
AID_LIVE_CHECK_PYTHON=.venv/bin/python pnpm live:check
```

The dependency checks need OSV-Scanner. The install script supports Linux x86_64 only; on other systems install OSV-Scanner yourself and leave out `OSV_SCANNER`. Commit your changes before you run `diff`.

```bash
scripts/install-osv-scanner.sh /tmp/osv
export OSV_SCANNER=/tmp/osv/osv-scanner
node scripts/dependency-policy.mjs diff --base origin/main
node scripts/dependency-policy.mjs full --report /tmp/report.json
```

## Add a check

First ask: can this fail when nobody changed the code?

- **No.** Add it to a pull request workflow. Use a local server or a fixture, never a real domain.
- **Yes.** If it asks a real service a question, add a probe to `defaultProbes()` in `scripts/live-check.mjs`. If it needs its own job, add the job to `live-checks.yml`, add a matching `report-` job like the ones there, and give it a new label.

Then keep to these rules. `scripts/ci-policy.test.mjs` tests most of them:

- Set `permissions` in every workflow, with only what it needs. Only jobs that report issues get `issues: write`, and a pull request must not be able to start them.
- Pin actions from outside `actions/*` to a full commit SHA, with the version in a comment (`# v4.3.0`). Dependabot updates both.
- Do not write a Node or Go version in a workflow. Node comes from `.nvmrc`, Go from `packages/aid-go/go.mod`. The release workflow is the one exception, because npm publishing needs a newer Node.
- To make a check required, a maintainer must add its name to the branch rules. Add it to the list in `scripts/ci-policy.test.mjs` too.
