// Bindings of tests/room/fixture/wrangler.jsonc, visible to the room tests via `env`.
import type { FixtureEnv } from "./fixture/worker.js";

declare global {
  namespace Cloudflare {
    // Declaration merging needs the (empty) interface form.
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface Env extends FixtureEnv {}
  }
}
