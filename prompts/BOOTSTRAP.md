# Claude Code Bootstrap Prompt

You are starting implementation of DurableKit. Read `CLAUDE.md`, `AGENTS.md`, `docs/PRODUCT_SPEC.md`, `docs/IMPLEMENTATION_PLAN.md`, and `docs/ACCEPTANCE_CRITERIA.md` before making changes.

The selected decisions are:

- Runtime: Cloudflare Workers + SQLite-backed Durable Objects only.
- WebSocket: Hibernatable WebSocket API by default.
- Agent: Claude Code primary, autonomous for safe reversible work.
- Approval gates: remote deploy, publish/release, destructive operations, billing, secrets, permissions, force push, license changes, external paid services, breaking API changes.
- Codex paid features are not available and must not be required.
- Initial packaging: one TypeScript package, not a premature monorepo.

Your first task is Phase 0 in `docs/IMPLEMENTATION_PLAN.md`.

Operating instructions:

1. Inspect the current repository and git status. Do not overwrite existing user work.
2. Check installed Node/package manager/tool versions.
3. Verify current official Cloudflare docs for Durable Objects SQLite storage, WebSocket Hibernation, Wrangler migrations, and Cloudflare Vitest testing. Cite links in docs/ADRs where behavior matters.
4. Create or adapt the minimal project skeleton.
5. Implement only Phase 0. Do not jump ahead to a full SDK.
6. Run every available quality check and fix failures caused by your changes.
7. Do not deploy, publish, tag, push, or access secrets.
8. At completion, report exact files changed, commands run, test outcomes, unresolved questions, and whether Phase 0 exit criteria are met.

After Phase 0 passes, continue automatically to Phase 1 only if no approval-gated decision is needed. Keep each phase as a small reviewable slice. If an API design decision is hard to reverse, write an ADR and ask the maintainer to approve it before locking the public contract.
