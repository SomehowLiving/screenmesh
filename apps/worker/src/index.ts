import { DurableObject } from "cloudflare:workers";
import type { EnvelopeJson } from "@screenmesh/protocol";
import { WorkspaceRegistry, type WorkspaceSnapshot } from "../../server/src/registry.js";
import {
  Relay,
  type EnvelopeQueue,
  type RelaySession,
  type RelaySocket,
} from "../../server/src/relay-core.js";
import {
  createWorkspace,
  workspaceAction,
  WORKSPACE_ACTIONS,
  type ApiReply,
  type WorkspaceAction,
} from "../../server/src/workspace-api.js";

/**
 * ScreenMesh on Cloudflare: the same relay and pairing API as apps/server,
 * on the web app's own address.
 *
 * One Durable Object holds every workspace, because a device opens its
 * WebSocket before it says which workspace it belongs to. The object sleeps
 * between messages without dropping connections (WebSocket hibernation), so
 * anything that has to outlast a nap is in its SQLite storage: workspaces,
 * device public keys and queued ciphertext. As on the Fastify server, it
 * never has the keys to read content.
 */
interface Env {
  RELAY: DurableObjectNamespace<RelayObject>;
}

/** Same limit as Fastify's default. */
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_QUEUE_PER_DEVICE = 1000;
/** A SQLite value can hold 2 MB; larger envelopes can't be queued. */
const MAX_QUEUED_CHARS = 1_900_000;
/** How long an expired workspace still answers "expired" before it's deleted. */
const KEEP_EXPIRED_MS = 7 * 24 * 60 * 60 * 1000;

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/health") return Response.json({ ok: true });
    // LAN addresses only mean something when the server runs on your own network.
    if (pathname === "/api/info") return Response.json({ addresses: [], interfaces: [] });
    return env.RELAY.getByName("relay").fetch(request);
  },
} satisfies ExportedHandler<Env>;

class SqlQueue implements EnvelopeQueue {
  constructor(private readonly sql: SqlStorage) {}

  push(envelope: EnvelopeJson): boolean {
    const body = JSON.stringify(envelope);
    if (body.length > MAX_QUEUED_CHARS) return false;
    const { n } = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM queue WHERE device = ?", envelope.recipientDeviceId)
      .one();
    if (n >= MAX_QUEUE_PER_DEVICE) return false;
    this.sql.exec(
      "INSERT INTO queue (device, workspace, body) VALUES (?, ?, ?)",
      envelope.recipientDeviceId,
      envelope.workspaceId,
      body,
    );
    return true;
  }

  drain(deviceId: string): EnvelopeJson[] {
    const rows = this.sql
      .exec<{ body: string }>("SELECT body FROM queue WHERE device = ? ORDER BY seq", deviceId)
      .toArray();
    if (rows.length > 0) this.drop(deviceId);
    return rows.map((row) => JSON.parse(row.body) as EnvelopeJson);
  }

  drop(deviceId: string): void {
    this.sql.exec("DELETE FROM queue WHERE device = ?", deviceId);
  }
}

export class RelayObject extends DurableObject<Env> {
  private readonly registry: WorkspaceRegistry;
  private readonly relay: Relay;
  /** The relay compares sockets by identity, so each WebSocket gets one wrapper. */
  private readonly links = new WeakMap<WebSocket, { socket: RelaySocket; session: RelaySession }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { sql } = ctx.storage;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, expires_at INTEGER, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS queue (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT NOT NULL, workspace TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS queue_device ON queue (device, seq);
    `);
    const cutoff = Date.now() - KEEP_EXPIRED_MS;
    sql.exec("DELETE FROM queue WHERE workspace IN (SELECT id FROM workspaces WHERE expires_at < ?)", cutoff);
    sql.exec("DELETE FROM workspaces WHERE expires_at < ?", cutoff);

    this.registry = new WorkspaceRegistry((ws) => {
      sql.exec(
        "INSERT OR REPLACE INTO workspaces (id, expires_at, body) VALUES (?, ?, ?)",
        ws.id,
        ws.expiresAt ?? null,
        JSON.stringify(ws),
      );
    });
    for (const row of sql.exec<{ body: string }>("SELECT body FROM workspaces")) {
      this.registry.restore(JSON.parse(row.body) as WorkspaceSnapshot);
    }

    this.relay = new Relay(this.registry, new SqlQueue(sql));
    for (const ws of ctx.getWebSockets()) {
      const session = ws.deserializeAttachment() as RelaySession | null;
      if (session) this.relay.resume(this.link(ws, session).socket, session);
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/relay") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return Response.json({ error: "expected a WebSocket" }, { status: 426 });
      }
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      const socket = this.wrap(server);
      const session = this.relay.connect(socket);
      this.links.set(server, { socket, session });
      server.serializeAttachment(session);
      return new Response(null, { status: 101, webSocket: client });
    }

    const reply = await this.api(request, pathname);
    return Response.json(reply.body, { status: reply.status });
  }

  private async api(request: Request, pathname: string): Promise<ApiReply> {
    const match = /^\/api\/workspaces(?:\/([^/]+)\/([a-z-]+))?$/.exec(pathname);
    const action = match?.[2] as WorkspaceAction | undefined;
    if (request.method !== "POST" || !match || (action && !WORKSPACE_ACTIONS.includes(action))) {
      return { status: 404, body: { error: "not found" } };
    }
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return { status: 413, body: { error: "request too large" } };
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { status: 400, body: { error: "invalid request" } };
    }
    if (!action || !match[1]) return createWorkspace(this.registry, body);
    return workspaceAction(this.registry, this.relay, decodeURIComponent(match[1]), action, body);
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const link = this.links.get(ws);
    if (!link) return;
    const wasKnown = link.session.deviceId;
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    await this.relay.message(link.socket, link.session, text);
    if (link.session.deviceId !== wasKnown) ws.serializeAttachment(link.session);
  }

  override webSocketClose(ws: WebSocket): void {
    this.gone(ws);
  }

  override webSocketError(ws: WebSocket): void {
    this.gone(ws);
  }

  private gone(ws: WebSocket): void {
    const link = this.links.get(ws);
    if (!link) return;
    this.links.delete(ws);
    this.relay.closed(link.socket, link.session);
  }

  private link(ws: WebSocket, session: RelaySession): { socket: RelaySocket; session: RelaySession } {
    const link = { socket: this.wrap(ws), session };
    this.links.set(ws, link);
    return link;
  }

  private wrap(ws: WebSocket): RelaySocket {
    return {
      get open() {
        return ws.readyState === WebSocket.OPEN;
      },
      send: (text) => ws.send(text),
      close: () => ws.close(1000, "closed by relay"),
    };
  }
}
