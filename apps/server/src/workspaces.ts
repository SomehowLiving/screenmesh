import type { FastifyInstance } from "fastify";
import type { WorkspaceRegistry } from "./registry.js";
import type { RelayHandle } from "./relay-core.js";
import { createWorkspace, workspaceAction, WORKSPACE_ACTIONS } from "./workspace-api.js";

/** Serves the pairing API (workspace-api.ts) as Fastify routes. */
export async function registerWorkspaceRoutes(
  app: FastifyInstance,
  registry: WorkspaceRegistry,
  relay: RelayHandle,
): Promise<void> {
  app.post("/workspaces", async (req, reply) => {
    const { status, body } = createWorkspace(registry, req.body);
    return reply.code(status).send(body);
  });

  for (const action of WORKSPACE_ACTIONS) {
    app.post(`/workspaces/:id/${action}`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const { status, body } = await workspaceAction(registry, relay, id, action, req.body);
      return reply.code(status).send(body);
    });
  }
}
