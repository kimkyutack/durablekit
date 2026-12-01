// Hand-written binding types for the spike Worker (kept in sync with spike/wrangler.jsonc).
// Applications would normally generate these with `wrangler types`; the spike avoids a
// generated file because the library is typed with @cloudflare/workers-types (ADR-0009).
import type * as SpikeModule from "./index.js";
import type { SpikeRoom } from "./spike-room.js";

declare global {
  namespace Cloudflare {
    interface Env {
      SPIKE_ROOM: DurableObjectNamespace<SpikeRoom>;
    }

    interface GlobalProps {
      mainModule: typeof SpikeModule;
      durableNamespaces: "SpikeRoom";
    }
  }
}
