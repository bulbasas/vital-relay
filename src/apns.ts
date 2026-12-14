// Minimal APNs client (HTTP/2 + ES256 provider token), no dependencies.
// Disabled unless APNS_KEY_ID / APNS_TEAM_ID / APNS_KEY_PATH / APNS_TOPIC are set.
import http2 from "node:http2";
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Config } from "./config.ts";
import type { Device, PushMode } from "./db.ts";
import { REQUEST_TTL_MS, type ServerRequest } from "./protocol.ts";

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** One APNs request: what Apple said about it (200 = accepted for delivery, not delivered). */
export type PushResult = { kind: "alert" | "silent"; ok: boolean; status: number; reason?: string; apnsId?: string; ms: number };

export class Apns {
  private key?: KeyObject;
  private token?: { value: string; at: number };
  private sessions = new Map<string, http2.ClientHttp2Session>();
  private cfg: Config["apns"];
  private log: (msg: string, data: Record<string, unknown>) => void;

  constructor(cfg: Config["apns"], log: (msg: string, data: Record<string, unknown>) => void = () => {}) {
    this.cfg = cfg;
    this.log = log;
    if (cfg.keyId && cfg.teamId && cfg.keyPath && cfg.topic) {
      this.key = createPrivateKey(readFileSync(cfg.keyPath));
    }
  }

  get enabled() {
    return !!this.key;
  }

  private jwt(): string {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && now - this.token.at < 50 * 60) return this.token.value;
    const head = b64url(JSON.stringify({ alg: "ES256", kid: this.cfg.keyId }));
    const body = b64url(JSON.stringify({ iss: this.cfg.teamId, iat: now }));
    const sig = sign("sha256", Buffer.from(`${head}.${body}`), { key: this.key!, dsaEncoding: "ieee-p1363" });
    this.token = { value: `${head}.${body}.${b64url(sig)}`, at: now };
    return this.token.value;
  }

  private session(production: boolean) {
    const host = production ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com";
    let s = this.sessions.get(host);
    if (!s || s.closed || s.destroyed) {
      s = http2.connect(host);
      s.on("error", () => this.sessions.delete(host));
      s.on("goaway", () => this.sessions.delete(host));
      s.unref();
      this.sessions.set(host, s);
    }
    return s;
  }

  send(
    deviceToken: string,
    production: boolean,
    payload: object,
    headers: Record<string, string>,
  ): Promise<{ ok: boolean; status: number; reason?: string; apnsId?: string }> {
    if (!this.key) return Promise.resolve({ ok: false, status: 0, reason: "apns disabled" });
    return new Promise((resolve) => {
      const req = this.session(production).request({
        ":method": "POST",
        ":path": `/3/device/${deviceToken}`,
        authorization: `bearer ${this.jwt()}`,
        "apns-topic": this.cfg.topic,
        ...headers,
      });
      let status = 0;
      let apnsId: string | undefined;
      let data = "";
      req.setTimeout(10_000, () => req.close(http2.constants.NGHTTP2_CANCEL));
      req.on("response", (h) => {
        status = Number(h[":status"]);
        apnsId = h["apns-id"] as string | undefined;
      });
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        let reason: string | undefined;
        try {
          reason = data ? JSON.parse(data).reason : undefined;
        } catch {
          /* empty */
        }
        resolve({ ok: status === 200, status, reason, apnsId });
      });
      req.on("error", (e) => resolve({ ok: false, status, reason: e.message }));
      req.end(JSON.stringify(payload));
    });
  }

  /** Delivers a request to a closed app — as a notification, a silent background wake, or both at once.
   *  Both kinds expire with the request: APNs stops trying REQUEST_TTL_MS after `created_at`. */
  async notifyRequest(device: Device, r: ServerRequest, mode: PushMode = device.push_mode): Promise<PushResult[]> {
    if (!device.apns_token) return [];
    if (mode === "alert") return [await this.alert(device, r)];
    if (mode === "silent") return [await this.silent(device, r)];
    // both: when the app may answer on its own it does, and removes the banner
    return Promise.all([this.silent(device, r), this.alert(device, r)]);
  }

  /** The request itself with no banner: iOS wakes the app in the background for ~30 s — when it chooses to
   *  (throttled, not after a force-quit, not in Low Power Mode). The app answers if it may without asking. */
  private silent(device: Device, r: ServerRequest) {
    return this.deliver(device, r, "silent", { aps: { "content-available": 1 }, ...this.request(r) }, {
      "apns-push-type": "background",
      "apns-priority": "5", // Apple rejects 10 for background pushes
    });
  }

  /** Visible "approve this request" notification. Contains the question, never health data. */
  private alert(device: Device, r: ServerRequest) {
    const who = r.connection.label || r.connection.client_name || "Your AI";
    const payload = {
      aps: {
        alert: { title: `${who} asks for your data`, body: `${r.summary} — review and send?` },
        sound: "default",
        category: "RELAY_REQUEST",
        "thread-id": r.connection.id,
        "interruption-level": "time-sensitive",
        "mutable-content": 1,
      },
      ...this.request(r),
    };
    return this.deliver(device, r, "alert", payload, { "apns-push-type": "alert", "apns-priority": "10", "apns-collapse-id": r.id });
  }

  private request(r: ServerRequest) {
    return {
      request_id: r.id,
      created_at: r.created_at, // the app refuses a request older than REQUEST_TTL_MS, whenever it arrives
      rid: r.id, // read by app builds before request_id — drop after the next App Store release
      tool: r.tool,
      args: r.args,
      summary: r.summary,
      conn: { id: r.connection.id, label: r.connection.label },
    };
  }

  private async deliver(device: Device, r: ServerRequest, kind: PushResult["kind"], payload: object, headers: Record<string, string>) {
    const started = Date.now();
    const res = await this.send(device.apns_token!, device.apns_env === "production", payload, {
      ...headers,
      "apns-expiration": String(Math.floor((r.created_at + REQUEST_TTL_MS) / 1000)),
    });
    this.log("push", { kind, request: r.id, device: device.id.slice(0, 8), env: device.apns_env, status: res.status, reason: res.reason });
    return { kind, ...res, ms: Date.now() - started };
  }

  close() {
    for (const s of this.sessions.values()) s.close();
  }
}
