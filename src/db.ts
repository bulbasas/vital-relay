// Account-free storage. Holds ONLY: device identities, AI connections (token hashes),
// optional APNs tokens, OAuth clients and grants (token hashes) and the waitlist. Health data never reaches this file.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const token = (bytes = 32) => randomBytes(bytes).toString("base64url");

export const PUSH_MODES = ["alert", "silent", "both"] as const;
export type PushMode = (typeof PUSH_MODES)[number];

export type Device = {
  id: string;
  created_at: number;
  last_seen_at: number;
  apns_token: string | null;
  apns_env: string | null;
  /** How requests reach a closed app: "alert" (notification), "silent" (background wake) or "both". */
  push_mode: PushMode;
  pro_until: number | null;
};

export type Connection = {
  id: string;
  device_id: string;
  label: string;
  client_name: string | null;
  client_version: string | null;
  user_agent: string | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
};

export type OAuthAuthMethod = "none" | "client_secret_post" | "client_secret_basic";
export type OAuthClient = {
  id: string;
  secret_hash: string | null;
  name: string;
  redirect_uris: string[];
  auth_method: OAuthAuthMethod;
  created_at: number;
};
export type TokenPair = { access: string; refresh: string; expiresIn: number };
export type Grant = TokenPair & { grantId: string };

export const DEMO_DEVICE_ID = "demo-phone";
export const DEMO_CONNECTION_ID = "c_demo";
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 90 * 86_400_000;
export const CLIENT_IDLE_MS = 90 * 86_400_000;
export const REUSE_GRACE_MS = 2 * 60_000;

const CONN_COLS = "id, device_id, label, client_name, client_version, user_agent, created_at, last_used_at, revoked_at";
const newPair = (): TokenPair => ({ access: "vra_" + token(), refresh: "vrr_" + token(), expiresIn: ACCESS_TTL_MS / 1000 });

