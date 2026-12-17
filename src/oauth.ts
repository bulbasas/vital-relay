// OAuth 2.1 for the MCP endpoint, still without accounts: a grant is bound to one AI connection of one phone.
// Metadata (RFC 9728, RFC 8414), dynamic client registration (RFC 7591), PKCE S256 only, refresh-token rotation.
// Sign-in on the authorize page: the secret URL of a connection from the app, a code confirmed in the app (1.1), or the
// reviewers' demo account. Codes and pending sign-ins live in RAM: a restart only makes the user start again.
import type { FastifyInstance, FastifyReply } from "fastify";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.ts";
import { DEMO_CONNECTION_ID, REUSE_GRACE_MS, sha256, token, type Grant, type OAuthAuthMethod, type OAuthClient, type Store } from "./db.ts";
import { Limiter, MAX_CONNECTIONS, bearerOf } from "./api.ts";
import { BRAND } from "./mcp.ts";

export const SCOPE = "health";
const REQUEST_TTL_MS = 15 * 60_000; // a pending sign-in
const CODE_TTL_MS = 10 * 60_000; // an authorization code
const AUTH_METHODS: OAuthAuthMethod[] = ["none", "client_secret_post", "client_secret_basic"];
const BAD_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:", "ws:", "wss:", "http:", "https:"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

type AuthRequest = {
  id: string;
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  resource: string | null;
  created: number;
  /** set once the user proved which connection this is */
  connectionId?: string;
  via?: "key" | "code" | "demo";
  pairCode: string;
  failures: number;
};
type CodeEntry = { clientId: string; redirectUri: string; codeChallenge: string; resource: string | null; connectionId: string; expires: number };

/** "scrypt:<salt>:<hash>", both base64url — see scripts/hash-password.ts. */
export function hashPassword(password: string, salt = randomBytes(16)): string {
  return `scrypt:${salt.toString("base64url")}:${scryptSync(password, salt, 32).toString("base64url")}`;
}
export function checkPassword(password: string, stored: string): boolean {
  const [kind, salt, hash] = stored.split(":");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = scryptSync(password, Buffer.from(salt, "base64url"), want.length);
  return want.length > 0 && timingSafeEqual(got, want);
}

/** Redirect URIs a client may register: https, http on loopback, or a native app's private-use scheme. */
export function redirectUriOk(u: string): boolean {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password || u.length > 512) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !BAD_SCHEMES.has(url.protocol);
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 §7.3). */
function redirectMatches(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true;
  let g: URL;
  try {
    g = new URL(given);
  } catch {
    return false;
  }
  if (g.protocol !== "http:" || !LOOPBACK.has(g.hostname) || g.username || g.password || g.hash) return false;
  return registered.some((r) => {
    const u = new URL(r);
    return u.protocol === "http:" && u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search;
  });
}

