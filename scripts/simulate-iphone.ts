// Simulated iPhone: registers a device, creates an AI connection, keeps the live WebSocket
// open and answers tool calls with synthetic (deterministic) health data. Its answers are the
// reference output format for the iOS app (HealthKitQueryExecutor.swift).
//
//   npm run sim -- --server http://localhost:8083            first run creates .sim-device.json
//   npm run sim -- --server https://relay.vitalrelay.app --label "Claude" --new-connection
//   options: --deny hrv_sdnn,heart_rate   --approve-delay 3000   --state .sim-other.json
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import WebSocket from "ws";
import { answer, denyMetrics } from "../src/demo-phone.ts";
import type { ToPhone } from "../src/protocol.ts";

// ── args ──────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const opt = (name: string, d?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : d;
};
const flag = (name: string) => argv.includes(`--${name}`);
const SERVER = (opt("server", "http://localhost:8083") as string).replace(/\/+$/, "");
const STATE = opt("state", ".sim-device.json") as string;
const LABEL = opt("label", "Claude") as string;
denyMetrics((opt("deny", "") as string).split(",").filter(Boolean));
const APPROVE_DELAY = Number(opt("approve-delay", "0"));

type State = { server: string; device_token: string; connections: { id: string; label: string; mcp_url: string; bearer_token: string }[] };

async function http<T>(method: string, path: string, body?: unknown, tokenOverride?: string): Promise<T> {
  const res = await fetch(SERVER + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(tokenOverride ? { authorization: `Bearer ${tokenOverride}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

async function loadState(): Promise<State> {
  let st: State | undefined;
  if (existsSync(STATE)) {
    st = JSON.parse(readFileSync(STATE, "utf8")) as State;
    if (st.server !== SERVER) st = undefined;
  }
  if (!st) {
    const r = await http<{ device_token: string }>("POST", "/v1/devices", {});
    st = { server: SERVER, device_token: r.device_token, connections: [] };
    console.log("✓ registered a new simulated device");
  }
  if (!st.connections.length || flag("new-connection")) {
    const c = await http<State["connections"][number]>("POST", "/v1/connections", { label: LABEL }, st.device_token);
    st.connections.push({ id: c.id, label: c.label, mcp_url: c.mcp_url, bearer_token: c.bearer_token });
    console.log(`✓ created connection "${c.label}"`);
  }
  writeFileSync(STATE, JSON.stringify(st, null, 2));
  return st;
}

// ── main ──────────────────────────────────────────────────────────────────
const st = await loadState();
console.log(`\nSimulated iPhone → ${SERVER}`);
for (const c of st.connections) {
  console.log(`  ${c.label.padEnd(10)} MCP URL:   ${c.mcp_url}`);
  console.log(`  ${"".padEnd(10)} Claude Code: claude mcp add --transport http ${c.label.toLowerCase().replace(/\W+/g, "-")}-health ${SERVER}/mcp --header "Authorization: Bearer ${c.bearer_token}"`);
}
console.log("");

let backoff = 1000;
function connect() {
  const ws = new WebSocket(SERVER.replace(/^http/, "ws") + "/v1/ws", { headers: { authorization: `Bearer ${st.device_token}` } });
  ws.on("open", () => {
    backoff = 1000;
    ws.send(JSON.stringify({ type: "hello", protocol: 1, app_version: "sim-0.1", platform: "simulator" }));
  });
  ws.on("message", async (raw) => {
    const msg = JSON.parse(raw.toString()) as ToPhone;
    if (msg.type === "hello") console.log(`● live — relay ${msg.server_version}, protocol ${msg.protocol}`);
    if (msg.type === "request") {
      const t0 = Date.now();
      if (APPROVE_DELAY) await new Promise((r) => setTimeout(r, APPROVE_DELAY));
      const t1 = Date.now();
      const a = answer(msg);
      // the same split the app reports: waiting for the (simulated) user vs reading the data
      a.meta = { ...a.meta, phone_ms: Date.now() - t1, approval_ms: t1 - t0 };
      ws.send(JSON.stringify(a));
      const bytes = Buffer.byteLength(JSON.stringify(a));
      const who = msg.connection.client_name ? `${msg.connection.label} (${msg.connection.client_name})` : msg.connection.label;
      const time = new Date().toTimeString().slice(0, 8);
      console.log(
        a.ok
          ? `${time}  ${who.padEnd(26)} ${msg.tool}(${JSON.stringify(msg.args)})  → ${(bytes / 1024).toFixed(1)} kB · ${a.meta?.samples} samples · receipt #${a.meta?.receipt} · ${Date.now() - t0} ms`
          : `${time}  ${who.padEnd(26)} ${msg.tool}  ✕ ${a.error.code}: ${a.error.message}`,
      );
    }
    if (msg.type === "cancel") console.log(`  request ${msg.id} cancelled (${msg.reason})`);
  });
  ws.on("close", (code, reason) => {
    console.log(`○ offline (${code} ${reason}) — reconnecting in ${backoff / 1000}s`);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  });
  ws.on("error", (e) => console.log(`  socket error: ${e.message}`));
}
connect();
