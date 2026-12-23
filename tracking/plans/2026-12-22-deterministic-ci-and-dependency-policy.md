# Deterministic CI and Dependency Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A required check fails only because of the change under review; everything the outside world can break is watched on a schedule and reported once, in one issue.

**Architecture:** Three layers. (1) Required PR checks are hermetic: loopback only, plus package registries for installs. (2) A scheduled `Live Checks` workflow probes real DNS and endpoints with retries. (3) One dependency policy covers every lockfile: PRs are blocked only by advisories they introduce, and the nightly full scan reports the backlog. Layers 2 and 3 share one issue reporter.

**Tech Stack:** Node 22 (`node:test`, plain `.mjs` scripts), GitHub Actions, OSV-Scanner 2.8.1, JUnit 5, Dependabot version updates.

**Spec:** the Findings and Decisions sections below.

## Findings

| Symptom | Cause (evidence) |
| --- | --- |
| `java` fails at random | JDK `HttpServer` overwrites the `Date` header at send time. The test signs the client's `Date`, so it breaks when the clock ticks between the two. Reproduced in 2 of 12 local runs. The `date-skew` vector therefore never tested the `Date` header. CI also runs only `*HandshakeTest*`. |
| `parity` fails at random | `verify-package-claims` does live discovery of `agentcommunity.org`. That domain has no `_agent` TXT record, so it always uses the 2 s web fallback. `build` runs live showcase lookups too. |
| Apex record missing | `showcase-dns.yml` deletes every `_agent.*` record and recreates only those in Terraform. The apex is not in Terraform. |
| Nightly security scan red since 2026-12-01 | `pnpm audit` runs in all five language legs before CodeQL, so one new advisory stopped CodeQL everywhere and blocked every PR. Nobody was told. |
| Go and Rust advisories unseen | Only npm was audited. OSV reports advisories in `go.mod` and `Cargo.lock`, some CVSS 7.0+. |
| macOS job "cancelled" | GitHub had no macOS runner; the job never started. It is not a required check. |

## Decisions

- OSV-Scanner, not `dependency-review-action`: the repository's dependency graph is disabled and OSV needs no setting.
- Required check names do not change, so the branch ruleset needs no edit. The PR dependency gate is a step in the existing `Security Scanning (javascript-typescript)` leg.
- An advisory gates when its CVSS is 7.0 or higher, or when it has no score (most Go and Rust advisories have none).
- PRs that change no dependency file skip the scan. If the scan itself cannot run, the gate fails closed after 3 attempts with a message that says so.
- Exceptions live in `osv-scanner.toml`, each with a `reason` and an `ignoreUntil` no more than 90 days away.
- Three pull requests, each revertable alone: A (Tasks 1, 2, 3, 6), B (Tasks 4, 5, after A), C (Task 7; merging it changes production DNS).

## Global Constraints

- Published packages keep `engines.node` `>=18.17`; Python keeps `requires-python = ">=3.8"`.
- No SDK runtime behaviour change, except code a dependency upgrade forces.
- Required check names stay: `java`, `rust`, `go`, `dotnet`, `parity`, `python`, `build`, `Security Scanning (javascript-typescript|go|python|java|csharp)`.
- Third-party actions added here are pinned to a full commit SHA; binaries are checked against a SHA-256.
- Workflows declare least-privilege `permissions`; only jobs that report issues get `issues: write`. No job that runs PR code gets it.
- Docs name no companies as examples; use `example.com` or `*.agentcommunity.org`.
- 2-space indent, kebab-case files, conventional commits.

## Review Focus

1. A PR that touches no dependency file while the advisory service is down: passes, no network call.
2. A new advisory published against an unchanged dependency: PRs keep passing; the nightly issue lists it.
3. A live endpoint that fails once and then recovers: no issue is opened.
4. The same failure on consecutive nights: one issue, updated, then closed on recovery.
5. An expired exception: the advisory gates again.

---

### Task 1: Java handshake tests that control every header

**Files:**
- Create: `packages/aid-java/src/test/java/org/agentcommunity/aid/RawHttpServer.java`
- Modify: `packages/aid-java/src/test/java/org/agentcommunity/aid/HandshakeTest.java`

**Interfaces:**
- Produces: `final class RawHttpServer implements AutoCloseable` with `static RawHttpServer start(Function<Request, Response> handler)`, `int port()`, `record Request(String method, String path, Map<String, String> headers)` (header names lower-cased) and `record Response(int status, Map<String, String> headers)`. Built on `ServerSocket`; writes exactly the given headers plus `Content-Length: 0` and `Connection: close`.

