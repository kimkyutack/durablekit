import { SpikeRoom } from "./spike-room.js";

export { SpikeRoom };

/** Room names are routing identifiers, not secrets; keep them short and predictable. */
const ROOM_PATTERN = /^\/rooms\/([a-z0-9-]{1,64})\/(ws|ws-standard)$/;

/**
 * Phase 1 spike Worker entry point: validates the route and forwards WebSocket upgrade
 * requests to the room's Durable Object (one object per room name).
 */
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const match = ROOM_PATTERN.exec(url.pathname);
    if (match === null) {
      return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    }
    if (request.method !== "GET") {
      return Response.json({ error: { code: "METHOD_NOT_ALLOWED" } }, { status: 405 });
    }
    const roomName = match[1] ?? "";
    const stub = env.SPIKE_ROOM.getByName(roomName);
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
