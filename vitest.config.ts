import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// All tests run inside workerd (the open-source Workers runtime) via the official
// Cloudflare Vitest plugin, so Node-only APIs cannot leak into library code unnoticed.
// See docs/DECISIONS.md, ADR-0007.
//
// The compatibility date must not be newer than the installed workerd build supports.
// Keep it equal to `compatibility_date` in spike/wrangler.jsonc.
export const COMPATIBILITY_DATE = "2026-11-27";

export default defineConfig({
  test: {
    projects: [
      {
        // Pure unit tests: no Worker entry point or bindings.
        plugins: [
          cloudflareTest({
            miniflare: { compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: [] },
          }),
        ],
        test: { name: "unit", include: ["tests/unit/**/*.test.ts", "src/**/*.test.ts"] },
      },
      {
        // Integration tests against the Phase 1 spike Worker and its SQLite-backed
        // Durable Object, configured from the same wrangler.jsonc used by `wrangler dev`.
        plugins: [cloudflareTest({ wrangler: { configPath: "./spike/wrangler.jsonc" } })],
        test: { name: "integration", include: ["tests/integration/**/*.test.ts"] },
      },
      {
        // Room API tests against a test Worker that uses the library's public entry point.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./tests/room/fixture/wrangler.jsonc" },
            // Slice 4.1: enables the internal test hooks of room objects in this project
            // only (src/durable-object/internal-test-hooks.ts). Never set in wrangler.jsonc.
            miniflare: {
              bindings: { DURABLEKIT_INTERNAL_TEST_HOOKS: "enabled-for-tests-only" },
            },
          }),
        ],
        test: { name: "room", include: ["tests/room/**/*.test.ts"] },
      },
      {
        // Same fixture Worker as `room`, WITHOUT the internal test-hook binding (a
        // production-like configuration): checks that the hooks stay absent (Slice 4.1).
        plugins: [
          cloudflareTest({ wrangler: { configPath: "./tests/room/fixture/wrangler.jsonc" } }),
        ],
        test: {
          name: "room-hooks-disabled",
          include: ["tests/room-hooks-disabled/**/*.test.ts"],
        },
      },
    ],
  },
});
