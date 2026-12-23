# AGENTS.md

Single source of truth for humans and coding agents. Subprojects can override with their own AGENTS.md. Agents read the nearest file.

## Project overview

- Monorepo: PNPM + Turborepo
- SDKs: TypeScript `packages/aid`, Go `packages/aid-go`, Python `packages/aid-py`, Rust `packages/aid-rs`, .NET `packages/aid-dotnet`, Java `packages/aid-java`
- Workbench UI: `packages/web` (Next.js). CLI: `packages/aid-doctor`
- Spec source of truth: `protocol/constants.yml`
- Normative docs: `packages/docs/specification.md`
- Workbench architecture: `packages/web/WORKBENCH_COMPONENTS_2.md`
- **Web deployment:** Cloudflare Workers via `@opennextjs/cloudflare`. Worker `agentcommunity-aid` on Taqanu account. Deploy: `pnpm deploy:cf` from `main`. Showcase `_agent.*` records via Terraform in `showcase/terraform/`. Full context: `docs/admin/CLOUDFLARE-MIGRATION.md` in the `agentcommunity_page` repo.
- **Docs export manifest:** Any edit under `packages/docs/**` must be followed by `pnpm docs:verify` and the regenerated `packages/docs/export-manifest.{json,sha256}` committed in the same change. `CI (Docs Authority)` enforces this.

## Repo structure

```
.
├─ AGENTS.md
├─ protocol/
│  └─ constants.yml
├─ packages/
│  ├─ aid/            # TS SDK
│  ├─ aid-go/         # Go SDK
│  ├─ aid-py/         # Python SDK
│  ├─ aid-rs/         # Rust SDK
│  ├─ aid-dotnet/     # .NET SDK
│  ├─ aid-java/       # Java SDK
│  ├─ web/            # Workbench UI
│  └─ aid-doctor/     # CLI
├─ packages/docs/            # Documentation (rendered at /docs by web)
│  ├─ specification.md
│  ├─ Understand/            # Concepts, rationale, FAQ, comparison
│  ├─ quickstart/            # 11 language/protocol guides
│  ├─ Reference/             # API, protocols, security, versioning
│  └─ Tooling/               # aid-doctor, aid-engine, conformance
└─ packages/web/
   └─ WORKBENCH_COMPONENTS_2.md
```

## Quickstart

```bash
pnpm i
pnpm dev:core          # core libs
pnpm dev:web           # workbench -> http://localhost:3000
pnpm dev:all
```

## Build and test matrix

Top level

```bash
pnpm build
pnpm test
pnpm e2e               # loopback only, no live domains
pnpm test:parity       # TS + Go + Python parity suite
pnpm docs:verify       # required when docs or docs-exported content changes
pnpm test:scripts      # repo scripts and workflow rules
pnpm live:check        # real DNS and endpoints; scheduled, never a required check
```

Read `.github/CI.md` before you add or change a check, a workflow or a dependency exception.

Per SDK

```bash
pnpm -C packages/aid test && pnpm -C packages/aid run test:coverage
cd packages/aid-go && go test ./...
python3 -m pip install -e './packages/aid-py[dev]' && python3 -m pytest packages/aid-py
```

## Spec and codegen

- Edit `protocol/constants.yml` only.
- Then generate and commit YAML plus all generated outputs.

```bash
pnpm gen
```

Generated spec module (canonical): `protocol/spec.ts`.
Mirrored for Web (back-compat): `packages/web/src/generated/spec.ts`.

## Examples generation

- Edit `protocol/examples.yml` only for example records.
- Examples are generated for both Terraform deployment and Web UI.
- Includes PKA keys, `aid2` records, and legacy `aid1` compatibility examples.

Generated files:

- Terraform: `showcase/terraform/examples.tf`
- Web constants: `packages/web/src/generated/examples.ts`

TS SDK must export these names from `packages/aid/src/constants.ts`:

```
DNS_SUBDOMAIN
DNS_TTL_MIN
DNS_TTL_MAX
LOCAL_URI_SCHEMES
RawAidRecord
```

### v2.1 notes (Final)

- Release baseline: `packages/docs/specification.md` is v2.1.0.
- Contract baseline: `protocol/constants.yml` schemaVersion is 2.1.0 and specVersion is `aid2`.
- New records default to `v=aid2`; clients retain `aid1` compatibility during the migration window.
- Current keys: `docs` (`d`), `dep` (`e`), and `pka` (`k`). `kid` (`i`) is legacy `aid1` only.
- Aliases: clients must accept single-letter keys for all fields.
- PKA: if `pka`/`k` is present in an `aid2` record, clients must perform the v2 endpoint-proof handshake (RFC 9421 + Ed25519) and derive `keyid` from `k`.
- Domain binding: for `aid2` PKA, clients send the queried host in the `AID-Domain` header by default and report a `domainBound` indicator (`true` only for a verified domain-bound proof — one whose `aid-pka-v2` covered set includes `"aid-domain";req`). Requesting binding does not by itself mitigate unauthorized association — only `domain-binding=require` enforces it. See specification Appendix B.7.
- Fallback: clients may query `/.well-known/agent` on DNS failure.

## Workbench and CLI

Workbench

```bash
pnpm -C packages/web dev
```

Engine may raise `needs_auth`. Provide token. Engine retries once then emits `connection_result`.

CLI

```bash
pnpm -C packages/aid-doctor build && node packages/aid-doctor/dist/cli.js check <domain>
pnpm -C packages/aid-doctor dev
pnpm i -g @agentcommunity/aid-doctor && aid-doctor check <domain>
```

For complete CLI documentation, see the [aid-doctor CLI Reference](packages/docs/Tooling/aid_doctor.md).

## Code style

- TypeScript strict, target ES2022, 2 space indent, lowercase or kebab file names, prefer named exports
- Build with `tsup` to ESM and CJS with d.ts
- ESLint with `unicorn` and Prettier via Husky and lint-staged
- Tests: `*.test.ts` and `*_test.go`
- Writing style for docs: short sentences, no em dash, use active voice

## Testing instructions

- From any package root: `pnpm test`
- Focus a test: `pnpm vitest run -t "<name>"`
- Lint one package: `pnpm lint --filter <pkg>`
- If you change `packages/docs/**`, `README.md`, `AGENTS.md`, or docs tooling/scripts, run `pnpm docs:verify` and commit the updated `packages/docs/export-manifest.json` and `packages/docs/export-manifest.sha256` if they change.

## Security

- Never commit secrets. Use `.env.local` for Workbench.
- DNS edits change trust. Follow `packages/docs/specification.md` for `_agent.<domain>` TXT.
- Keep TTL within `DNS_TTL_MIN`..`DNS_TTL_MAX`.
- If a record includes `pka`, perform the handshake before use.
- `.well-known` is optional and TLS-anchored. Use DNS first.

## Commits and PRs

- Conventional commits. Example: `feat(aid): add DoH client`
- Add a Changeset for user visible changes
- PRs must pass `turbo run build test lint`, include tests, and update docs
- PRs that change docs or docs-exported content must also pass `pnpm docs:verify`
- Update `tracking/PHASE_X.md` if applicable

## Extending the Spec

When adding new protocol features (tokens, fields, rules), follow `tracking/SPEC_EXTENSION_PROCESS.md`.
