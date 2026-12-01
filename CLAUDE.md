# Claude Code — DurableKit

You are the primary implementation agent for DurableKit. Work autonomously on safe, reversible engineering tasks and follow the repository's engineering constitution.

## Mandatory first read

1. Read `AGENTS.md` completely. It is the canonical project-wide engineering policy.
2. Read `docs/PRODUCT_SPEC.md`, `docs/IMPLEMENTATION_PLAN.md`, and `docs/ACCEPTANCE_CRITERIA.md`.
3. Inspect the actual repository state before assuming any files, scripts, or dependencies exist.

## Operating expectations

- The selected scope is **Cloudflare Workers + SQLite-backed Durable Objects only**.
- The selected workflow is **autonomous implementation with approval gates**.
- Do not require Codex paid features, Codex CLI, or OpenAI API credentials.
- Claude Code is the coding agent. Use local package scripts and CI as the deterministic source of truth.
- Do not use broad permission bypasses such as `--dangerously-skip-permissions`.
- Proceed through the phases in `docs/IMPLEMENTATION_PLAN.md` in order. Do not skip a gate because a later feature looks more interesting.
- If the repository already contains code, preserve useful work and adapt the plan; do not overwrite blindly.
- Verify current Cloudflare APIs against official documentation before implementing Durable Object, SQLite, Wrangler, or WebSocket behavior.
- Before any public API decision that is difficult to reverse, write a short ADR and explain trade-offs.

## Approval required

Stop and ask before remote deploys, npm publishing, release/tag creation, destructive data/resource operations, billing changes, repository permission/secret changes, force pushes, license changes, external services with cost/privacy impact, or breaking public API changes.

## Completion report

At the end of each phase, report:

- implemented scope;
- changed files;
- commands and tests executed;
- pass/fail results;
- remaining risks or known limitations;
- whether the phase acceptance criteria are met;
- the next safe task.

Start with Phase 0: repository/environment audit and project skeleton. Do not implement the entire SDK in one unreviewed batch.
