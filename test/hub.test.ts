// The time-dependent half of the hub: socket liveness, the request TTL and the timing report.
// Fake sockets and a mocked clock — nothing here waits for real.
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import { Hub, LIVE_WITHIN_MS, PING_EVERY_MS, type Channel, type Outcome } from "../src/hub.ts";
import { REQUEST_TTL_MS, type PhoneAnswer, type ServerRequest, type ToPhone } from "../src/protocol.ts";
import type { Connection, Device } from "../src/db.ts";

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: ToPhone[] = [];
  pings = 0;
  terminated = false;
  autoPong: boolean;
  constructor(autoPong = false) {
    super();
    this.autoPong = autoPong;
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  ping() {
    this.pings++;
    if (this.autoPong) this.emit("pong");
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
  terminate() {
    this.terminated = true;
    this.close();
  }
  requests() {
    return this.sent.filter((m): m is ServerRequest => m.type === "request");
  }
}

const device: Device = { id: "d-0123456789", created_at: 0, last_seen_at: 0, apns_token: "ab", apns_env: "sandbox", push_mode: "alert", pro_until: null };
const connection: Connection = {
  id: "c_1",
  device_id: device.id,
  label: "Claude",
  client_name: null,
  client_version: null,
  user_agent: null,
  created_at: 0,
  last_used_at: null,
  revoked_at: null,
};

let hub: Hub;
let pushed: ServerRequest[];
let touched: string[];
let modes: string[];

function makeHub(canPush: boolean) {
  pushed = [];
  touched = [];
  modes = [];
  hub = new Hub({
    approvalWaitMs: 40_000,
    maxResultBytes: 512 * 1024,
    serverVersion: "test",
    canPush: () => canPush,
    notify: async (_d, r, mode) => {
      pushed.push(r);
      modes.push(mode);
      return [{ kind: mode === "silent" ? "silent" : "alert", ok: true, status: 200, ms: 0 }];
    },
    touch: (id) => touched.push(id),
    log: () => {},
  });
}

function connect(autoPong = false) {
  const ws = new FakeSocket(autoPong);
  hub.attach(device, ws as unknown as WebSocket);
  return ws;
}

const ask = (channel?: Channel) => hub.call({ device, connection, tool: "get_sleep", args: {}, summary: "Sleep · last 7 days", channel });
const ok = (id: string, meta?: Record<string, unknown>): PhoneAnswer => ({
  type: "response",
  id,
  ok: true,
  result: { content: [{ type: "text", text: "{}" }] },
  meta,
});
// setImmediate is not mocked: it runs after every pending promise callback (e.g. the awaited push)
const settle = () => new Promise<void>((r) => setImmediate(r));
const pendingId = (o: Outcome) => (o.status === "pending" ? o.requestId : assert.fail(`expected pending, got ${o.status}`));
// A long mocked tick runs every due timer with the clock already at the end, so the heartbeat would see a
// healthy socket as silent. Real time passes one ping interval at a time — so does this.
function advance(ms: number) {
  for (; ms > 0; ms -= PING_EVERY_MS) mock.timers.tick(Math.min(ms, PING_EVERY_MS));
}

beforeEach(() => mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 }));
afterEach(() => {
  hub.close();
  mock.timers.reset();
});

test("a socket that stops answering pings is not live after 15 s and is dropped after two silent intervals", () => {
  makeHub(false);
  const ws = connect();
  assert.equal(hub.isLive(device.id), true);

  mock.timers.tick(PING_EVERY_MS);
  assert.equal(ws.pings, 1);
  ws.emit("pong"); // last sign of life, t = 10 s
  mock.timers.tick(LIVE_WITHIN_MS);
  assert.equal(hub.isLive(device.id), true);
  mock.timers.tick(1);
  assert.equal(hub.isLive(device.id), false, "silent for more than 15 s — not live, although the socket is still open");
  assert.equal(hub.online, 0);
  assert.equal(ws.terminated, false);

  mock.timers.tick(15_000); // t = 40 s: the pings at 20 s and 30 s went unanswered
  assert.equal(ws.terminated, true);
});

test("any frame from the phone keeps the socket live", () => {
  makeHub(false);
  const ws = connect();
  for (let i = 0; i < 6; i++) {
    mock.timers.tick(PING_EVERY_MS);
    ws.emit(i % 2 ? "ping" : "message", Buffer.from("{}"), false);
  }
  assert.equal(hub.isLive(device.id), true);
  assert.equal(ws.terminated, false);
  assert.equal(hub.lastSeen(device.id), Date.now());
});