- [ ] **Step 1:** Add test `serverSendsDateHeaderVerbatim`: respond with `Date: Thu, 31 Dec 2020 23:00:00 GMT`, assert the JDK `HttpClient` sees exactly that one value. Written against the current `HttpServer` it fails; record that output.
- [ ] **Step 2:** Implement `RawHttpServer` and move `runV1Vector` onto it.
- [ ] **Step 3:** Add regression test `verifiesAgainstResponseDateNotRequestDate`: the server signs and sends a `Date` 2 seconds after the request's; the handshake passes. This is the old flake, made deterministic.
- [ ] **Step 4:** Add test `rejectsStaleDateHeaderWithFreshCreated`: `created` is now, `Date` is 2020, correctly signed; assert `ERR_SECURITY` and the message `HTTP Date header outside acceptance window`.
- [ ] **Step 5:** Run `./gradlew --no-daemon :aid-java:test --rerun-tasks` 15 times; expect 15 × `BUILD SUCCESSFUL`. Commit `test(aid-java): control the signed Date header in handshake tests`.

### Task 2: Split hermetic verification from live checks

**Files:**
- Modify: `scripts/verify-package-claims.mjs`, `scripts/verify-package-claims.test.mjs`, `package.json` (scripts only)
- Create: `scripts/live-check.mjs`, `scripts/live-check.test.mjs`
- Delete: `packages/e2e-tests/src/e2e.ts`, `packages/e2e-tests/src/aid_doctor.e2e.ts` (their live probes move to `live-check.mjs`)
- Modify: `packages/e2e-tests/package.json` (`e2e` runs the loopback `src/pka_e2e.ts`; keep `e2e:pka` as an alias)

**Interfaces:**
- Produces: `pnpm verify:package-claims` (no live domain), `pnpm live:check` (exit 1 on failure; `--report <file>` writes `{ "ok": boolean, "title": string, "body": string }`), `pnpm test:scripts` (`node --test "scripts/**/*.test.mjs"`).
- `scripts/live-check.mjs` exports `runProbes(probes, { attempts = 3, delayMs = 10000, sleep }): Promise<Array<{ name, ok, attempts, error }>>` and `toReport(results): { ok, title, body }`. Title is `Live checks are failing`.

- [ ] **Step 1:** Tests for `runProbes`: fails once then passes gives `ok: true, attempts: 2`; always fails gives `ok: false, attempts: 3` with the last error; one probe's failure does not stop the others. Test for `toReport`: the body names each failed probe and its error.
- [ ] **Step 2:** Implement. Probes, each through the built workspace SDK or CLI: the apex `agentcommunity.org` returns `https://agentcommunity.org/mcp` **from DNS** (`queryName` is `_agent.agentcommunity.org`, fallback disabled); the apex `/.well-known/agent` returns the same URI; `ucp`, `graphql` and `simple` `.agentcommunity.org` resolve from DNS; `aid-doctor check` passes for `ucp` and `graphql`; Python `discover('agentcommunity.org')` returns the same URI (needs `aid-discovery` importable; the probe fails with a clear message if it is not).
- [ ] **Step 3:** In `verify-package-claims.mjs`, replace the four live lookups with loopback ones against the **installed artifacts**: a local HTTP server serves `/.well-known/agent`, and Node and the doctor CLI use it through `AID_ALLOW_INSECURE_WELL_KNOWN=1`. For the Python wheel, replace `aid_py.discover._query_txt_record` with a function returning a fixed record, then call `discover`. Import the module with `importlib.import_module('aid_py.discover')`, because the package re-exports a function of the same name. README checks stay.
- [ ] **Step 4:** Add a test that `verify-package-claims.mjs` passes with public DNS and the live site unreachable but registries reachable: run it with `agentcommunity.org` blocked and assert exit 0. If blocking is impractical in-process, assert that the script passes no `agentcommunity.org` domain to any `discover` or `check` call.
- [ ] **Step 5:** Run `pnpm test:scripts`, `pnpm verify:package-claims`, `pnpm e2e`, `pnpm live:check`. The apex DNS probe is expected to fail until Task 7 is merged; all others pass. Commit `test: separate hermetic checks from live checks`.

### Task 3: Dependency policy and issue reporter

