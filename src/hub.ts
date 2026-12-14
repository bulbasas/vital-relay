// In-memory routing between AI tool calls and phones. Nothing here is persisted:
// a restart drops every socket and every pending answer.
import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";
import type { PushResult } from "./apns.ts";
import type { Connection, Device, PushMode } from "./db.ts";
import {
  PROTOCOL_VERSION,
  REQUEST_TTL_MS,
  isPhoneAnswer,
  type ErrorCode,
  type PhoneAnswer,
  type ServerRequest,
  type ToPhone,
  type ToolResult,
} from "./protocol.ts";

/** Where the time of one tool call went — every MCP answer carries it. */
export type Timing = {
  /** how the request reached the phone; "none" = it never did (answered by the relay, or the phone was unreachable) */
  channel: "live" | "push" | "none";
  /** which push went out, when channel is "push" */
  push?: PushMode;
  /** the relay's own part: socket send or the APNs call, and handing the answer back */
  relay_ms: number;
  /** the phone reading Health and computing, approval excluded (reported by the phone; null if unknown) */
  phone_ms: number | null;
  /** waiting for the user: the approval sheet (live, reported by the phone) or the notification until it was answered (push) */
  wait_approval_ms: number | null;
  /** from the AI's call to this response */
  total_ms: number;
  /** how long a finished answer waited on the relay for get_pending_result */
  held_ms?: number;
};

/** How a request should reach the phone: "auto" = the live socket if there is one, else the device's push mode.
 *  Anything else is a debug override. */
export type Channel = "auto" | "live" | PushMode;
export const CHANNELS: Channel[] = ["auto", "live", "alert", "silent", "both"];

export type Outcome =
  | { status: "ok"; result: ToolResult; timing: Timing }
  | { status: "error"; code: ErrorCode; message: string; timing: Timing }
  | { status: "pending"; requestId: string; via: "live" | "push"; timing: Timing }
  | { status: "offline"; reason: "no_push" | "push_failed" | "no_socket"; timing: Timing };

type Pending = {
  id: string;
  device: Device;
  connection: Connection;
  request: ServerRequest;
  push?: PushMode;
  createdAt: number;
  /** when the request left the relay (socket send, or APNs accepted the push) */
  sentAt: number;
  expiresAt: number;
  delivered: boolean;
  answer?: PhoneAnswer;
  answeredAt?: number;
  /** bytes of an answer held for later pickup (0 when handed straight to a waiting caller) */
  heldBytes: number;
  waiters: Set<(a: PhoneAnswer) => void>;
};

/** What a phone socket has sent, for liveness and the debug page. */
type SocketStats = {
  openedAt: number;
  heard: number; // last frame of any kind
  pong?: number; // last reply to our ping
  ping?: number; // last ping the phone sent on its own
  message?: number;
  pongs: number;
  pings: number;
};

/** One line of the debug log: metadata only, never health data. */
export type DebugEvent = { t: number; kind: string; request?: string } & Record<string, unknown>;

// Memory guards — one device or one leaked connection must not be able to exhaust the relay.
const MAX_PENDING_PER_DEVICE = 32;
const MAX_HELD_BYTES_PER_DEVICE = 2 * 1024 * 1024;
const MAX_HELD_BYTES_TOTAL = 64 * 1024 * 1024;
const SOCKET_WINDOW_MS = 10_000;
const SOCKET_MAX_MESSAGES = 60;
const SOCKET_MAX_BYTES = 8 * 1024 * 1024;
const DEBUG_EVENTS_PER_DEVICE = 200;

// Liveness. iOS can suspend the app without closing its socket, so an open socket proves nothing by itself:
// the relay pings every 10 s, calls a socket live only if it heard from it within 15 s (a pong is then
// overdue), and drops it after two silent ping intervals.
export const PING_EVERY_MS = 10_000;
export const LIVE_WITHIN_MS = 15_000;
const DEAD_AFTER_MS = 2 * PING_EVERY_MS;

export type Notifier = (device: Device, req: ServerRequest, mode: PushMode) => Promise<PushResult[]>;

export type HubOptions = {
  approvalWaitMs: number;
  maxResultBytes: number;
  serverVersion: string;
  canPush: (device: Device) => boolean;
  notify: Notifier;
  /** Persists "the phone answered" (last_seen_at). Pongs only update memory — too frequent for the database. */
  touch: (deviceId: string) => void;
  log: (msg: string, data?: Record<string, unknown>) => void;
  /** Keep a per-device event log in RAM for the debug page. */
  debug?: boolean;
};

