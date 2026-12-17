// Remote MCP endpoint (Streamable HTTP, stateless). Every request builds a tiny McpServer
// bound to one AI connection; tool calls are forwarded to that connection's phone.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "./config.ts";
import { DEMO_DEVICE_ID, type Connection, type Device, type Store } from "./db.ts";
import { relayOnly, type Channel, type Hub, type Outcome, type Timing } from "./hub.ts";
import { TOOLS, checkRange, describeRequest, type ToolDef } from "./tools.ts";
import { FormulaError, parse } from "./formula.ts";
import { Limiter, bearerOf } from "./api.ts";
import { answer as demoAnswer } from "./demo-phone.ts";

export const BRAND = process.env.BRAND_NAME ?? "Vital Relay";

const INSTRUCTIONS = `${BRAND} reads the user's health data live from their iPhone (Apple Health). Nothing is stored on the relay.
- Start with health_overview: it also tells you today's date and the user's time zone.
- Prefer daily aggregates; ask for raw samples only for short ranges.
- Metric availability depends on the phone and watch; 'hrv' is the phone's own heart-rate variability (Apple Health: SDNN) — use it in custom metrics.
- If a request is pending approval on the phone, tell the user to check their phone, then call get_pending_result.
- Every answer carries a receipt id (e.g. #a4f2) that the user can find in the app's ledger — mention it when you cite numbers.
- This is wellness data, not a medical device. Encourage professional advice for medical concerns.`;

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: t }], isError });

/** The debug page shows where the time of an answer went. A separate content item: the phone's own text stays byte for byte. */
export function withTiming(r: CallToolResult, timing: Timing): CallToolResult {
  return {
    ...r,
    content: [...r.content, { type: "text", text: JSON.stringify({ timing }) }],
    structuredContent: { ...r.structuredContent, timing },
  };
}

/** A tool's answer and, apart from it, its timing: AI clients get only the answer (catalog rules: no service data). */
export type Timed = { result: CallToolResult; timing: Timing };

function render(outcome: Outcome, label: string): Timed {
  return { result: body(outcome, label), timing: outcome.timing };
}

function body(outcome: Outcome, label: string): CallToolResult {
  switch (outcome.status) {
    case "ok":
      return outcome.result as CallToolResult;
    case "error": {
      const hints: Record<string, string> = {
        DENIED: "The user declined, or their permissions for this AI block this data. Do not retry; ask whether they want to allow it in the app.",
        NOT_AUTHORIZED: `The phone's health store has not shared this data type with the app (on iPhone: Settings → Health → Data Access & Devices → ${BRAND}).`,
        LOCKED: "The phone is locked, so its health data is encrypted. Ask the user to unlock the phone and try again.",
        UNSUPPORTED: "The app on the phone does not support this tool yet. Ask the user to update the app.",
        INVALID_ARGS: "The phone rejected the arguments.",
        NO_DATA: "There is no data for this request.",
        INTERNAL: "The phone failed to answer.",
      };
      return text(`${outcome.code}: ${outcome.message}\n${hints[outcome.code] ?? ""}`.trim(), outcome.code !== "NO_DATA");
    }
    case "pending":
      return text(
        `Waiting for the user to approve this on their phone (request_id: ${outcome.requestId}). ` +
          `Tell the user to check their phone, then call get_pending_result with request_id "${outcome.requestId}". ` +
          `The request and its answer expire 10 minutes after it was made.`,
      );
    case "offline":
      if (outcome.reason === "no_socket") return text("The phone has no live socket right now (the request was sent to the live channel only).", true);
      return text(
        outcome.reason === "push_failed"
          ? `The user's phone could not be reached (notification failed). Ask them to open the ${BRAND} app — it answers while open.`
          : `The user's phone is offline. Ask them to open the ${BRAND} app and keep it on screen (live mode), then try again. ` +
              `If they turn on "Requests while the app is closed" in the app's Settings, requests arrive as notifications to approve.`,
        true,
      );
  }
}

export type ToolContext = { store: Store; hub: Hub; config: Config; connection: Connection; device: Device };

/** One tool call as the AI makes it. MCP and the debug page both come through here; `channel` is the debug override. */
export async function callTool(
  ctx: ToolContext,
  def: ToolDef,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  channel?: Channel,
): Promise<Timed> {
  const started = Date.now();
  const local = (result: CallToolResult): Timed => ({ result, timing: relayOnly(started) });
  if (def.name === "relay_status") return local(relayStatus(ctx));
  if (def.name === "get_pending_result") {
    const r = await ctx.hub.collect(ctx.connection.id, String(args.request_id), 25_000, signal);
    if (r === "unknown") return local(text("Unknown or expired request_id. Ask the question again.", true));
    return render(r, ctx.connection.label);
  }
  const bad = checkRange(def, args);
  if (bad) return local(text(bad, true));
  if (def.name === "define_metric") {
    // syntax errors come back instantly, without bothering the phone
    try {
      parse(String(args.expression), "any");
    } catch (e) {
      if (e instanceof FormulaError) return local(text(`Formula error: ${e.message}`, true));
      throw e;
    }
  }
  if (ctx.device.id === DEMO_DEVICE_ID) return render(demoOutcome(def.name, args, started), ctx.connection.label);
  const outcome = await ctx.hub.call({
    device: ctx.device,
    connection: ctx.connection,
    tool: def.name,
    args,
    summary: describeRequest(def.name, args),
    signal,
    channel,
  });
  return render(outcome, ctx.connection.label);
}

