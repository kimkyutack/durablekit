import type { VerifyControl } from "./control.js";
import type { VerifySessionRoom } from "./room.js";

/** Bindings of verify/wrangler.jsonc. */
export interface VerifyEnv {
  readonly VERIFY_ROOM: DurableObjectNamespace<VerifySessionRoom>;
  readonly VERIFY_CONTROL: DurableObjectNamespace<VerifyControl>;
  /** Kill switch: every route answers 503 unless this is exactly "1". */
  readonly VERIFY_ENABLED: string;
  /** Free-form build label echoed by `probe:whoami` and every log line. */
  readonly VERIFY_VERSION: string;
  /** Operator secret for `POST /v/ticket` and room cleanup. Never sent to browsers. */
  readonly VERIFY_TOKEN?: string;
  /**
   * Local tests only (verify/scripts/vitest.config.ts); never set in wrangler.jsonc. Without
   * it, a `VERIFY_TOKEN` that starts with `test-only-` is refused, so the placeholder token
   * published in this repository cannot unlock a deployed Worker.
   */
  readonly VERIFY_ALLOW_TEST_TOKEN?: string;
}