const rid = () => "r_" + randomBytes(6).toString("base64url");

/** A duration reported by the phone: phone input, so only a sane non-negative number counts. */
const phoneMs = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(Math.min(v, REQUEST_TTL_MS)) : null;

/** Timing of an answer the relay gave without the phone. */
export function relayOnly(started: number): Timing {
  const ms = Date.now() - started;
  return { channel: "none", relay_ms: ms, phone_ms: null, wait_approval_ms: null, total_ms: ms };
}

export class Hub {
  private sockets = new Map<string, WebSocket>();
  private stats = new WeakMap<WebSocket, SocketStats>();
  /** last time each phone was heard from, socket or HTTPS answer — relay_status reports it */
  private seen = new Map<string, number>();
  private pending = new Map<string, Pending>();
  private heldTotal = 0;
  private heldByDevice = new Map<string, number>();
  private log = new Map<string, DebugEvent[]>();
  private timer: NodeJS.Timeout;
  private opts: HubOptions;

  constructor(opts: HubOptions) {
    this.opts = opts;
    this.timer = setInterval(() => {
      this.heartbeat();
      this.sweep();
    }, PING_EVERY_MS);
    this.timer.unref();
  }

  /** Whether a request to an offline phone can still reach it as a notification. */
  canPush(device: Device) {
    return this.opts.canPush(device);
  }

  get online() {
    let n = 0;
    for (const id of this.sockets.keys()) if (this.isLive(id)) n++;
    return n;
  }

  /** An open socket heard from within LIVE_WITHIN_MS. Routing, /v1/me and relay_status all go by this. */
  isLive(deviceId: string) {
    const ws = this.sockets.get(deviceId);
    return !!ws && ws.readyState === ws.OPEN && Date.now() - (this.stats.get(ws)?.heard ?? 0) <= LIVE_WITHIN_MS;
  }

  /** Last time this process heard from the phone; the database keeps the time across restarts. */
  lastSeen(deviceId: string): number | undefined {
    return this.seen.get(deviceId);
  }

  private heardFrom(deviceId: string, ws?: WebSocket, frame?: "pong" | "ping" | "message") {
    const now = Date.now();
    const s = ws && this.stats.get(ws);
    if (s) {
      s.heard = now;
      if (frame === "pong") {
        s.pong = now;
        s.pongs++;
      } else if (frame === "ping") {
        s.ping = now;
        s.pings++;
      } else if (frame === "message") {
        s.message = now;
      }
    }
    this.seen.set(deviceId, now);
  }

  // ── debug log ─────────────────────────────────────────────────────────────
  private event(deviceId: string, kind: string, data: Record<string, unknown> = {}) {
    if (!this.opts.debug) return;
    const list = this.log.get(deviceId) ?? [];
    list.push({ t: Date.now(), kind, ...data });
    if (list.length > DEBUG_EVENTS_PER_DEVICE) list.splice(0, list.length - DEBUG_EVENTS_PER_DEVICE);
    this.log.set(deviceId, list);
  }

  events(deviceId: string): DebugEvent[] {
    return this.log.get(deviceId) ?? [];
  }

  /** The phone's socket as the relay sees it — ages in ms, null when never. */
  socketInfo(deviceId: string) {
    const ws = this.sockets.get(deviceId);
    const s = ws && this.stats.get(ws);
    if (!ws || !s) return { open: false, live: false };
    const now = Date.now();
    const ago = (t?: number) => (t === undefined ? null : now - t);
    return {
      open: ws.readyState === ws.OPEN,
      live: this.isLive(deviceId),
      open_for_ms: now - s.openedAt,
      heard_ms_ago: now - s.heard,
      last_pong_ms_ago: ago(s.pong),
      last_phone_ping_ms_ago: ago(s.ping),
      last_message_ms_ago: ago(s.message),
      pongs: s.pongs,
      phone_pings: s.pings,
    };
  }

  /** Every request the relay holds for this phone, answered or not, with its clock. */
  debugPending(deviceId: string) {
    const now = Date.now();
    return [...this.pending.values()]
      .filter((p) => p.device.id === deviceId)
      .map((p) => ({
        id: p.id,
        tool: p.request.tool,
        summary: p.request.summary,
        via: p.request.via,
        push: p.push,
        age_ms: now - p.createdAt,
        expires_in_ms: p.expiresAt - now,
        answered: !!p.answer,
        answer_ok: p.answer?.ok,
      }));
  }