test("a stale socket is skipped: the request goes out as a notification, and the relay measures the wait", async () => {
  makeHub(true);
  const ws = connect();
  mock.timers.tick(LIVE_WITHIN_MS + 1);

  const call = ask();
  await settle();
  assert.equal(ws.requests().length, 0);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].via, "push");
  assert.equal(pushed[0].created_at, Date.now());

  mock.timers.tick(30_000); // the notification sits until the user taps Send
  assert.equal(hub.answer(device.id, ok(pushed[0].id, { phone_ms: 200 }), 100, "https"), true);
  const out = await call;
  assert.equal(out.status, "ok");
  assert.deepEqual(out.timing, { channel: "push", push: "alert", relay_ms: 0, phone_ms: 200, wait_approval_ms: 29_800, total_ms: 30_000 });
  assert.deepEqual(touched, [device.id], "an answer over HTTPS updates last_seen_at");
});

test("a live answer reports the phone's own work and approval time; nonsense from the phone becomes null", async () => {
  makeHub(false);
  const ws = connect(true);

  let call = ask();
  let [req] = ws.requests();
  mock.timers.tick(1_500);
  hub.answer(device.id, ok(req.id, { phone_ms: 120, approval_ms: 1_300 }), 100, "https");
  let out = await call;
  assert.deepEqual(out.timing, { channel: "live", relay_ms: 0, phone_ms: 120, wait_approval_ms: 1_300, total_ms: 1_500 });

  call = ask();
  req = ws.requests()[1];
  hub.answer(device.id, ok(req.id, { phone_ms: -1, approval_ms: "9" }), 100, "https");
  out = await call;
  assert.equal(out.timing.phone_ms, null);
  assert.equal(out.timing.wait_approval_ms, null);
});

test("a request and its answer live REQUEST_TTL_MS from the AI's call, then are gone everywhere", async () => {
  makeHub(false);
  const ws = connect(true);
  const id = pendingId(await (async () => {
    const call = ask();
    advance(40_000); // the AI stops waiting
    return call;
  })());
  assert.deepEqual(hub.pendingRequests(device.id).map((r) => r.id), [id]);

  advance(REQUEST_TTL_MS - 40_000 - 1);
  assert.equal(hub.pendingRequests(device.id).length, 1);
  advance(1);
  assert.equal(hub.pendingRequests(device.id).length, 0);
  assert.ok(ws.sent.some((m) => m.type === "cancel" && m.id === id), "the phone is told to drop it");
  assert.equal(hub.answer(device.id, ok(id), 10, "https"), false, "an answer after the TTL is refused");
  assert.equal(await hub.collect(connection.id, id, 1_000), "unknown");
});

test("an expired request is not re-delivered when the phone reconnects", async () => {
  makeHub(true);
  void ask();
  await settle();
  const [req] = pushed;
  assert.equal(connect().requests()[0]?.id, req.id, "within the TTL: delivered on connect");

  hub.close();
  makeHub(true);
  void ask();
  await settle();
  mock.timers.tick(REQUEST_TTL_MS);
  assert.equal(connect().requests().length, 0);
});

test("an answer collected later says how long it waited on the relay", async () => {
  makeHub(false);
  const ws = connect(true);
  const call = ask();
  const [req] = ws.requests();
  advance(40_000);
  pendingId(await call);

  advance(5_000);
  hub.answer(device.id, ok(req.id, { phone_ms: 50, approval_ms: 44_900 }), 10, "https");
  advance(20_000);
  const out = await hub.collect(connection.id, req.id, 1_000);
  assert.ok(out !== "unknown");
  assert.deepEqual(out.timing, { channel: "live", relay_ms: 0, phone_ms: 50, wait_approval_ms: 44_900, total_ms: 65_000, held_ms: 20_000 });
});

test("debug channel override: silent or both even with a live socket; live-only with no socket is refused", async () => {
  makeHub(true);
  const ws = connect(true);

  void ask("silent");
  await settle();
  assert.equal(ws.requests().length, 0, "not sent on the socket");
  assert.deepEqual(modes, ["silent"]);
  assert.equal(pushed[0].via, "push");

  void ask("both");
  await settle();
  assert.deepEqual(modes, ["silent", "both"]);

  ws.close();
  const out = await ask("live");
  assert.equal(out.status, "offline");
  assert.equal(out.status === "offline" && out.reason, "no_socket");
  assert.equal(out.timing.channel, "none");
});

test("auto uses the device's push mode when there is no live socket", async () => {
  makeHub(true);
  const call = hub.call({ device: { ...device, push_mode: "both" }, connection, tool: "get_sleep", args: {}, summary: "Sleep" });
  await settle();
  assert.deepEqual(modes, ["both"]);
  hub.answer(device.id, ok(pushed[0].id), 10, "https");
  assert.equal((await call).timing.push, "both");
});
