# Security Policy and Threat Model

## Reporting

Do not open public issues for exploitable vulnerabilities. Until a private reporting channel is configured, direct reporters to contact the repository owner through a verified private channel listed in the GitHub repository profile. Add a GitHub Security Advisories private reporting link when enabled.

## Assets

- Room state and persisted session metadata.
- Resume credentials and application identity context.
- Availability and integrity of each room.
- Cloudflare account credentials and deployment configuration.

## Threat actors and assumptions

- Malicious or buggy clients.
- Cross-site browser requests.
- Replayed, malformed, oversized, or high-frequency messages.
- Room-ID guessing and cross-room access attempts.
- Malicious issue/PR content or compromised dependencies.
- Accidental leakage through logs, test fixtures, or examples.

## Required controls

- Runtime schema validation for every inbound message.
- Strict maximum payload sizes and message rates.
- Room capacity and connection-attempt limits.
- Configurable origin allowlist; Origin is not authentication.
- Explicit application authentication/authorization hooks.
- Opaque, scoped, expiring resume credentials.
- SQL parameterization and transaction boundaries.
- Safe error responses and credential redaction.
- Dependency review and automated security checks.
- Least-privilege CI tokens; untrusted fork PR workflows must not receive secrets or write permissions.

## Scope boundary

DurableKit does not provide a complete identity system, anti-cheat engine, or application-specific authorization policy. Integrators must authenticate users and authorize game actions. This limitation must be prominent in docs.