  // ── phone sockets ─────────────────────────────────────────────────────────
  attach(device: Device, ws: WebSocket) {
    const prev = this.sockets.get(device.id);
    if (prev && prev !== ws) prev.close(4000, "replaced by a newer connection");
    this.sockets.set(device.id, ws);
    this.stats.set(ws, { openedAt: Date.now(), heard: Date.now(), pongs: 0, pings: 0 });
    this.heardFrom(device.id, ws);
    this.opts.log("phone connected", { device: device.id.slice(0, 8) });
    this.event(device.id, "socket.open");

    // any frame proves the phone is there: pongs to our pings, its own pings, messages
    ws.on("pong", () => this.heardFrom(device.id, ws, "pong"));
    ws.on("ping", () => this.heardFrom(device.id, ws, "ping"));
    let windowStart = Date.now();
    let windowMessages = 0;
    let windowBytes = 0;
    ws.on("message", (data, isBinary) => {
      // a listener that throws would take the whole process down — never let it
      try {
        this.heardFrom(device.id, ws, "message");
        if (isBinary) return;
        const raw = data.toString();
        const bytes = Buffer.byteLength(raw);
        const now = Date.now();
        if (now - windowStart > SOCKET_WINDOW_MS) {
          windowStart = now;
          windowMessages = 0;
          windowBytes = 0;
        }
        windowMessages++;
        windowBytes += bytes;
        if (windowMessages > SOCKET_MAX_MESSAGES || windowBytes > SOCKET_MAX_BYTES) {
          ws.close(1008, "rate limit");
          return;
        }
        if (bytes > this.opts.maxResultBytes * 1.2) {
          ws.close(1009, "message too large");
          return;
        }
        const msg: unknown = JSON.parse(raw);
        if (isPhoneAnswer(msg)) this.answer(device.id, msg, bytes, "socket");
      } catch {
        ws.close(1008, "bad message");
      }
    });
    ws.on("close", (code: number) => {
      if (this.sockets.get(device.id) === ws) this.sockets.delete(device.id);
      this.opts.log("phone disconnected", { device: device.id.slice(0, 8) });
      this.event(device.id, "socket.close", { code });
    });

    this.send(ws, {
      type: "hello",
      protocol: PROTOCOL_VERSION,
      device_id: device.id,
      server_time: new Date().toISOString(),
      server_version: this.opts.serverVersion,
    });
    // requests that arrived while the phone was away (e.g. it was opened from a notification)
    for (const p of this.pending.values()) {
      if (p.device.id === device.id && !p.answer && Date.now() < p.expiresAt) {
        p.delivered = this.send(ws, p.request);
        this.event(device.id, "request.redelivered", { request: p.id });
      }
    }
  }

  /** Pings every socket; drops the ones silent for two intervals (app suspended, network gone). */
  private heartbeat() {
    const now = Date.now();
    for (const [id, ws] of this.sockets) {
      const silent = now - (this.stats.get(ws)?.heard ?? 0);
      if (silent > DEAD_AFTER_MS) {
        this.opts.log("phone silent, socket dropped", { device: id.slice(0, 8) });
        this.event(id, "socket.dropped", { silent_ms: silent });
        ws.terminate();
        this.sockets.delete(id);
        continue;
      }
      try {
        ws.ping();
      } catch {
        /* closed */
      }
    }
  }