const hostOf = (u: string) => {
  const url = new URL(u);
  return url.host || url.protocol;
};
const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clean = (s: unknown, max: number) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
/** A pairing code people can type: 8 characters without look-alikes, shown as XXXX-XXXX. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const pairCode = () => Array.from(randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join("");
const normCode = (s: unknown) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export function registerOAuth(app: FastifyInstance, deps: { store: Store; config: Config }) {
  const { store, config } = deps;
  const base = config.publicUrl;
  const resourceUrl = `${base}/mcp`;
  const demoOn = !!(config.oauth.demoEmail && config.oauth.demoPasswordHash);
  if (demoOn) store.ensureDemo();

  const requests = new Map<string, AuthRequest>();
  const byPairCode = new Map<string, string>();
  const codes = new Map<string, CodeEntry>();
  /** codes already exchanged → their grant, so a replayed code also kills the tokens it gave (RFC 6749 §4.1.2) */
  const usedCodes = new Map<string, { grantId: string; clientId: string; expires: number }>();
  /** hash of a refresh token just rotated → the pair it gave, for a client that sends it again within the grace period */
  const recentRefresh = new Map<string, { pair: Grant; clientId: string; expires: number }>();
  const lastRefreshOf = new Map<string, string>(); // grant → its entry in recentRefresh

  // ChatGPT and Claude register and fetch tokens from their own servers: one IP there stands for many users,
  // so these two are generous per IP; the global cap keeps the client table bounded (idle clients are dropped)
  const registerLimit = new Limiter(300, 60 * 60_000);
  const registerAll = new Limiter(3000, 60 * 60_000);
  const tokenLimit = new Limiter(600, 60_000);
  const signInLimit = new Limiter(20, 15 * 60_000);
  const pairLimit = new Limiter(10, 60_000);
  const authorizeLimit = new Limiter(30, 10 * 60_000);
  const MAX_PENDING = 5000;

  /** Forgets a pending sign-in. Unless it ended in Allow, a connection its pairing code created is removed again. */
  const forget = (r: AuthRequest, allowed = false) => {
    requests.delete(r.id);
    byPairCode.delete(r.pairCode);
    if (!allowed && r.via === "code" && r.connectionId) {
      const c = store.getConnection(r.connectionId);
      if (c) store.revokeConnection(c.device_id, c.id);
    }
  };
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const r of [...requests.values()]) if (now - r.created > REQUEST_TTL_MS) forget(r);
    for (const [h, c] of codes) if (c.expires <= now) codes.delete(h);
    for (const [h, c] of usedCodes) if (c.expires <= now) usedCodes.delete(h);
    for (const [h, c] of recentRefresh) if (c.expires <= now) {
      recentRefresh.delete(h);
      if (lastRefreshOf.get(c.pair.grantId) === h) lastRefreshOf.delete(c.pair.grantId);
    }
  }, 60_000);
  sweep.unref();
  const daily = setInterval(() => store.sweepOAuth(), 24 * 60 * 60_000);
  daily.unref();
  app.addHook("onClose", async () => {
    clearInterval(sweep);
    clearInterval(daily);
  });

  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 16 * 1024 }, (_req, body, done) => {
    const o: Record<string, string | string[]> = {};
    for (const [k, v] of new URLSearchParams(body as string)) {
      const prev = o[k];
      o[k] = prev === undefined ? v : ([] as string[]).concat(prev, v);
    }
    done(null, o);
  });

  // ── metadata ─────────────────────────────────────────────────────────
  const protectedResource = {
    resource: resourceUrl,
    authorization_servers: [base],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: BRAND,
    resource_documentation: "https://vitalrelay.app/support/",
  };
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    app.get(p, async (_req, reply) => reply.header("Cache-Control", "public, max-age=3600").send(protectedResource));
  }
  const serverMeta = {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
    service_documentation: "https://vitalrelay.app/support/",
    op_policy_uri: "https://vitalrelay.app/privacy/",
    op_tos_uri: "https://vitalrelay.app/terms/",
  };
  for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"]) {
    app.get(p, async (_req, reply) => reply.header("Cache-Control", "public, max-age=3600").send(serverMeta));
  }

  // the ChatGPT plugin portal's domain check
  app.get("/.well-known/openai-apps-challenge", async (_req, reply) => {
    if (!config.oauth.openaiChallenge) return reply.code(404).send({ error: "not found" });
    return reply.type("text/plain; charset=utf-8").header("Cache-Control", "no-store").send(config.oauth.openaiChallenge);
  });

  // ── dynamic client registration (RFC 7591) ───────────────────────────
  app.post("/oauth/register", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!registerLimit.take(req.ip) || !registerAll.take("all")) return reply.code(429).send({ error: "invalid_client_metadata", error_description: "Too many registrations." });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 10) {
      return reply.code(400).send({ error: "invalid_redirect_uri", error_description: "redirect_uris: 1 to 10 are required." });
    }
    const bad = uris.find((u) => !redirectUriOk(u));
    if (bad) return reply.code(400).send({ error: "invalid_redirect_uri", error_description: `Not allowed: ${bad.slice(0, 200)}` });
    const grantTypes = Array.isArray(b.grant_types) ? b.grant_types.map(String) : ["authorization_code", "refresh_token"];
    if (grantTypes.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
      return reply.code(400).send({ error: "invalid_client_metadata", error_description: "Only authorization_code and refresh_token." });
    }
    // RFC 7591 §2: omitted means client_secret_basic. MCP clients that cannot keep a secret send "none".
    const authMethod = String(b.token_endpoint_auth_method ?? "client_secret_basic") as OAuthAuthMethod;
    if (!AUTH_METHODS.includes(authMethod)) {
      return reply.code(400).send({ error: "invalid_client_metadata", error_description: `token_endpoint_auth_method: one of ${AUTH_METHODS.join(", ")}.` });
    }
    const name = clean(b.client_name, 80) || new URL(uris[0]).host || "AI assistant";
    const { client, secret } = store.createClient({ name, redirectUris: uris, authMethod });
    return reply.code(201).send({
      client_id: client.id,
      client_id_issued_at: Math.floor(client.created_at / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_name: client.name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: authMethod,
      scope: SCOPE,
    });
  });

  // ── authorize ────────────────────────────────────────────────────────
  const bounce = (reply: FastifyReply, redirectUri: string, params: Record<string, string | undefined>) => {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
    url.searchParams.set("iss", base);
    return reply.code(303).header("Location", url.href).send();
  };
  /** form-action must also allow the client's redirect target, or browsers block the redirect after a POST. */
  const page = (reply: FastifyReply, html: string, redirectUri?: string, code = 200) => {
    let target = "";
    if (redirectUri) {
      const u = new URL(redirectUri);
      target = u.protocol === "https:" || u.protocol === "http:" ? ` ${u.origin}` : ` ${u.protocol}`;
    }
    return reply
      .code(code)
      .header("Cache-Control", "no-store")
      .header(
        "Content-Security-Policy",
        `default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'none'; font-src 'self'; connect-src 'none'; ` +
          `frame-ancestors 'none'; base-uri 'none'; form-action 'self'${target}`,
      )
      .type("text/html; charset=utf-8")
      .send(html);
  };

  const resourceOf = (raw: unknown): string | null | false => {
    if (raw === undefined || raw === "") return null;
    const r = String(raw).replace(/\/+$/, "");
    return r === resourceUrl || r === base ? resourceUrl : false;
  };

  app.get("/oauth/authorize", async (req, reply) => {
    const raw = req.query as Record<string, string | string[] | undefined>;
    if (Object.values(raw).some(Array.isArray)) {
      return page(reply, errorPage("The sign-in link is malformed (a parameter appears twice). Start again from your AI assistant."), undefined, 400);
    }
    const q = raw as Record<string, string | undefined>;
    const client = store.getClient(q.client_id);
    if (!client) return page(reply, errorPage("This AI assistant is not registered with Vital Relay. Start the connection again from the assistant."), undefined, 400);
    const redirectUri = q.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : "");
    if (!redirectUri || !redirectMatches(client.redirect_uris, redirectUri)) {
      return page(reply, errorPage("The return address of this AI assistant does not match its registration."), undefined, 400);
    }
    const fail = (error: string, description: string) => bounce(reply, redirectUri, { error, error_description: description, state: q.state });
    if (q.response_type !== "code") return fail("unsupported_response_type", "Only response_type=code.");
    if (!q.code_challenge || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) return fail("invalid_request", "PKCE code_challenge (S256) is required.");
    if (q.code_challenge_method !== "S256") return fail("invalid_request", "Only code_challenge_method=S256.");
    const resource = resourceOf(q.resource);
    if (resource === false) return fail("invalid_target", `The resource must be ${resourceUrl}.`);

    if (!authorizeLimit.take(req.ip)) return page(reply, errorPage("Too many sign-ins from this network. Wait a few minutes."), undefined, 429);
    if (requests.size >= MAX_PENDING) {
      // the oldest first: Map keeps insertion order
      forget(requests.values().next().value as AuthRequest);
    }
    const r: AuthRequest = {
      id: token(18),
      client,
      redirectUri,
      codeChallenge: q.code_challenge,
      state: q.state,
      resource,
      created: Date.now(),
      pairCode: pairCode(),
      failures: 0,
    };
    requests.set(r.id, r);
    byPairCode.set(r.pairCode, r.id);
    return page(reply, signInPage(r, { demo: demoOn, pairing: config.oauth.pairingUi }), redirectUri);
  });

  app.post("/oauth/authorize", async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string | undefined>;
    const r = b.request ? requests.get(b.request) : undefined;
    if (!r || Date.now() - r.created > REQUEST_TTL_MS) {
      return page(reply, errorPage("This sign-in expired. Start the connection again from your AI assistant."), undefined, 400);
    }
    const done = (allowed = false) => forget(r, allowed);
    const again = (notice: string) => page(reply, signInPage(r, { demo: demoOn, pairing: config.oauth.pairingUi, notice }), r.redirectUri);

    switch (b.action) {
      case "deny":
        done();
        return bounce(reply, r.redirectUri, { error: "access_denied", error_description: "The user declined.", state: r.state });

      case "key": {
        if (!signInLimit.take(req.ip) || r.failures >= 5) return again("Too many tries. Wait a few minutes and start again.");
        const secret = /rly_[A-Za-z0-9_-]{20,}/.exec(String(b.key ?? ""))?.[0];
        const c = store.authConnection(secret);
        if (!c) {
          r.failures++;
          return again("That URL was not recognised. In the app, open AIs, tap Add AI and copy its secret URL.");
        }
        r.connectionId = c.id;
        r.via = "key";
        return page(reply, consentPage(r, c.label), r.redirectUri);
      }

      case "code": {
        if (!r.connectionId || r.via !== "code") return again("Not confirmed yet. Enter the code in the app, then press Continue.");
        const c = store.getConnection(r.connectionId);
        if (!c) return again("The connection was removed in the app. Start again.");
        return page(reply, consentPage(r, c.label), r.redirectUri);
      }

      case "demo": {
        if (!demoOn) return again("The demo account is not available.");
        if (!signInLimit.take(req.ip) || r.failures >= 5) return again("Too many tries. Wait a few minutes and start again.");
        const ok =
          clean(b.email, 200).toLowerCase() === config.oauth.demoEmail && checkPassword(String(b.password ?? ""), config.oauth.demoPasswordHash);
        if (!ok) {
          r.failures++;
          return again("Wrong e-mail or password for the demo account.");
        }
        r.connectionId = DEMO_CONNECTION_ID;
        r.via = "demo";
        return page(reply, consentPage(r, "Demo"), r.redirectUri);
      }

      case "allow": {
        if (!r.connectionId || !store.getConnection(r.connectionId)) return again("Sign in first.");
        if (b.consent !== "yes") return page(reply, consentPage(r, labelOf(r), "Tick the box to agree, or press Deny."), r.redirectUri);
        done(true);
        const code = token(32);
        codes.set(sha256(code), {
          clientId: r.client.id,
          redirectUri: r.redirectUri,
          codeChallenge: r.codeChallenge,
          resource: r.resource,
          connectionId: r.connectionId,
          expires: Date.now() + CODE_TTL_MS,
        });
        return bounce(reply, r.redirectUri, { code, state: r.state });
      }
    }
    return again("Choose how to sign in.");
  });

  const labelOf = (r: AuthRequest) => (r.via === "demo" ? "Demo" : (store.getConnection(r.connectionId ?? "")?.label ?? ""));

  // the app (1.1) looks up a code first and shows who asks and where the answer goes, then approves it
  app.get<{ Params: { code: string } }>("/v1/pairings/:code", async (req, reply) => {
    const device = store.authDevice(bearerOf(req.headers.authorization));
    if (!device) return reply.code(401).send({ error: "unauthorized" });
    if (!pairLimit.take(device.id)) return reply.code(429).send({ error: "slow down" });
    const rid = byPairCode.get(normCode(req.params.code));
    const r = rid ? requests.get(rid) : undefined;
    if (!r || r.connectionId || Date.now() - r.created > REQUEST_TTL_MS) return reply.code(404).send({ error: "unknown or expired code" });
    return { client_name: r.client.name, redirect_host: hostOf(r.redirectUri), expires_at: r.created + REQUEST_TTL_MS };
  });

  // ... and confirms it: a new connection named after the AI
  app.post("/v1/pairings/approve", async (req, reply) => {
    const device = store.authDevice(bearerOf(req.headers.authorization));
    if (!device) return reply.code(401).send({ error: "unauthorized" });
    if (!pairLimit.take(device.id)) return reply.code(429).send({ error: "slow down" });
    const code = normCode((req.body as { code?: unknown } | undefined)?.code);
    const rid = byPairCode.get(code);
    const r = rid ? requests.get(rid) : undefined;
    if (!r || Date.now() - r.created > REQUEST_TTL_MS) return reply.code(404).send({ error: "unknown or expired code" });
    if (r.connectionId) return reply.code(409).send({ error: "this code was already used" });
    if (store.listConnections(device.id).length >= MAX_CONNECTIONS) return reply.code(409).send({ error: "too many connections — revoke one first" });
    const label = clean(r.client.name, 40) || "AI";
    const { connection } = store.createConnection(device.id, label);
    r.connectionId = connection.id;
    r.via = "code";
    byPairCode.delete(r.pairCode);
    return { ok: true, client_name: r.client.name, connection: { id: connection.id, label: connection.label, created_at: connection.created_at } };
  });

  // ── token ────────────────────────────────────────────────────────────
  app.post("/oauth/token", async (req, reply) => {
    reply.header("Cache-Control", "no-store").header("Pragma", "no-cache");
    const err = (code: number, error: string, description?: string) => reply.code(code).send({ error, ...(description ? { error_description: description } : {}) });
    if (!tokenLimit.take(req.ip)) return err(429, "temporarily_unavailable", "Too many requests.");
    const body = (req.body ?? {}) as Record<string, string | string[] | undefined>;
    // every parameter once; several resource values are fine when all name this server (RFC 8707)
    const resources = ([] as (string | undefined)[]).concat(body.resource);
    if (new Set(resources.map((r) => resourceOf(r))).size > 1) return err(400, "invalid_target", "Several different resources.");
    const repeated = Object.entries(body).find(([k, v]) => k !== "resource" && Array.isArray(v));
    if (repeated) return err(400, "invalid_request", `Parameter ${repeated[0]} appears more than once.`);
    const b = { ...body, resource: resources[0] } as Record<string, string | undefined>;
    if (!b.grant_type) return err(400, "invalid_request", "grant_type is required.");

    let clientId = b.client_id;
    let secret = b.client_secret;
    // 401 always names a scheme the client can use
    reply.header("WWW-Authenticate", 'Basic realm="vital-relay"');
    const basicHeader = /^basic +(\S+)\s*$/i.exec(req.headers.authorization ?? "")?.[1];
    if (basicHeader !== undefined && b.client_secret !== undefined) {
      return err(400, "invalid_request", "Use one way to authenticate the client: Basic or client_secret, not both.");
    }
    if (basicHeader !== undefined) {
      const raw = Buffer.from(basicHeader, "base64").toString();
      const i = raw.indexOf(":");
      try {
        if (i < 1) throw new Error("no colon");
        clientId = decodeURIComponent(raw.slice(0, i).replace(/\+/g, " "));
        secret = decodeURIComponent(raw.slice(i + 1).replace(/\+/g, " "));
      } catch {
        return err(401, "invalid_client", "Malformed Basic credentials.");
      }
    }
    const client = store.getClient(clientId);
    if (!client) return err(401, "invalid_client", "Unknown client.");
    // a confidential client may send its secret either way (Basic or in the body), whatever it registered
    if (client.secret_hash) {
      const a = Buffer.from(sha256(secret ?? ""));
      if (!secret || !timingSafeEqual(a, Buffer.from(client.secret_hash))) return err(401, "invalid_client", "Wrong client secret.");
    }
    const resource = resourceOf(b.resource);
    if (resource === false) return err(400, "invalid_target", `The resource must be ${resourceUrl}.`);
    if (b.scope !== undefined && b.scope.split(" ").some((x) => x && x !== SCOPE)) return err(400, "invalid_scope", `The only scope is ${SCOPE}.`);
    const issue = (pair: { access: string; refresh: string; expiresIn: number }) =>
      reply.send({ access_token: pair.access, token_type: "Bearer", expires_in: pair.expiresIn, refresh_token: pair.refresh, scope: SCOPE });

    if (b.grant_type === "authorization_code") {
      if (!b.code || !b.code_verifier) return err(400, "invalid_request", "code and code_verifier are required.");
      const h = sha256(b.code);
      const entry = codes.get(h);
      if (!entry) {
        const used = usedCodes.get(h);
        if (used && used.clientId === client.id) {
          store.deleteGrant(used.grantId);
          usedCodes.delete(h);
        }
        return err(400, "invalid_grant", "Unknown, used or expired code.");
      }
      if (entry.clientId !== client.id) return err(400, "invalid_grant", "Unknown, used or expired code.");
      codes.delete(h);
      if (entry.expires <= Date.now()) return err(400, "invalid_grant", "Unknown, used or expired code.");
      if (b.redirect_uri !== undefined && b.redirect_uri !== entry.redirectUri) return err(400, "invalid_grant", "redirect_uri does not match.");
      const verifier = String(b.code_verifier ?? "");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || s256(verifier) !== entry.codeChallenge) {
        return err(400, "invalid_grant", "PKCE verification failed.");
      }
      if (resource && entry.resource && resource !== entry.resource) return err(400, "invalid_target", "Resource does not match the authorization.");
      if (!store.getConnection(entry.connectionId)) return err(400, "invalid_grant", "The connection was removed in the app.");
      const pair = store.createGrant(entry.connectionId, client.id, entry.resource ?? resource ?? resourceUrl);
      usedCodes.set(h, { grantId: pair.grantId, clientId: client.id, expires: Date.now() + CODE_TTL_MS });
      return issue(pair);
    }

    if (b.grant_type === "refresh_token") {
      if (!b.refresh_token) return err(400, "invalid_request", "refresh_token is required.");
      const h = sha256(b.refresh_token);
      const recent = recentRefresh.get(h);
      if (recent && recent.clientId === client.id && recent.expires > Date.now()) return issue(recent.pair);
      const r = store.refreshGrant(b.refresh_token, client.id, resource || null);
      if (r === "invalid") return err(400, "invalid_grant", "Unknown, expired or revoked refresh token.");
      if (r === "resource_mismatch") return err(400, "invalid_target", "Resource does not match the grant.");
      // only the newest rotation of a grant can be replayed: an older pair is no longer valid
      const older = lastRefreshOf.get(r.grantId);
      if (older) recentRefresh.delete(older);
      recentRefresh.set(h, { pair: r, clientId: client.id, expires: Date.now() + REUSE_GRACE_MS });
      lastRefreshOf.set(r.grantId, h);
      return issue(r);
    }
    return err(400, "unsupported_grant_type");
  });
}

