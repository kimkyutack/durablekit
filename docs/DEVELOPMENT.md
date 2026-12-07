# Development Guide

## Prerequisites

- Node.js ≥ 22.13. `.nvmrc` pins 24; run `nvm use` if you use nvm.
- npm. It ships with Node.js, and no other package manager is needed.
- No Cloudflare account or credentials. All tests run locally in workerd through Miniflare.

## Setup

```sh
npm ci
```

## Scripts

| Script                 | What it does                                                                      |
| ---------------------- | --------------------------------------------------------------------------------- |
| `npm run check`        | Runs every quality gate below in CI order (except `pack:check`).                  |
| `npm run format:check` | Runs Prettier in check mode. `npm run format` rewrites files.                     |
| `npm run lint`         | Runs ESLint with type-aware `typescript-eslint` strict rules. Any warning fails.  |
| `npm run typecheck`    | Runs `tsc` on the library and tests (Workers types) and on the tool config files. |
| `npm test`             | Runs Vitest. Tests execute inside workerd through `@cloudflare/vitest-plugin`.    |
| `npm run build`        | Emits ESM JavaScript and `.d.ts` files into `dist/` with `tsc`.                   |
| `npm run pack:check`   | Runs `npm pack --dry-run` to inspect what would ship. Run it after `build`.       |

## Repository layout

```text
src/                 Library source. src/index.ts is the only public entry point.
tests/unit/          Unit tests (Vitest project "unit", run in workerd).
tests/integration/   Durable Object / WebSocket integration tests against spike/ (project "integration").
tests/room/          Room API tests (project "room") against tests/room/fixture, a Worker using the public API.
spike/               Phase 1 platform spike Worker + wrangler.jsonc (not shipped; ADR-0010).
docs/                Specs, ADRs, platform notes, security policy.
.github/             CI workflow and Dependabot configuration.
```

Internal modules (`src/core`, `src/protocol`, `src/room`, `src/session`, `src/durable-object`, `src/testing`) are created when the phase that needs them begins. See [ARCHITECTURE.md](ARCHITECTURE.md).

## Running the spike locally

```sh
npx wrangler dev --config spike/wrangler.jsonc
```

This starts a local workerd instance only and needs no Cloudflare login. Connect a WebSocket client to `ws://localhost:8787/rooms/<room>/ws`. `npm test` covers the same behaviour automatically. The integration suite takes about 35 s, about 30 s of which is a deliberate eviction-timeout test (docs/PLATFORM_SPIKE.md, F8).

## TypeScript configuration

- `tsconfig.json` is the strict configuration for `src/` and `tests/`. It uses `@cloudflare/workers-types` and the Vitest plugin's types, and does not emit.
- `tsconfig.build.json` emits `src/` into `dist/`.
- `tsconfig.node.json` checks the tool config files that run in Node.js.

Besides `strict`, the configuration enables `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`, `noUnusedLocals`/`Parameters` and `verbatimModuleSyntax`.

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and on pushes to `main`. It has two jobs:

- **checks**: format, lint, typecheck, build and package dry-run, on the `.nvmrc` Node version.
- **test**: the test suite on Node 22, 24 and 26.

The workflow token is read-only and the workflow uses no secrets, so fork pull requests are safe. Third-party actions are pinned to commit SHAs. Dependabot keeps npm packages and actions up to date.

## Approval-gated actions

The maintainer must approve these first: `wrangler deploy`, `npm publish`, tags and releases, pushes to shared branches, license changes, and anything that uses secrets. `package.json` has `"private": true` so that an accidental publish fails.

## Decided

- **License (decided 2026-12-07).** Apache-2.0: see `LICENSE` and the `license` field in `package.json`. The copyright holder is KimKyu Tack. The MIT proposal in `README-FIRST.md` was not adopted.

## Open decisions

- **npm package name.** The unscoped name `durablekit` was unclaimed on 2026-12-01. Claiming it means publishing, which needs approval.
- **Durable Object declaration syntax** (`exports` vs `migrations`). See ADR-0008; Phase 1 decides it.
