// Debug page and API for test stands (DEBUG_UI=1, never on by default). Auth is the AI connection's secret — what
// an MCP client already holds — so the page can do exactly what that AI can, plus pick the delivery channel and see
// the relay's side: socket pings and pongs, pushes with Apple's verdict, answers and how they arrived.
// The event log is metadata only (no health data), per device, in RAM, for an hour.
import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { Connection, Device, Store } from "./db.ts";
import { bearerOf } from "./api.ts";
import { CHANNELS, LIVE_WITHIN_MS, PING_EVERY_MS, type Hub } from "./hub.ts";
import { callTool, relayStatus, withTiming } from "./mcp.ts";
import { REQUEST_TTL_MS } from "./protocol.ts";
import { TOOLS } from "./tools.ts";
import { Limiter } from "./api.ts";

const ASSETS = [
  { path: "/debug", file: "index.html", type: "text/html; charset=utf-8" },
  { path: "/debug/debug.js", file: "debug.js", type: "text/javascript; charset=utf-8" },
  { path: "/debug/debug.css", file: "debug.css", type: "text/css; charset=utf-8" },
];

export function registerDebug(app: FastifyInstance, deps: { store: Store; hub: Hub; config: Config }) {
  const { store, hub, config } = deps;
  for (const a of ASSETS) {
    const body = readFileSync(new URL(`../debug/${a.file}`, import.meta.url), "utf8");
    app.get(a.path, { logLevel: "warn" }, (_req, reply) => reply.header("Cache-Control", "no-store").type(a.type).send(body));
  }
  app.get("/debug/", { logLevel: "warn" }, (_req, reply) => reply.redirect("/debug"));

  // the page polls state every second; calls may wait 40 s for the phone
  const reads = new Limiter(300, 60_000);
  const calls = new Limiter(60, 60_000);
  const authed = (req: FastifyRequest, reply: FastifyReply, limiter: Limiter): { connection: Connection; device: Device } | undefined => {
    const h = req.headers.authorization;
    const connection = store.authConnection(bearerOf(h));
    const device = connection && store.getDevice(connection.device_id);
    if (!connection || !device) {
      reply.code(401).send({ error: "Unknown or revoked connection." });
      return;
    }
    if (!limiter.take(connection.id)) {
      reply.code(429).send({ error: "Slow down." });
      return;
    }
    return { connection, device };
  };

  app.get("/debug/api/state", { logLevel: "warn" }, async (req, reply) => {
    const a = authed(req, reply, reads);
    if (!a) return;
    const { connection, device } = a;
    return {
      now: Date.now(),
      relay: {
        version: config.version,
        request_ttl_ms: REQUEST_TTL_MS,
        ping_every_ms: PING_EVERY_MS,
        live_within_ms: LIVE_WITHIN_MS,
        approval_wait_ms: config.approvalWaitMs,
      },
      connection: { id: connection.id, label: connection.label, client_name: connection.client_name },
      device: {
        id: device.id.slice(0, 8),
        push_token: !!device.apns_token,
        apns_env: device.apns_env,
        push_mode: device.push_mode,
        can_push: hub.canPush(device),
        last_seen_at: device.last_seen_at,
      },
      status: relayStatus({ hub, device, connection, config }).structuredContent,
      socket: hub.socketInfo(device.id),
      pending: hub.debugPending(device.id),
      events: hub.events(device.id).slice(-150),
      tools: TOOLS.map((t) => t.name),
      channels: CHANNELS,
    };
  });

  app.post<{ Body: { tool?: string; args?: unknown; channel?: string } }>("/debug/api/call", async (req, reply) => {
    const a = authed(req, reply, calls);
    if (!a) return;
    const def = TOOLS.find((t) => t.name === req.body?.tool);
    if (!def) return reply.code(400).send({ error: "Unknown tool." });
    const parsed = z.object(def.inputSchema).safeParse(req.body?.args ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ") });
    }
    const channel = CHANNELS.find((c) => c === req.body?.channel) ?? "auto";
    const abort = new AbortController();
    reply.raw.on("close", () => abort.abort()); // the page went away: stop waiting for the phone
    const started = Date.now();
    const { result, timing } = await callTool({ store, hub, config, ...a }, def, parsed.data as Record<string, unknown>, abort.signal, channel);
    // the page shows the timing table; AI clients never get it
    return { tool: def.name, channel, elapsed_ms: Date.now() - started, result: withTiming(result, timing) };
  });
}
