# Security Policy

## Report a vulnerability

Please report suspected vulnerabilities privately to [security@agentcommunity.org](mailto:security@agentcommunity.org). Include enough detail to reproduce the issue safely, such as affected package versions, steps, and any proof of concept. Do not open a public issue for an unpatched vulnerability.

We will acknowledge a report within five business days. After we validate it, we will share our assessment and planned next steps when we can do so safely. Response and remediation timing depend on severity, impact, and the information available in the report.

## Scope

This policy covers the AID packages published from this repository, including `@agentcommunity/aid`, `@agentcommunity/aid-doctor`, and `aid-discovery`, plus the public service at [aid.agentcommunity.org](https://aid.agentcommunity.org).

For general usage questions or feature requests, use [GitHub Discussions](https://github.com/orgs/agentcommunity/discussions) instead.

## Dependencies

Pull requests that introduce a serious dependency advisory are blocked, and every lockfile is scanned daily. [How CI works here](.github/CI.md#dependency-policy) describes the policy, its exceptions and what the scan does not see.