export class Store {
  db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        secret_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        apns_token TEXT,
        apns_env TEXT,
        pro_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        client_name TEXT,
        client_version TEXT,
        user_agent TEXT,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS connections_device ON connections(device_id);
      CREATE TABLE IF NOT EXISTS oauth_clients (
        id TEXT PRIMARY KEY,
        secret_hash TEXT,
        name TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        auth_method TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_grants (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
        resource TEXT,
        access_hash TEXT NOT NULL UNIQUE,
        access_expires INTEGER NOT NULL,
        refresh_hash TEXT NOT NULL UNIQUE,
        refresh_expires INTEGER NOT NULL,
        prev_refresh_hash TEXT,
        rotated_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS oauth_grants_connection ON oauth_grants(connection_id);
      CREATE INDEX IF NOT EXISTS oauth_grants_prev ON oauth_grants(prev_refresh_hash);
      CREATE TABLE IF NOT EXISTS waitlist (
        email TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
    `);
    const gcols = this.db.prepare("PRAGMA table_info(oauth_grants)").all() as { name: string }[];
    if (!gcols.some((c) => c.name === "prev_access_hash")) {
      this.db.exec("ALTER TABLE oauth_grants ADD COLUMN prev_access_hash TEXT");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS oauth_grants_prev_access ON oauth_grants(prev_access_hash)");
    const cols = this.db.prepare("PRAGMA table_info(devices)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "push_mode")) {
      this.db.exec("ALTER TABLE devices ADD COLUMN push_mode TEXT NOT NULL DEFAULT 'alert'");
    }
  }

  // ── devices ────────────────────────────────────────────────────────────
  createDevice(): { device: Device; deviceToken: string } {
    const id = randomUUID();
    const secret = token();
    const now = Date.now();
    this.db
      .prepare("INSERT INTO devices (id, secret_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?)")
      .run(id, sha256(secret), now, now);
    return { device: this.getDevice(id)!, deviceToken: `${id}.${secret}` };
  }

  getDevice(id: string): Device | undefined {
    return this.db
      .prepare("SELECT id, created_at, last_seen_at, apns_token, apns_env, push_mode, pro_until FROM devices WHERE id = ?")
      .get(id) as Device | undefined;
  }

  /** Resolves "<deviceId>.<secret>" to a device, or undefined. */
  authDevice(deviceToken: string | undefined): Device | undefined {
    if (!deviceToken) return;
    const dot = deviceToken.indexOf(".");
    if (dot < 1) return;
    const id = deviceToken.slice(0, dot);
    const row = this.db.prepare("SELECT secret_hash FROM devices WHERE id = ?").get(id) as
      | { secret_hash: string }
      | undefined;
    if (!row || row.secret_hash !== sha256(deviceToken.slice(dot + 1))) return;
    this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(Date.now(), id);
    return this.getDevice(id);
  }

  /** The phone answered — over the socket it never calls the REST API, so this keeps last_seen_at true. */
  touchDevice(deviceId: string) {
    this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(Date.now(), deviceId);
  }

  setPushToken(deviceId: string, apnsToken: string | null, env: string | null, mode: PushMode = "alert") {
    this.db
      .prepare("UPDATE devices SET apns_token = ?, apns_env = ?, push_mode = ? WHERE id = ?")
      .run(apnsToken, env, mode, deviceId);
  }

  setProUntil(deviceId: string, until: number | null) {
    this.db.prepare("UPDATE devices SET pro_until = ? WHERE id = ?").run(until, deviceId);
  }

  /** Right to erasure: removes the device and every connection it owns. */
  deleteDevice(deviceId: string) {
    this.db.prepare("DELETE FROM devices WHERE id = ?").run(deviceId);
  }

  // ── AI connections ─────────────────────────────────────────────────────
  createConnection(deviceId: string, label: string): { connection: Connection; secret: string } {
    const id = "c_" + token(9);
    const secret = "rly_" + token();
    this.db
      .prepare("INSERT INTO connections (id, device_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, deviceId, sha256(secret), label, Date.now());
    return { connection: this.getConnection(id)!, secret };
  }

  getConnection(id: string): Connection | undefined {
    return this.db
      .prepare(
        "SELECT id, device_id, label, client_name, client_version, user_agent, created_at, last_used_at, revoked_at FROM connections WHERE id = ?",
      )
      .get(id) as Connection | undefined;
  }

  listConnections(deviceId: string): Connection[] {
    return this.db
      .prepare(
        "SELECT id, device_id, label, client_name, client_version, user_agent, created_at, last_used_at, revoked_at FROM connections WHERE device_id = ? AND revoked_at IS NULL ORDER BY created_at",
      )
      .all(deviceId) as Connection[];
  }

  /** A connection secret (rly_…) or an OAuth access token (vra_…) → its live connection. */
  authConnection(secret: string | undefined): Connection | undefined {
    if (!secret) return;
    let row: Connection | undefined;
    if (secret.startsWith("rly_")) {
      row = this.db.prepare(`SELECT ${CONN_COLS} FROM connections WHERE token_hash = ?`).get(sha256(secret)) as Connection | undefined;
    } else if (secret.startsWith("vra_")) {
      row = this.db
        .prepare(
          `SELECT ${CONN_COLS.split(", ").map((c) => "c." + c).join(", ")} FROM oauth_grants g JOIN connections c ON c.id = g.connection_id
           WHERE (g.access_hash = ? AND g.access_expires > ?)
              OR (g.prev_access_hash = ? AND g.rotated_at > ?)`,
        )
        .get(sha256(secret), Date.now(), sha256(secret), Date.now() - REUSE_GRACE_MS) as Connection | undefined;
    }
    if (!row || row.revoked_at) return;
    return row;
  }

  /** The demo phone behind the reviewers' sign-in: a device and one connection with fixed ids, no usable secrets. */
  ensureDemo(): Connection {
    const now = Date.now();
    this.db
      .prepare("INSERT OR IGNORE INTO devices (id, secret_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?)")
      .run(DEMO_DEVICE_ID, sha256(token()), now, now);
    this.db
      .prepare("INSERT OR IGNORE INTO connections (id, device_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(DEMO_CONNECTION_ID, DEMO_DEVICE_ID, sha256(token()), "Demo", now);
    return this.getConnection(DEMO_CONNECTION_ID)!;
  }

  // ── OAuth (clients and grants; tokens only as hashes) ──────────────────
  createClient(c: { name: string; redirectUris: string[]; authMethod: OAuthAuthMethod }): { client: OAuthClient; secret?: string } {
    const id = "vrc_" + token(16);
    const secret = c.authMethod === "none" ? undefined : "vrs_" + token();
    const now = Date.now();
    this.db
      .prepare("INSERT INTO oauth_clients (id, secret_hash, name, redirect_uris, auth_method, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, secret ? sha256(secret) : null, c.name, JSON.stringify(c.redirectUris), c.authMethod, now, now);
    return { client: this.getClient(id)!, secret };
  }

  getClient(id: string | undefined): OAuthClient | undefined {
    if (!id) return;
    const row = this.db.prepare("SELECT id, secret_hash, name, redirect_uris, auth_method, created_at FROM oauth_clients WHERE id = ?").get(id) as
      | (Omit<OAuthClient, "redirect_uris"> & { redirect_uris: string })
      | undefined;
    return row && { ...row, redirect_uris: JSON.parse(row.redirect_uris) as string[] };
  }

  /** Issues an access + refresh token pair for a connection. */
  createGrant(connectionId: string, clientId: string, resource: string | null): Grant {
    const id = "g_" + token(9);
    const pair = newPair();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO oauth_grants (id, connection_id, client_id, resource, access_hash, access_expires, refresh_hash, refresh_expires, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, connectionId, clientId, resource, sha256(pair.access), now + ACCESS_TTL_MS, sha256(pair.refresh), now + REFRESH_TTL_MS, now);
    this.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE id = ?").run(now, clientId);
    return { ...pair, grantId: id };
  }

  deleteGrant(id: string) {
    this.db.prepare("DELETE FROM oauth_grants WHERE id = ?").run(id);
  }

  /**
   * Refresh-token rotation. The current refresh token gives a new pair; the one it replaced, shown again within
   * REUSE_GRACE_MS (a client retrying), is only refused; shown later, it means a copy leaked, and the grant goes.
   */
  refreshGrant(refresh: string, clientId: string, resource: string | null): Grant | "invalid" | "resource_mismatch" {
    const h = sha256(refresh);
    const now = Date.now();
    const g = this.db
      .prepare("SELECT id, client_id, resource, refresh_expires FROM oauth_grants WHERE refresh_hash = ?")
      .get(h) as { id: string; client_id: string; resource: string | null; refresh_expires: number } | undefined;
    if (!g) {
      const old = this.db.prepare("SELECT id, client_id, rotated_at FROM oauth_grants WHERE prev_refresh_hash = ?").get(h) as
        | { id: string; client_id: string; rotated_at: number }
        | undefined;
      if (old && old.client_id === clientId && now - old.rotated_at > REUSE_GRACE_MS) {
        this.db.prepare("DELETE FROM oauth_grants WHERE id = ?").run(old.id);
      }
      return "invalid";
    }
    if (g.client_id !== clientId || g.refresh_expires <= now) return "invalid";
    if (resource && g.resource && resource !== g.resource) return "resource_mismatch";
    const pair = newPair();
    this.db
      .prepare(
        `UPDATE oauth_grants SET prev_access_hash = access_hash, access_hash = ?, access_expires = ?,
           prev_refresh_hash = refresh_hash, refresh_hash = ?, refresh_expires = ?, rotated_at = ? WHERE id = ?`,
      )
      .run(sha256(pair.access), now + ACCESS_TTL_MS, sha256(pair.refresh), now + REFRESH_TTL_MS, now, g.id);
    this.db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE id = ?").run(now, clientId);
    return { ...pair, grantId: g.id };
  }

  /** Daily: expired grants, and clients nobody used for CLIENT_IDLE_MS (their grants go with them). */
  sweepOAuth(now = Date.now()) {
    this.db.prepare("DELETE FROM oauth_grants WHERE refresh_expires <= ?").run(now);
    this.db.prepare("DELETE FROM oauth_clients WHERE last_used_at <= ?").run(now - CLIENT_IDLE_MS);
  }

  touchConnection(id: string, client?: { name?: string; version?: string; userAgent?: string }) {
    if (client?.name) {
      this.db
        .prepare(
          "UPDATE connections SET last_used_at = ?, client_name = ?, client_version = ?, user_agent = ? WHERE id = ?",
        )
        .run(Date.now(), client.name.slice(0, 80), (client.version ?? "").slice(0, 40), (client.userAgent ?? "").slice(0, 160), id);
    } else {
      this.db.prepare("UPDATE connections SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
    }
  }

  /** Revoking deletes the row: nothing about a revoked AI connection is kept. */
  revokeConnection(deviceId: string, id: string): boolean {
    const r = this.db.prepare("DELETE FROM connections WHERE id = ? AND device_id = ?").run(id, deviceId);
    return Number(r.changes) > 0;
  }

  // ── waitlist ───────────────────────────────────────────────────────────
  addWaitlist(email: string): boolean {
    const r = this.db.prepare("INSERT OR IGNORE INTO waitlist (email, created_at) VALUES (?, ?)").run(email, Date.now());
    return Number(r.changes) > 0;
  }

  stats() {
    const one = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    return {
      devices: one("SELECT COUNT(*) AS n FROM devices"),
      connections: one("SELECT COUNT(*) AS n FROM connections WHERE revoked_at IS NULL"),
      oauth_grants: one("SELECT COUNT(*) AS n FROM oauth_grants"),
      waitlist: one("SELECT COUNT(*) AS n FROM waitlist"),
    };
  }
}