**Files:**
- Create: `scripts/dependency-policy.mjs`, `scripts/dependency-policy.test.mjs`, `scripts/report-issue.mjs`, `scripts/report-issue.test.mjs`, `scripts/install-osv-scanner.sh`, `osv-scanner.toml`, `.github/dependabot.yml`

**Interfaces:**
- `node scripts/dependency-policy.mjs diff --base <sha>`: exit 1 only for gating advisories absent from the base. `node scripts/dependency-policy.mjs full --report <file>`: scans everything, writes the same report shape as Task 2 with title `Dependency advisories need attention`, exits 0 when the scan ran.
- Exports `isGating(group): boolean`, `newAdvisories(baseScan, headScan): Advisory[]`, `touchesDependencies(paths): boolean`, `validateExceptions(toml, now): string[]`.
- `node scripts/report-issue.mjs --report <file> --label <label>`: with `gh`, creates the issue when failing and none is open, updates its body when one is, comments and closes it on recovery. Finds it by label plus the hidden marker `<!-- aid-monitor:<label> -->`, authored by `github-actions[bot]`. Exports `planAction(report, openIssue): 'create' | 'update' | 'close' | 'none'`.
- `scripts/install-osv-scanner.sh <dir>`: installs 2.8.1 linux_amd64, SHA-256 `57f5f728d1d2e5fe74c38e9e900d3ce707316b206360cfc3a798eb997d183b1f`.

- [ ] **Step 1:** Tests. `isGating`: `7.0` true, `6.9` false, empty score true. `newAdvisories`: identity is ecosystem + package + any shared alias, so a version bump that keeps an old advisory is not new, and the same advisory reaching a second package is. `touchesDependencies`: true for `pnpm-lock.yaml`, any `package.json`, `go.mod`, `go.sum`, `Cargo.toml`, `Cargo.lock`, `*.csproj`, `pyproject.toml`, `build.gradle`, `gradle.lockfile`, `osv-scanner.toml`; false for `README.md`. `validateExceptions`: rejects a missing `reason`, a missing `ignoreUntil`, and one more than 90 days away. `planAction`: all four outcomes.
- [ ] **Step 2:** Implement. `diff` checks the base out in a temporary `git worktree` and scans both trees with the head's `osv-scanner.toml`; three attempts for scanner errors (exit codes other than 0 and 1), then exit 2 with `Dependency scan could not run`.
- [ ] **Step 3:** `.github/dependabot.yml`: weekly, one group per ecosystem for minor and patch updates, for `npm` `/`, `gomod` `/packages/aid-go`, `cargo` `/packages/aid-rs`, `pip` `/packages/aid-py`, `nuget` `/packages/aid-dotnet`, `gradle` `/` (the Gradle build, settings and wrapper are at the repository root), `github-actions` `/`; `open-pull-requests-limit: 3`.
- [ ] **Step 4:** Run the tests, then `diff --base origin/main` (exit 0) and `full` (report lists npm, Go and crates.io). Commit `feat(ci): add one dependency policy for every ecosystem`.

### Task 4: JavaScript dependencies to zero gating advisories

**Files:** `package.json`, `pnpm-lock.yaml`, `packages/*/package.json`, and any source or config an upgrade forces.

- [ ] **Step 1:** Remove web dependencies nothing imports, checking each by search and by build: `react-use`, `react-confetti`, `date-fns`, `embla-carousel-react`, `cmdk`, `next-themes`, and the unused `@radix-ui` packages. Keep any that is a peer or is imported indirectly.
- [ ] **Step 2:** Upgrade direct dependencies within their current major. Go to a new major only where the advisory has no fix in the current one (`vitest` and `vite`, `jsdom`), choosing the lowest major that clears it.
- [ ] **Step 3:** Use `pnpm.overrides` only for transitive packages whose parent allows no fixed version. Scope them (`parent>child`) or bound them to one major. Remove overrides that no longer change the lockfile.
- [ ] **Step 4:** Verify: OSV reports no gating npm advisory; `pnpm build`, `pnpm lint`, `pnpm test` (Python runner aside), `pnpm -C packages/web type-check` and `pnpm e2e` pass; `pnpm -C packages/web build:cf` succeeds; the home page, a docs page with a Mermaid diagram, and a workbench lookup work in a browser with no console errors. Commit in reviewable steps.

### Task 5: Go, Rust, .NET, Java and Python dependencies to zero gating advisories

**Files:** `packages/aid-go/go.{mod,sum}`, `packages/aid-rs/Cargo.{toml,lock}`, `packages/aid-dotnet/**/*.csproj`, `packages/aid-java/build.gradle`, `packages/aid-java/gradle.lockfile`, and any source an upgrade forces.

