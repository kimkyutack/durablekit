// Bindings and main module of verify/wrangler.jsonc, visible to the verify tests via
// `env` and `exports` (same hand-written pattern as spike/src/env.d.ts).
import type { VerifyEnv } from "../src/env.js";
import type * as VerifyModule from "../src/index.js";

declare global {
  namespace Cloudflare {
    // Declaration merging needs the (empty) interface form.
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface Env extends VerifyEnv {}

    interface GlobalProps {
      mainModule: typeof VerifyModule;
      durableNamespaces:
        | "VerifySessionRoom"
        | "VerifyIdle30Room"
        | "VerifyIdle90Room"
        | "AlarmProbe"
        | "VerifyControl";
    }
  }
}
