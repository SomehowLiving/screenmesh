/**
 * Checks what the Worker adds over the Fastify relay: workspaces and queued
 * envelopes survive a restart, and open connections survive the Durable
 * Object going to sleep. Starts its own `wrangler dev` with throwaway storage.
 *
 * Run: pnpm --filter @screenmesh/worker test:restart
 * WRANGLER can name a wrangler binary; otherwise it's fetched with npx.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { exportPublicKey, generateIdentity, randomId, sign } from "@screenmesh/crypto";
import { toBase64, type RelayServerMessage } from "@screenmesh/protocol";

const PORT = 8791;
const HTTP = `http://127.0.0.1:${PORT}/api`;
const storage = mkdtempSync(path.join(tmpdir(), "screenmesh-worker-"));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(): Promise<ChildProcess> {
  const [cmd, ...pre] = process.env.WRANGLER ? [process.env.WRANGLER] : ["npx", "-y", "wrangler@4"];
  const child = spawn(
    cmd!,
    [...pre, "dev", "--port", String(PORT), "--inspector-port", "9311", "--persist-to", storage],
    { cwd: path.join(import.meta.dirname, ".."), stdio: "ignore", detached: true },
  );
  for (let i = 0; i < 120; i++) {
    if (await fetch(`${HTTP}/health`).then((r) => r.ok, () => false)) return child;
    await wait(250);
  }
  throw new Error("wrangler dev didn't start");
}

async function stop(child: ChildProcess): Promise<void> {
  // The whole process group: wrangler runs workerd as a child.
  process.kill(-child.pid!, "SIGTERM");
  while (await fetch(`${HTTP}/health`).then(() => true, () => false)) await wait(100);
}

async function post(url: string, body: unknown): Promise<void> {
  const res = await fetch(`${HTTP}${url}`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`POST ${url} -> ${res.status} ${await res.text()}`);
}

type Device = Awaited<ReturnType<typeof generateIdentity>>;

/** Connects and authenticates; `next` waits for a message of one type. */
async function connect(device: Device, workspaceId: string) {
  const ws = new WebSocket(`${HTTP.replace("http", "ws")}/relay`);
  const inbox: RelayServerMessage[] = [];
  ws.onmessage = (event) => inbox.push(JSON.parse(String(event.data)) as RelayServerMessage);
  async function next<T extends RelayServerMessage["type"]>(type: T) {
    for (let i = 0; i < 100; i++) {
      const at = inbox.findIndex((msg) => msg.type === type);
      if (at >= 0) return inbox.splice(at, 1)[0] as Extract<RelayServerMessage, { type: T }>;
      await wait(50);
    }
    throw new Error(`no "${type}" message; got ${JSON.stringify(inbox)}`);
  }
  const { nonce } = await next("challenge");
  const signature = toBase64(await sign(device, new TextEncoder().encode(nonce)));
  ws.send(JSON.stringify({ type: "auth", deviceId: device.deviceId, workspaceId, signature }));
  const { queued } = await next("authOk");
  return { ws, next, queued };
}

const [a, b] = [await generateIdentity(), await generateIdentity()];
const info = async (device: Device) => ({
  id: device.deviceId, name: "test", publicKey: await exportPublicKey(device.publicKey), type: "laptop",
});
const id = randomId();
const pairingToken = randomId();
// The relay only reads the header, so a stand-in payload is enough.
const envelope = (note: string) => JSON.stringify({
  type: "envelope",
  envelope: { senderDeviceId: a.deviceId, recipientDeviceId: b.deviceId, workspaceId: id, note },
});

let server = await start();
try {
  await post("/workspaces", {
    workspace: { id, name: "restart", createdAt: Date.now() },
    device: await info(a), pairingToken, tokenExpiresAt: Date.now() + 60_000,
  });
  await post(`/workspaces/${id}/join`, { pairingToken, device: await info(b) });
  const first = await connect(a, id);
  first.ws.send(envelope("queued before the restart"));
  first.ws.send(JSON.stringify({ type: "ping" }));
  await first.next("pong");

  await stop(server);
  server = await start();
  const second = await connect(a, id);
  console.log("[1/3] workspace and devices survived a restart");

  const other = await connect(b, id);
  const late = await other.next("envelope");
  if (other.queued !== 1 || !JSON.stringify(late).includes("queued before the restart")) {
    throw new Error("the queued envelope was lost");
  }
  console.log("[2/3] queued envelope survived a restart and was delivered");

  await wait(15_000); // idle Durable Objects sleep after about 10 seconds
  second.ws.send(envelope("sent after a nap"));
  if (!JSON.stringify(await other.next("envelope")).includes("sent after a nap")) throw new Error("wrong envelope");
  console.log("[3/3] idle connections still deliver");
  console.log("RESTART SMOKE OK");
} finally {
  await stop(server);
  rmSync(storage, { recursive: true, force: true });
}
process.exit(0);