/** The reviewers' demo phone answers in-process, at once, with made-up data; nothing is stored. */
function demoOutcome(tool: string, args: Record<string, unknown>, started: number): Outcome {
  const now = Date.now();
  const a = demoAnswer({
    type: "request",
    id: "demo",
    connection: { id: "c_demo", label: "Demo", client_name: null },
    tool,
    args,
    summary: "",
    created_at: now,
    deadline: now,
    via: "live",
  } as Parameters<typeof demoAnswer>[0]);
  const timing = { ...relayOnly(started), channel: "live" as const, phone_ms: Date.now() - now };
  return a.ok ? { status: "ok", result: a.result, timing } : { status: "error", code: a.error.code, message: a.error.message, timing };
}

function buildServer(ctx: ToolContext) {
  const server = new McpServer(
    { name: "vital-relay", title: BRAND, version: ctx.config.version, websiteUrl: ctx.config.publicUrl },
    { instructions: INSTRUCTIONS, capabilities: { tools: {} } },
  );

  for (const def of TOOLS) {
    server.registerTool(
      def.name,
      { title: def.title, description: def.description, inputSchema: def.inputSchema, annotations: def.annotations },
      async (args: Record<string, unknown>, extra) => (await callTool(ctx, def, args, extra.signal)).result,
    );
  }
  return server;
}

export function relayStatus(ctx: { hub: Hub; device: Device; connection: Connection; config: Config }): CallToolResult {
  // "live" only with a socket heard from in the last 15 s — an app suspended by iOS keeps a socket that answers nothing
  const live = ctx.device.id === DEMO_DEVICE_ID || ctx.hub.isLive(ctx.device.id);
  const canNotify = ctx.hub.canPush(ctx.device);
  const mode = live ? "live" : canNotify ? "notify" : "offline";
  // the database has REST calls and answers; the hub has every pong since this process started
  const seen = Math.max(ctx.device.last_seen_at, ctx.hub.lastSeen(ctx.device.id) ?? 0);
  const status = {
    mode,
    phone_last_seen: new Date(seen).toISOString(),
    connection: ctx.connection.label,
    advice:
      mode === "live"
        ? "The app is open — requests are answered immediately."
        : mode === "notify"
          ? "The app is closed — each request sends a notification; the user approves with Face ID."
          : `Ask the user to open the ${BRAND} app.`,
  };
  return { content: [{ type: "text", text: JSON.stringify(status) }], structuredContent: status };
}

/** Finds an initialize request (possibly inside a JSON-RPC batch) to learn the client's self-reported name. */
function clientInfoOf(body: unknown): { name?: string; version?: string } | undefined {
  const msgs = Array.isArray(body) ? body : [body];
  for (const m of msgs) {
    if (m && typeof m === "object" && (m as { method?: string }).method === "initialize") {
      const ci = (m as { params?: { clientInfo?: { name?: string; version?: string } } }).params?.clientInfo;
      if (ci) return { name: String(ci.name ?? ""), version: String(ci.version ?? "") };
    }
  }
}

export function registerMcp(app: FastifyInstance, deps: { store: Store; hub: Hub; config: Config }) {
  // a leaked URL must not be able to flood the phone: 120 MCP requests per minute per connection
  const perConnection = new Limiter(120, 60_000);
  const handle = async (req: FastifyRequest, reply: FastifyReply, secret: string | undefined) => {
    const connection = deps.store.authConnection(secret);
    if (!connection) {
      // RFC 9728: tell OAuth clients where to start; an absent token is not an "invalid_token"
      const meta = `resource_metadata="${deps.config.publicUrl}/.well-known/oauth-protected-resource"`;
      return reply
        .code(401)
        .header("WWW-Authenticate", secret ? `Bearer error="invalid_token", ${meta}` : `Bearer ${meta}`)
        .send({ jsonrpc: "2.0", error: { code: -32001, message: "Unknown or revoked connection. Create a new one in the app." }, id: null });
    }
    if (Array.isArray(req.body)) {
      // batching was removed from MCP; accepting it would let one HTTP request carry 100 tool calls
      return reply.code(400).send({ jsonrpc: "2.0", error: { code: -32600, message: "Batch requests are not supported." }, id: null });
    }
    if (!perConnection.take(connection.id)) {
      return reply
        .code(429)
        .header("Retry-After", "60")
        .send({ jsonrpc: "2.0", error: { code: -32002, message: "Too many requests for this connection — slow down." }, id: null });
    }
    const device = deps.store.getDevice(connection.device_id);
    if (!device) return reply.code(401).send({ jsonrpc: "2.0", error: { code: -32001, message: "Device removed." }, id: null });

    const ci = clientInfoOf(req.body);
    deps.store.touchConnection(connection.id, ci ? { ...ci, userAgent: String(req.headers["user-agent"] ?? "") } : undefined);
    // re-read so the phone sees the fresh client name on the very first call
    const fresh = ci ? (deps.store.getConnection(connection.id) ?? connection) : connection;

    const server = buildServer({ ...deps, connection: fresh, device });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      req.log.error({ err: (err as Error).message }, "mcp request failed");
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "content-type": "application/json" });
        reply.raw.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }));
      }
    }
  };

  const bearer = (req: FastifyRequest) => bearerOf(req.headers.authorization);
  const notAllowed = (_req: FastifyRequest, reply: FastifyReply) =>
    reply.code(405).header("Allow", "POST").send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)." }, id: null });

  // secret-in-path: works in every client that only takes a URL (Claude.ai, ChatGPT)
  app.post<{ Params: { secret: string } }>("/mcp/:secret", (req, reply) => handle(req, reply, req.params.secret));
  // bearer header: Claude Code, Cursor and (later) OAuth access tokens
  app.post("/mcp", (req, reply) => handle(req, reply, bearer(req)));
  for (const path of ["/mcp", "/mcp/:secret"]) {
    app.get(path, notAllowed);
    app.delete(path, notAllowed);
  }
}