- [ ] **Step 1:** Go: upgrade `golang.org/x/net` and `x/text`, letting the `go` directive rise only as far as they require. `go vet ./... && go test ./...`.
- [ ] **Step 2:** Rust: `cargo update`, then raise manifest versions where the fix is out of range (`hickory-resolver`, `idna`). Replace a dependency that only a dev tool pulls in when it has no fix. Run the exact commands in `ci-rust.yml`.
- [ ] **Step 3:** Java: enable `dependencyLocking { lockAllConfigurations() }`, commit the lockfile so the scan sees Java, upgrade what it reports, and correct the comment saying CI runs a filtered subset. Run the full suite.
- [ ] **Step 4:** .NET: upgrade what OSV reports. Run the `ci-dotnet.yml` commands in the `mcr.microsoft.com/dotnet/sdk:9.0` container.
- [ ] **Step 5:** OSV reports no gating advisory outside npm. Anything without a fix gets a dated `osv-scanner.toml` entry. One commit per language.

### Task 6: Wire the workflows and document the rules (after Tasks 1 to 3)

**Files:**
- Modify: `ci-java.yml`, `ci-typescript.yml`, `ci-parity.yml`, `ci-go.yml`, `ci-docs-authority.yml`, `security.yml`, `.nvmrc`, `.node-version`
- Create: `.github/workflows/live-checks.yml`, `.github/CI.md`, `scripts/ci-policy.test.mjs`
- Modify: `CONTRIBUTING.md`, `AGENTS.md`, `CLAUDE.md`, `README.md`, `SECURITY.md`, `.github/ARCHITECTURE.md`

- [ ] **Step 1:** Write `scripts/ci-policy.test.mjs`, which reads the workflow YAML and asserts: no workflow triggered by `pull_request` runs `live:check`; a job holding `issues: write` in a workflow triggered by `pull_request` has an `if` that limits it to `schedule` or `workflow_dispatch`; every required check name in Global Constraints still exists; every action added outside `actions/*` is SHA-pinned. It fails now.
- [ ] **Step 2:** `ci-java.yml` runs the whole suite. `ci-typescript.yml` runs `pnpm test:scripts`; the macOS leg leaves pull requests and runs in `live-checks.yml`, which reports it. All Node setup reads `.nvmrc`, raised to the current Node 22 release; Go setup reads `packages/aid-go/go.mod`.
- [ ] **Step 3:** `security.yml`: drop `pnpm audit` from the matrix; add the `diff` step to the `javascript-typescript` leg for pull requests, after CodeQL has uploaded so a dependency failure never hides code analysis.
- [ ] **Step 4:** `live-checks.yml` (every 6 hours, plus manual): job `live` runs `pnpm live:check`; job `dependencies` (daily and manual) runs `full`; job `macos` (daily and manual) runs `pnpm e2e`. Each reports through `report-issue.mjs` with labels `ci-live`, `ci-dependencies`, `ci-macos`, creating the label if missing.
- [ ] **Step 5:** `.github/CI.md`: the three layers, what each check may depend on, how to add a check, what to do when an issue opens, how to add an exception, how to run each locally. Link it from the other docs and correct what they now say wrongly (`pnpm e2e` is no longer live).
- [ ] **Step 6:** `pnpm test:scripts` passes, `actionlint` is clean. Commit `ci: make required checks deterministic and monitor the rest`.

### Task 7: Publish the apex record (separate PR, production DNS)

**Files:** `showcase/terraform/main.tf`, `showcase/terraform/README.md`, `protocol/examples.yml`, and `pnpm gen` output.

- [ ] **Step 1:** Add `production_records` in `main.tf`, merged into `records`, holding `apex = { name = "_agent", value = "v=aid2;u=https://agentcommunity.org/mcp;p=mcp;s=Agent Community;d=https://agentcommunity.org/developers" }`, the same content as the live `/.well-known/agent`.
- [ ] **Step 2:** Move the `complete` example's `e=` from `2026-12-31T23:59:59Z` to `2027-12-31T23:59:59Z`; it is about to expire. Run `pnpm gen`.
- [ ] **Step 3:** README: the apex is managed here, and why the purge step made that necessary.
- [ ] **Step 4:** `terraform fmt -check` and `terraform validate` pass; the TypeScript parser accepts the record. Commit `fix(showcase): publish the agentcommunity.org record from terraform`.
