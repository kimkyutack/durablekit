import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Verification Worker tests, run from the repository root:
//   npx vitest run --config verify/scripts/vitest.config.ts
// VERIFY_TOKEN below is a public placeholder, not a credential. The Worker accepts a
// `test-only-` token only when VERIFY_ALLOW_TEST_TOKEN is "1", which is set here and never
// in wrangler.jsonc.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./verify/wrangler.jsonc" },
      miniflare: {
        bindings: {
          VERIFY_TOKEN: "test-only-placeholder-not-a-secret-000000",
          VERIFY_ALLOW_TEST_TOKEN: "1",
        },
      },
    }),
  ],
  test: { name: "verify", include: ["verify/test/**/*.test.ts"] },
});
