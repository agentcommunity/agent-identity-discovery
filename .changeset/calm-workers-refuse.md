---
'@agentcommunity/aid': patch
'@agentcommunity/aid-engine': patch
---

Refuse redirects in the SDK itself instead of with `redirect: 'error'`, which Cloudflare Workers reject. The `.well-known` fallback and PKA verification now run on Workers through `@agentcommunity/aid/browser`, and the Node entry's DNSSEC lookup no longer fails silently when bundled for them. `runCheck` accepts `inspectTls: false` for runtimes that cannot read a peer certificate.
