import type { FastifyInstance } from "fastify";
import type { WorkspaceRegistry } from "./registry.js";
import { Relay, type RelayHandle, type RelaySocket } from "./relay-core.js";

export type { RelayHandle } from "./relay-core.js";

/** Serves the relay (relay-core.ts) as a Fastify WebSocket route, queueing in memory. */
export async function registerRelay(
  app: FastifyInstance,
  registry: WorkspaceRegistry,
): Promise<RelayHandle> {
  const relay = new Relay(registry);

  app.get("/relay", { websocket: true }, (ws) => {
    const socket: RelaySocket = {
      get open() {
        return ws.readyState === ws.OPEN;
      },
      send: (text) => ws.send(text),
      close: () => ws.close(),
    };
    const session = relay.connect(socket);
    ws.on("message", (raw) => void relay.message(socket, session, String(raw)));
    ws.on("close", () => relay.closed(socket, session));
  });

  return relay;
}
