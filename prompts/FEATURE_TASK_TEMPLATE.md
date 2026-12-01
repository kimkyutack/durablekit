# Feature task template for Claude Code

Implement: [describe one narrowly scoped feature]

Before coding:

- Read AGENTS.md and relevant docs.
- Inspect existing implementation and tests.
- Identify public API, persistence, protocol, security, and migration impact.
- State acceptance criteria and risks.

Implementation:

- Make the smallest coherent vertical slice.
- Add unit and Cloudflare runtime integration tests.
- Update public docs/examples/changelog/ADR as required.
- Do not add dependencies without a short justification and license/runtime review.

Validation:

- Run formatting, lint, typecheck, unit tests, integration tests, build, and package checks that exist.
- Review git diff for unrelated changes, secrets, and accidental generated files.

Do not deploy, publish, push, tag, delete data, or change remote settings. Report results and ask before any approval-gated action.
