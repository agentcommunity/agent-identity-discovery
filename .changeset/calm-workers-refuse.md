---
'@agentcommunity/aid': patch
'@agentcommunity/aid-engine': patch
---

Refuse redirects in the SDK itself instead of with `redirect: 'error'`, which Cloudflare Workers reject. The `.well-known` fallback, DNSSEC lookup and PKA verification now run on Workers through `@agentcommunity/aid/browser`. `runCheck` accepts `inspectTls: false` for runtimes that cannot read a peer certificate.