  private send(ws: WebSocket, msg: ToPhone): boolean {
    if (ws.readyState !== ws.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  // ── answers ──────────────────────────────────────────────────────────────
  /**
   * Accepts an answer from the phone (WebSocket or HTTPS). `bytes` is the size of the raw message.
   * Returns false if unknown/foreign/expired. Never stringifies phone input (hostile nesting).
   */
  answer(deviceId: string, a: PhoneAnswer, bytes: number, via: "socket" | "https"): boolean {
    this.heardFrom(deviceId);
    const p = this.pending.get(a.id);
    const info = {
      request: a.id,
      via,
      ok: a.ok,
      code: a.ok ? undefined : a.error.code,
      bytes,
      phone_ms: phoneMs(a.meta?.phone_ms),
      approval_ms: phoneMs(a.meta?.approval_ms),
    };
    if (!p || p.device.id !== deviceId || p.answer || Date.now() >= p.expiresAt) {
      const why = !p || p.device.id !== deviceId ? "unknown or expired" : p.answer ? "already answered" : "expired";
      this.event(deviceId, "answer.refused", { ...info, why });
      const ws = this.sockets.get(deviceId);
      if (ws) this.send(ws, { type: "ack", id: a.id, accepted: false });
      return false;
    }
    this.opts.touch(deviceId);
    this.event(deviceId, "answer", { ...info, after_ms: Date.now() - p.createdAt });
    const failed = (message: string): PhoneAnswer => ({ type: "response", id: a.id, ok: false, error: { code: "INTERNAL", message }, meta: a.meta });
    if (a.ok && bytes > this.opts.maxResultBytes) {
      a = failed(`Answer too large (${Math.round(bytes / 1024)} KB). Ask for a shorter range or daily aggregation.`);
    }
    if (p.waiters.size === 0 && a.ok) {
      // nobody is waiting right now — hold it for get_pending_result, within budget
      const held = this.heldByDevice.get(deviceId) ?? 0;
      if (held + bytes > MAX_HELD_BYTES_PER_DEVICE || this.heldTotal + bytes > MAX_HELD_BYTES_TOTAL) {
        a = failed("The relay could not hold this answer until it was collected. Ask again.");
      } else {
        p.heldBytes = bytes;
        this.heldByDevice.set(deviceId, held + bytes);
        this.heldTotal += bytes;
      }
    }
    p.answer = a;
    p.answeredAt = Date.now();
    const ws = this.sockets.get(deviceId);
    if (ws) this.send(ws, { type: "ack", id: a.id, accepted: true });
    for (const w of p.waiters) w(a);
    return true;
  }

  /** Removes a pending entry and releases the memory budget it held. */
  private drop(id: string) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (p.heldBytes) {
      this.heldTotal -= p.heldBytes;
      const left = (this.heldByDevice.get(p.device.id) ?? 0) - p.heldBytes;
      if (left > 0) this.heldByDevice.set(p.device.id, left);
      else this.heldByDevice.delete(p.device.id);
    }
  }

  private pendingFor(deviceId: string): number {
    let n = 0;
    for (const p of this.pending.values()) if (p.device.id === deviceId) n++;
    return n;
  }

  /** Unanswered requests younger than REQUEST_TTL_MS — the phone fetches them when it is opened or tapped. */
  pendingRequests(deviceId: string): ServerRequest[] {
    const now = Date.now();
    const out: ServerRequest[] = [];
    for (const p of this.pending.values()) {
      if (p.device.id === deviceId && !p.answer && now < p.expiresAt) out.push(p.request);
    }
    this.event(deviceId, "pending.fetched", { count: out.length });
    return out;
  }

  // ── tool calls ───────────────────────────────────────────────────────────
  async call(input: {
    device: Device;
    connection: Connection;
    tool: string;
    args: Record<string, unknown>;
    summary: string;
    signal?: AbortSignal;
    channel?: Channel;
  }): Promise<Outcome> {
    const started = Date.now();
    if (this.pendingFor(input.device.id) >= MAX_PENDING_PER_DEVICE) {
      return {
        status: "error",
        code: "INTERNAL",
        message: "Too many requests are waiting for this phone. Wait a minute, then call relay_status.",
        timing: relayOnly(started),
      };
    }
    const id = rid();
    const channel = input.channel ?? "auto";
    const live = this.isLive(input.device.id);
    const viaSocket = channel === "live" || (channel === "auto" && live);
    const via: "live" | "push" = viaSocket ? "live" : "push";
    const push: PushMode | undefined = viaSocket ? undefined : channel === "auto" ? input.device.push_mode : (channel as PushMode);
    const request: ServerRequest = {
      type: "request",
      id,
      connection: { id: input.connection.id, label: input.connection.label, client_name: input.connection.client_name },
      tool: input.tool,
      args: input.args,
      summary: input.summary,
      created_at: started,
      deadline: started + this.opts.approvalWaitMs,
      via,
    };
    const p: Pending = {
      id,
      device: input.device,
      connection: input.connection,
      request,
      push,
      createdAt: started,
      sentAt: started,
      expiresAt: started + REQUEST_TTL_MS,
      delivered: false,
      heldBytes: 0,
      waiters: new Set(),
    };
    this.event(input.device.id, "request", { request: id, tool: input.tool, channel, route: push ?? "live", socket_live: live });

    if (viaSocket) {
      if (!live) return { status: "offline", reason: "no_socket", timing: relayOnly(started) };
      this.pending.set(id, p);
      p.delivered = this.send(this.sockets.get(input.device.id)!, request);
      this.event(input.device.id, "socket.sent", { request: id, ok: p.delivered });
    } else {
      if (!this.opts.canPush(input.device)) return { status: "offline", reason: "no_push", timing: relayOnly(started) };
      this.pending.set(id, p);
      const results = await this.opts.notify(input.device, request, push!).catch((): PushResult[] => []);
      for (const r of results) {
        this.event(input.device.id, "push", { request: id, kind: r.kind, status: r.status, reason: r.reason, apns_id: r.apnsId, ms: r.ms });
      }
      if (!results.some((r) => r.ok)) {
        this.drop(id);
        return { status: "offline", reason: "push_failed", timing: relayOnly(started) };
      }
    }
    p.sentAt = Date.now();

    const answer = await this.waitFor(p, this.opts.approvalWaitMs, input.signal);
    if (!answer) return { status: "pending", requestId: id, via, timing: this.timing(p) };
    this.drop(id); // delivered straight to the caller — keep nothing
    return this.toOutcome(answer, this.timing(p));
  }

  /** For get_pending_result: same connection only, not expired; long-polls up to waitMs. */
  async collect(connectionId: string, requestId: string, waitMs: number, signal?: AbortSignal): Promise<Outcome | "unknown"> {
    const p = this.pending.get(requestId);
    if (!p || p.connection.id !== connectionId || Date.now() >= p.expiresAt) return "unknown";
    const answer = await this.waitFor(p, waitMs, signal);
    if (!answer) return { status: "pending", requestId, via: p.request.via, timing: this.timing(p) };
    this.drop(requestId);
    this.event(p.device.id, "collected", { request: requestId });
    return this.toOutcome(answer, this.timing(p, true));
  }

  private waitFor(p: Pending, ms: number, signal?: AbortSignal): Promise<PhoneAnswer | undefined> {
    if (p.answer) return Promise.resolve(p.answer);
    return new Promise((resolve) => {
      const done = (a?: PhoneAnswer) => {
        clearTimeout(t);
        p.waiters.delete(done);
        signal?.removeEventListener("abort", onAbort);
        resolve(a);
      };
      const onAbort = () => done(undefined);
      const t = setTimeout(() => done(undefined), ms);
      p.waiters.add(done);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** The relay's clock for its own part and the wait; the phone's report for its work and (live) the approval sheet. */
  private timing(p: Pending, collected = false): Timing {
    const now = Date.now();
    const answered = p.answer ? (p.answeredAt ?? now) : undefined;
    const phone = phoneMs(p.answer?.meta?.phone_ms);
    let wait: number | null;
    if (answered === undefined) wait = now - p.sentAt; // still waiting
    else if (p.request.via === "push") wait = Math.max(0, answered - p.sentAt - (phone ?? 0)); // the notification sat until the user acted
    else wait = phoneMs(p.answer?.meta?.approval_ms);
    const t: Timing = {
      channel: p.request.via,
      ...(p.push ? { push: p.push } : {}),
      relay_ms: p.sentAt - p.createdAt + (answered !== undefined && !collected ? now - answered : 0),
      phone_ms: phone,
      wait_approval_ms: wait,
      total_ms: now - p.createdAt,
    };
    if (collected && answered !== undefined) t.held_ms = now - answered;
    return t;
  }

  private toOutcome(a: PhoneAnswer, timing: Timing): Outcome {
    return a.ok
      ? { status: "ok", result: a.result, timing }
      : { status: "error", code: a.error.code, message: a.error.message, timing };
  }

  private sweep() {
    const now = Date.now();
    for (const [id, p] of this.pending) {
      if (now >= p.expiresAt) {
        this.drop(id);
        this.event(p.device.id, "expired", { request: id, answered: !!p.answer });
        const ws = this.sockets.get(p.device.id);
        if (ws && !p.answer) this.send(ws, { type: "cancel", id, reason: "expired" });
      }
    }
    // the debug log keeps an hour of history
    for (const [id, list] of this.log) {
      const keep = list.filter((e) => now - e.t < 3_600_000);
      if (keep.length) this.log.set(id, keep);
      else this.log.delete(id);
    }
  }

  /** Drops in-memory state for a device (used on device deletion). */
  forget(deviceId: string) {
    this.sockets.get(deviceId)?.close(4001, "device deleted");
    this.sockets.delete(deviceId);
    this.seen.delete(deviceId);
    this.log.delete(deviceId);
    for (const [id, p] of this.pending) if (p.device.id === deviceId) this.drop(id);
  }

  close() {
    clearInterval(this.timer);
    for (const ws of this.sockets.values()) ws.close(1001, "server shutting down");
  }
}
