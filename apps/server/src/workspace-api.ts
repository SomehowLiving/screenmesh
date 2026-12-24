import type {
  CreateWorkspaceRequest,
  JoinWorkspaceRequest,
  RevokeDeviceRequest,
  RotatePairingRequest,
  SetCapabilitiesRequest,
} from "@screenmesh/protocol";
import { isRegistryError, type RegistryError, type WorkspaceRegistry } from "./registry.js";
import type { RelayHandle } from "./relay-core.js";
import { verifyPairingRotationAuthorization } from "./owner-auth.js";

/**
 * Pairing API. Creating a workspace registers the owner device and
 * the first pairing token; joining redeems a token (single-use). The
 * server stores device identities and public keys — never key material
 * for payload encryption (that travels inside the QR).
 *
 * No web framework here: the Fastify server and the Cloudflare Worker both
 * pass in a parsed body and send back what this returns.
 */
export interface ApiReply {
  status: number;
  body: unknown;
}

export const WORKSPACE_ACTIONS = ["join", "pairing-token", "revoke", "capabilities"] as const;
export type WorkspaceAction = (typeof WORKSPACE_ACTIONS)[number];

const invalid: ApiReply = { status: 400, body: { error: "invalid request" } };
const failed = (err: RegistryError): ApiReply => ({ status: err.code, body: { error: err.message } });
const ok: ApiReply = { status: 200, body: { ok: true } };

/** POST /workspaces */
export function createWorkspace(registry: WorkspaceRegistry, input: unknown): ApiReply {
  const body = input as CreateWorkspaceRequest | undefined;
  if (!body?.workspace?.id || !body.device?.id || !body.device.publicKey || !body.pairingToken) {
    return invalid;
  }
  const err = registry.create(body);
  return err ? failed(err) : { status: 201, body: { ok: true } };
}

/** POST /workspaces/:id/:action */
export async function workspaceAction(
  registry: WorkspaceRegistry,
  relay: RelayHandle,
  id: string,
  action: WorkspaceAction,
  input: unknown,
): Promise<ApiReply> {
  switch (action) {
    case "join": {
      const body = input as JoinWorkspaceRequest | undefined;
      if (!body?.pairingToken || !body.device?.id || !body.device.publicKey) return invalid;
      const result = registry.join(id, body, relay.isOnline);
      if (isRegistryError(result)) return failed(result);
      relay.broadcastPresence(id);
      return { status: 200, body: result };
    }
    case "pairing-token": {
      const body = input as RotatePairingRequest | undefined;
      if (!body?.deviceId || !body.pairingToken || !body.signature || !body.nonce) return invalid;
      const owner = registry.getDevice(id, body.deviceId);
      const authorized = owner && await verifyPairingRotationAuthorization({
        workspaceId: id,
        ownerPublicKey: owner.publicKey,
        request: body,
      });
      if (!authorized) return { status: 403, body: { error: "invalid owner authorization" } };
      const err = registry.rotatePairing(id, body.deviceId, body.pairingToken, body.tokenExpiresAt, body.nonce);
      return err ? failed(err) : ok;
    }
    case "revoke": {
      const body = input as RevokeDeviceRequest | undefined;
      if (!body?.ownerDeviceId || !body.deviceId) return invalid;
      const err = registry.removeDevice(id, body.ownerDeviceId, body.deviceId);
      if (err) return failed(err);
      relay.disconnectDevice(body.deviceId);
      relay.broadcastPresence(id);
      return ok;
    }
    case "capabilities": {
      const body = input as SetCapabilitiesRequest | undefined;
      if (!body?.deviceId || !Array.isArray(body.capabilities)) return invalid;
      const err = registry.setCapabilities(id, body.deviceId, body.capabilities);
      if (err) return failed(err);
      relay.broadcastPresence(id);
      return ok;
    }
  }
}
