import {
  fromBase64,
  type EnvelopeJson,
  type RelayClientMessage,
  type RelayServerMessage,
} from "@screenmesh/protocol";
import { importPublicKey, verify } from "@screenmesh/crypto";
import type { WorkspaceRegistry } from "./registry.js";

/**
 * The encrypted relay without a web framework, so the Fastify server
 * (relay.ts) and the Cloudflare Worker (apps/worker) run the same code.
 */

const MAX_QUEUE_PER_DEVICE = 1000;

/** The little the relay needs from a WebSocket. Compared by identity. */
export interface RelaySocket {
  readonly open: boolean;
  send(text: string): void;
  close(): void;
}

/** What the relay knows about one connection. Plain data, so it can be saved. */
export interface RelaySession {
  nonce: string;
  deviceId?: string;
  workspaceId?: string;
}

/** Envelopes waiting for offline devices. */
export interface EnvelopeQueue {
  /** Returns false when the envelope can't be held (queue full). */
  push(envelope: EnvelopeJson): boolean;
  /** Take everything waiting for a device, oldest first. */
  drain(deviceId: string): EnvelopeJson[];
  drop(deviceId: string): void;
}

export class MemoryQueue implements EnvelopeQueue {
  private readonly queues = new Map<string, EnvelopeJson[]>();

  push(envelope: EnvelopeJson): boolean {
    const queue = this.queues.get(envelope.recipientDeviceId) ?? [];
    if (queue.length >= MAX_QUEUE_PER_DEVICE) return false;
    queue.push(envelope);
    this.queues.set(envelope.recipientDeviceId, queue);
    return true;
  }

  drain(deviceId: string): EnvelopeJson[] {
    const queue = this.queues.get(deviceId) ?? [];
    this.queues.delete(deviceId);
    return queue;
  }

  drop(deviceId: string): void {
    this.queues.delete(deviceId);
  }
}

export interface RelayHandle {
  isOnline(deviceId: string): boolean;
  broadcastPresence(workspaceId: string): void;
  /** Force-close a device's connection and drop its queued envelopes. */
  disconnectDevice(deviceId: string): void;
}

async function verifyDeviceSignature(
  publicKeyB64: string,
  signatureB64: string,
  nonce: string,
): Promise<boolean> {
  try {
    const key = await importPublicKey(publicKeyB64);
    return await verify(key, fromBase64(signatureB64), new TextEncoder().encode(nonce));
  } catch {
    return false;
  }
}

/**
 * Encrypted relay + store-and-forward queue (docs/Security.md §6).
 * Devices authenticate by signing a server nonce with their Ed25519 key.
 * Envelopes are routed on their cleartext header (recipientDeviceId);
 * payloads stay ciphertext end to end. Envelopes for offline recipients
 * wait in the queue and are sent on reconnect.
 */
export class Relay implements RelayHandle {
  private readonly connections = new Map<string, RelaySocket>();

  constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly queue: EnvelopeQueue = new MemoryQueue(),
  ) {}

  isOnline = (deviceId: string): boolean => this.connections.get(deviceId)?.open ?? false;

  broadcastPresence = (workspaceId: string): void => {
    const devices = this.registry.presence(workspaceId, this.isOnline);
    if (devices.length === 0) return;
    for (const deviceId of this.registry.deviceIds(workspaceId)) {
      const socket = this.connections.get(deviceId);
      if (socket?.open) this.sendTo(socket, { type: "presence", devices });
    }
  };

  disconnectDevice = (deviceId: string): void => {
    this.queue.drop(deviceId);
    const socket = this.connections.get(deviceId);
    if (socket) {
      this.connections.delete(deviceId);
      socket.close();
    }
  };

  /** A new connection: send it the challenge to sign. */
  connect(socket: RelaySocket): RelaySession {
    const session: RelaySession = { nonce: crypto.randomUUID() };
    this.sendTo(socket, { type: "challenge", nonce: session.nonce });
    return session;
  }

  /** A connection that outlived this object's memory (Durable Object hibernation). */
  resume(socket: RelaySocket, session: RelaySession): void {
    if (session.deviceId) this.connections.set(session.deviceId, socket);
  }

  /** Handles one message, updating `session` in place once it authenticates. */
  async message(socket: RelaySocket, session: RelaySession, raw: string): Promise<void> {
    let msg: RelayClientMessage;
    try {
      msg = JSON.parse(raw) as RelayClientMessage;
    } catch {
      return this.sendTo(socket, { type: "error", reason: "malformed message" });
    }

    switch (msg.type) {
      case "auth": {
        if (this.registry.workspaceExpired(msg.workspaceId)) {
          return this.sendTo(socket, {
            type: "authError",
            reason: "workspace expired",
          });
        }
        const device = this.registry.getDevice(msg.workspaceId, msg.deviceId);
        if (!device) {
          return this.sendTo(socket, {
            type: "authError",
            reason: "device is not registered in this workspace",
          });
        }
        const ok = await verifyDeviceSignature(
          device.publicKey,
          msg.signature,
          session.nonce,
        );
        if (!ok) {
          return this.sendTo(socket, { type: "authError", reason: "bad signature" });
        }
        session.deviceId = msg.deviceId;
        session.workspaceId = msg.workspaceId;
        this.connections.set(msg.deviceId, socket);
        this.registry.touch(msg.workspaceId, msg.deviceId, Date.now());

        const queued = this.queue.drain(msg.deviceId);
        this.sendTo(socket, { type: "authOk", queued: queued.length });
        for (const envelope of queued) {
          if (envelope.expiresAt !== undefined && Date.now() > envelope.expiresAt) continue;
          this.sendTo(socket, { type: "envelope", envelope });
        }
        this.broadcastPresence(msg.workspaceId);
        break;
      }
      case "envelope": {
        if (!session.deviceId || !session.workspaceId) {
          return this.sendTo(socket, { type: "error", reason: "not authenticated" });
        }
        const envelope = msg.envelope;
        if (
          envelope.senderDeviceId !== session.deviceId ||
          envelope.workspaceId !== session.workspaceId
        ) {
          return this.sendTo(socket, { type: "error", reason: "sender mismatch" });
        }
        this.routeOrQueue(envelope);
        break;
      }
      case "forward": {
        // Store-carry-forward: a carrier relays someone else's already
        // signed envelope. senderDeviceId legitimately differs from
        // this connection's device — only the workspace is checked
        // here; the destination verifies the inner signature itself.
        if (!session.deviceId || !session.workspaceId) {
          return this.sendTo(socket, { type: "error", reason: "not authenticated" });
        }
        if (msg.envelope.workspaceId !== session.workspaceId) {
          return this.sendTo(socket, { type: "error", reason: "workspace mismatch" });
        }
        this.routeOrQueue(msg.envelope);
        break;
      }
      case "signal": {
        // WebRTC signaling: forwarded verbatim between authenticated
        // devices; payload media never touches the server.
        if (!session.deviceId || !session.workspaceId) {
          return this.sendTo(socket, { type: "error", reason: "not authenticated" });
        }
        if (!this.registry.getDevice(session.workspaceId, msg.to)) return;
        const peer = this.connections.get(msg.to);
        if (peer && peer.open) {
          this.sendTo(peer, { type: "signal", from: session.deviceId, data: msg.data });
        }
        break;
      }
      case "ping": {
        this.sendTo(socket, { type: "pong" });
        break;
      }
      default:
        break;
    }
  }

  closed(socket: RelaySocket, session: RelaySession): void {
    if (!session.deviceId || !session.workspaceId) return;
    if (this.connections.get(session.deviceId) === socket) {
      this.connections.delete(session.deviceId);
    }
    this.registry.touch(session.workspaceId, session.deviceId, Date.now());
    this.broadcastPresence(session.workspaceId);
  }

  private sendTo(socket: RelaySocket, msg: RelayServerMessage): void {
    socket.send(JSON.stringify(msg));
  }

  /** Route to the recipient if online, else queue (shared by envelope/forward). */
  private routeOrQueue(envelope: EnvelopeJson): void {
    const target = this.connections.get(envelope.recipientDeviceId);
    if (target?.open) this.sendTo(target, { type: "envelope", envelope });
    else this.queue.push(envelope);
  }
}