// ── pages ──────────────────────────────────────────────────────────────
function shell(title: string, body: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · Vital Relay</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/oauth.css">
</head>
<body>
<main class="card">
<div class="brand"><img src="/favicon.svg" alt="" width="28" height="28"> Vital Relay</div>
${body}
</main>
</body>
</html>`;
}

function errorPage(message: string) {
  return shell("Cannot connect", `<h1>Cannot connect</h1><p>${esc(message)}</p><p class="small"><a href="https://vitalrelay.app/support/">Help</a></p>`);
}

function hidden(r: AuthRequest) {
  return `<input type="hidden" name="request" value="${esc(r.id)}">`;
}

function signInPage(r: AuthRequest, opt: { demo: boolean; pairing: boolean; notice?: string }) {
  const who = esc(r.client.name);
  const code = `${r.pairCode.slice(0, 4)}-${r.pairCode.slice(4)}`;
  return shell(
    `Connect ${r.client.name}`,
    `<h1>Connect ${who} to your phone</h1>
<p class="lead">${who} will read the health data you allow in the Vital Relay app, live from your phone. The relay stores nothing.</p>
${opt.notice ? `<p class="notice" role="alert">${esc(opt.notice)}</p>` : ""}
<form method="post" action="/oauth/authorize" class="step" autocomplete="off">
${hidden(r)}
<h2>Paste the secret URL from the app</h2>
<ol>
<li>Open Vital Relay on your phone, go to <b>AIs</b> and tap <b>Add AI</b>.</li>
<li>Tap <b>Copy</b> to copy its secret URL.</li>
<li>Paste it here.</li>
</ol>
<label for="key" class="sr">Secret URL</label>
<input id="key" name="key" type="password" required placeholder="https://relay.vitalrelay.app/mcp/rly_…" spellcheck="false">
<button type="submit" name="action" value="key">Continue</button>
</form>
${
  opt.pairing
    ? `<form method="post" action="/oauth/authorize" class="step">
${hidden(r)}
<h2>Or confirm with a code</h2>
<p>In the app, go to <b>AIs</b> → <b>Connect with a code</b> and enter:</p>
<p class="code">${esc(code)}</p>
<button type="submit" name="action" value="code" class="secondary">I entered it — continue</button>
</form>`
    : ""
}
${
  opt.demo
    ? `<details class="step">
<summary>Reviewer sign-in (demo data)</summary>
<form method="post" action="/oauth/authorize" autocomplete="off">
${hidden(r)}
<label for="email">E-mail</label>
<input id="email" name="email" type="email" required autocomplete="username">
<label for="password">Password</label>
<input id="password" name="password" type="password" required autocomplete="current-password">
<button type="submit" name="action" value="demo" class="secondary">Sign in to the demo phone</button>
</form>
</details>`
    : ""
}
<form method="post" action="/oauth/authorize" class="foot">
${hidden(r)}
<span>No app yet? <a href="https://vitalrelay.app/" target="_blank" rel="noopener">vitalrelay.app</a></span>
<button type="submit" name="action" value="deny" class="link" formnovalidate>Cancel</button>
</form>`,
  );
}

function consentPage(r: AuthRequest, label: string, notice?: string) {
  const who = esc(r.client.name);
  const target = esc(hostOf(r.redirectUri));
  return shell(
    `Allow ${r.client.name}`,
    `<h1>Allow ${who} to read your health data?</h1>
<p class="lead">The answers go to <b>${target}</b>. Only allow it if you started this connection yourself, from ${who}.</p>
<p class="lead">Signed in as ${r.via === "demo" ? "the <b>demo phone</b> (made-up data)" : `the connection <b>${esc(label)}</b>`}.</p>
${notice ? `<p class="notice" role="alert">${esc(notice)}</p>` : ""}
<ul class="grants">
<li>Read the health data you share with this AI in the app: sleep, heart, activity, workouts and the other types you choose. You can change this per AI at any time.</li>
<li>Create and delete custom metrics. You approve new metrics on the phone.</li>
<li>Your phone answers each request. The relay passes the answer through and keeps nothing. ${who} receives the answers and handles them under its own privacy policy.</li>
</ul>
<form method="post" action="/oauth/authorize">
${hidden(r)}
<label class="check"><input type="checkbox" name="consent" value="yes" required> I agree that Vital Relay sends my health data to ${who} when it asks.</label>
<div class="row">
<button type="submit" name="action" value="allow">Allow</button>
<button type="submit" name="action" value="deny" class="secondary" formnovalidate>Deny</button>
</div>
</form>
<p class="small">You will return to ${target}. Remove this AI in the app to cut its access at once. <a href="https://vitalrelay.app/privacy/" target="_blank" rel="noopener">Privacy</a></p>`,
  );
}
