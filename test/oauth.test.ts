// OAuth end to end through Fastify's inject: metadata, registration, the sign-in page, PKCE, tokens, refresh
// rotation, revocation through the app, the demo phone and the pairing code. No network, an in-memory database.
import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { Store } from "../src/db.ts";
import { Hub } from "../src/hub.ts";
import { registerMcp } from "../src/mcp.ts";
import { registerOAuth, hashPassword, checkPassword, redirectUriOk } from "../src/oauth.ts";
import { config as baseConfig } from "../src/config.ts";

const BASE = "https://relay.test";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const config = {
  ...baseConfig,
  publicUrl: BASE,
  oauth: { demoEmail: "review@vitalrelay.app", demoPasswordHash: hashPassword("demo-pass-123"), pairingUi: true, openaiChallenge: "chal-123" },
};

let app: FastifyInstance;
let store: Store;
let hub: Hub;

before(async () => {
  store = new Store(":memory:");
  hub = new Hub({
    approvalWaitMs: 1000,
    maxResultBytes: 512 * 1024,
    serverVersion: "test",
    canPush: () => false,
    notify: async () => [],
    touch: () => {},
    log: () => {},
  });
  app = Fastify();
  registerMcp(app, { store, hub, config });
  registerOAuth(app, { store, config });
  await app.ready();
});
after(async () => {
  hub.close();
  await app.close();
});

const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
const requestId = (html: string) => /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "";

async function registerClient(extra: Record<string, unknown> = {}) {
  const r = await app.inject({ method: "POST", url: "/oauth/register", payload: { client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...extra } });
  assert.equal(r.statusCode, 201, r.body);
  return r.json() as { client_id: string; client_secret?: string; token_endpoint_auth_method: string };
}

async function phoneWithConnection() {
  const { device, deviceToken } = store.createDevice();
  const { connection, secret } = store.createConnection(device.id, "Claude");
  return { device, deviceToken, connection, secret };
}

/** Runs the browser part: authorize → sign in → consent → returns the code. */
async function authorize(clientId: string, challenge: string, signIn: Record<string, string>, state = "st-1") {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: `${BASE}/mcp`,
    scope: "health",
  });
  const page = await app.inject({ method: "GET", url: `/oauth/authorize?${q}` });
  assert.equal(page.statusCode, 200, page.body);
  assert.match(String(page.headers["content-security-policy"]), /form-action 'self' https:\/\/claude\.ai/);
  const rid = requestId(page.body);
  const signed = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, ...signIn }) });
  assert.equal(signed.statusCode, 200);
  assert.match(signed.body, /Allow .* to read your health data\?/);
  const allowed = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, action: "allow", consent: "yes" }) });
  assert.equal(allowed.statusCode, 303, allowed.body);
  const loc = new URL(String(allowed.headers.location));
  assert.equal(loc.origin + loc.pathname, REDIRECT);
  assert.equal(loc.searchParams.get("state"), state);
  assert.equal(loc.searchParams.get("iss"), BASE);
  return loc.searchParams.get("code")!;
}

async function exchange(clientId: string, code: string, verifier: string, extra: Record<string, string> = {}) {
  return app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: FORM,
    payload: form({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: REDIRECT, resource: `${BASE}/mcp`, ...extra }),
  });
}

const mcp = (token: string | undefined, body: unknown) =>
  app.inject({
    method: "POST",
    url: "/mcp",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    payload: body as object,
  });
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };

test("metadata: protected resource and authorization server", async () => {
  const pr = (await app.inject({ url: "/.well-known/oauth-protected-resource" })).json();
  assert.equal(pr.resource, `${BASE}/mcp`);
  assert.deepEqual(pr.authorization_servers, [BASE]);
  assert.deepEqual((await app.inject({ url: "/.well-known/oauth-protected-resource/mcp" })).json(), pr);
  const as = (await app.inject({ url: "/.well-known/oauth-authorization-server" })).json();
  assert.equal(as.issuer, BASE);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.equal(as.registration_endpoint, `${BASE}/oauth/register`);
  const ch = await app.inject({ url: "/.well-known/openai-apps-challenge" });
  assert.equal(ch.body, "chal-123");
  assert.match(String(ch.headers["content-type"]), /^text\/plain/);
});

test("/mcp without a token: 401 that points to the metadata; with a bad one: invalid_token", async () => {
  const r = await mcp(undefined, INIT);
  assert.equal(r.statusCode, 401);
  assert.equal(r.headers["www-authenticate"], `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
  const bad = await mcp("vra_nope", INIT);
  assert.match(String(bad.headers["www-authenticate"]), /error="invalid_token", resource_metadata=/);
});

test("registration refuses unsafe redirect URIs and keeps safe ones", async () => {
  for (const u of ["javascript:alert(1)", "http://evil.example/cb", "https://user:pw@claude.ai/cb", "data:text/html,x", "https://a.example/cb#frag", "not a url"]) {
    assert.equal(redirectUriOk(u), false, u);
  }
  for (const u of [REDIRECT, "http://127.0.0.1:33418/callback", "http://localhost/cb", "cursor://anysphere.cursor-mcp/oauth/callback"]) {
    assert.equal(redirectUriOk(u), true, u);
  }
  const r = await app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: ["http://evil.example/cb"] } });
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().error, "invalid_redirect_uri");
  // RFC 7591: an omitted auth method means client_secret_basic; an unknown one is refused
  const omitted = await app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: [REDIRECT] } });
  assert.equal(omitted.json().token_endpoint_auth_method, "client_secret_basic");
  assert.match(omitted.json().client_secret, /^vrs_/);
  const jwt = await app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: [REDIRECT], token_endpoint_auth_method: "private_key_jwt" } });
  assert.equal(jwt.statusCode, 400);
});

test("a loopback redirect may change its port, nothing else", async () => {
  const client = await registerClient({ redirect_uris: ["http://127.0.0.1:9000/cb"] });
  const q = (redirect: string) =>
    new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirect, code_challenge: pkce().challenge, code_challenge_method: "S256" });
  assert.equal((await app.inject({ url: `/oauth/authorize?${q("http://127.0.0.1:51234/cb")}` })).statusCode, 200);
  assert.equal((await app.inject({ url: `/oauth/authorize?${q("http://u:p@127.0.0.1:51234/cb")}` })).statusCode, 400);
  assert.equal((await app.inject({ url: `/oauth/authorize?${q("http://127.0.0.1:51234/other")}` })).statusCode, 400);
});

test("full flow with the connection address from the app: tokens work on /mcp, refresh rotates, revoking in the app ends it", async () => {
  const { device, connection, secret } = await phoneWithConnection();
  const client = await registerClient();
  assert.equal(client.token_endpoint_auth_method, "none");
  assert.equal(client.client_secret, undefined);
  const { verifier, challenge } = pkce();
  const code = await authorize(client.client_id, challenge, { action: "key", key: `${BASE}/mcp/${secret}` });

  // wrong verifier fails and burns nothing else; the right one gives tokens
  const wrong = await exchange(client.client_id, code, pkce().verifier);
  assert.equal(wrong.statusCode, 400);
  assert.equal(wrong.json().error, "invalid_grant");
  const code2 = await authorize(client.client_id, challenge, { action: "key", key: secret });
  const ok = await exchange(client.client_id, code2, verifier);
  assert.equal(ok.statusCode, 200, ok.body);
  const t = ok.json();
  assert.equal(t.token_type, "Bearer");
  assert.match(t.access_token, /^vra_/);
  assert.match(t.refresh_token, /^vrr_/);
  assert.equal(ok.headers["cache-control"], "no-store");

  // the access token reaches the same connection as the app's secret
  assert.equal(store.authConnection(t.access_token)?.id, connection.id);
  const init = await mcp(t.access_token, INIT);
  assert.equal(init.statusCode, 200, init.body);

  // a code works once; replaying it also kills the tokens it gave
  const replay = await exchange(client.client_id, code2, verifier);
  assert.equal(replay.statusCode, 400);
  assert.equal(store.authConnection(t.access_token), undefined);

  // a fresh grant, then rotation
  const code3 = await authorize(client.client_id, challenge, { action: "key", key: secret });
  const t3 = (await exchange(client.client_id, code3, verifier)).json();
  const refreshed = await app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: FORM,
    payload: form({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: t3.refresh_token }),
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  const t4 = refreshed.json();
  assert.notEqual(t4.access_token, t3.access_token);
  assert.equal(store.authConnection(t4.access_token)?.id, connection.id);
  const refreshAgain = () =>
    app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: FORM,
      payload: form({ grant_type: "refresh_token", client_id: client.client_id, refresh_token: t3.refresh_token }),
    });
  // within the grace period (parallel refreshes of one client, a lost response): the same pair, old access still works
  const retry = await refreshAgain();
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json().access_token, t4.access_token);
  assert.equal(store.authConnection(t3.access_token)?.id, connection.id, "the replaced access token lives through the grace period");
  // after it: the old refresh token is refused and the old access token is gone
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 3 * 60_000 });
  try {
    assert.equal((await refreshAgain()).statusCode, 400, "an old refresh token is refused");
    assert.equal(store.authConnection(t3.access_token), undefined, "the old access token is replaced");
  } finally {
    mock.timers.reset();
  }

  // the user removes the AI in the app → the OAuth grant goes with the connection
  assert.ok(store.revokeConnection(device.id, connection.id));
  assert.equal(store.authConnection(t4.access_token), undefined);
  assert.equal((await mcp(t4.access_token, INIT)).statusCode, 401);
});

test("another client can neither use, burn nor revoke someone's code", async () => {
  const { secret } = await phoneWithConnection();
  const victim = await registerClient();
  const other = await registerClient();
  const { verifier, challenge } = pkce();
  const code = await authorize(victim.client_id, challenge, { action: "key", key: secret });
  const stolen = await exchange(other.client_id, code, verifier);
  assert.equal(stolen.statusCode, 400);
  const ok = await exchange(victim.client_id, code, verifier);
  assert.equal(ok.statusCode, 200, "the foreign try did not burn the code");
  await exchange(other.client_id, code, verifier);
  assert.ok(store.authConnection(ok.json().access_token), "a foreign replay does not revoke");
  const bad = await app.inject({ method: "POST", url: "/oauth/token", headers: { ...FORM, authorization: "Basic " + Buffer.from("%E0%A4%A:x").toString("base64") }, payload: form({ grant_type: "refresh_token", refresh_token: "x" }) });
  assert.equal(bad.statusCode, 401);
  assert.equal(bad.json().error, "invalid_client");
  assert.match(String(bad.headers["www-authenticate"]), /^Basic/);
});

test("token endpoint: repeated or missing parameters, two client auth methods and foreign scopes are refused", async () => {
  const client = await registerClient({ token_endpoint_auth_method: "client_secret_post" });
  const post = (payload: string, headers: Record<string, string> = {}) => app.inject({ method: "POST", url: "/oauth/token", headers: { ...FORM, ...headers }, payload });
  const base = { client_id: client.client_id, client_secret: client.client_secret! };
  assert.equal((await post(form({ ...base }))).json().error, "invalid_request");
  assert.equal((await post(form({ ...base, grant_type: "authorization_code" }))).json().error, "invalid_request");
  assert.equal((await post(form({ ...base, grant_type: "refresh_token", refresh_token: "vrr_x" }) + "&grant_type=authorization_code")).json().error, "invalid_request");
  assert.equal((await post(form({ ...base, grant_type: "refresh_token", refresh_token: "vrr_x", scope: "admin" }))).json().error, "invalid_scope");
  const basic = "basic " + Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64");
  assert.equal((await post(form({ ...base, grant_type: "refresh_token", refresh_token: "vrr_x" }), { authorization: basic })).json().error, "invalid_request");
  const lower = await post(form({ grant_type: "refresh_token", refresh_token: "vrr_x" }), { authorization: basic });
  assert.equal(lower.json().error, "invalid_grant", "a lowercase basic scheme authenticates the client");
  const dup = await app.inject({ url: `/oauth/authorize?client_id=${client.client_id}&client_id=x` });
  assert.equal(dup.statusCode, 400);
});

test("PKCE plain, a missing challenge and a foreign resource are refused at authorize", async () => {
  const client = await registerClient();
  const base = { response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, state: "s" };
  const plain = await app.inject({ url: `/oauth/authorize?${new URLSearchParams({ ...base, code_challenge: "x".repeat(43), code_challenge_method: "plain" })}` });
  assert.equal(plain.statusCode, 303);
  assert.equal(new URL(String(plain.headers.location)).searchParams.get("error"), "invalid_request");
  const none = await app.inject({ url: `/oauth/authorize?${new URLSearchParams(base)}` });
  assert.equal(new URL(String(none.headers.location)).searchParams.get("error"), "invalid_request");
  const foreign = await app.inject({
    url: `/oauth/authorize?${new URLSearchParams({ ...base, code_challenge: pkce().challenge, code_challenge_method: "S256", resource: "https://evil.example/mcp" })}`,
  });
  assert.equal(new URL(String(foreign.headers.location)).searchParams.get("error"), "invalid_target");
  // an unregistered redirect never gets a redirect
  const r = await app.inject({ url: `/oauth/authorize?${new URLSearchParams({ ...base, redirect_uri: "https://evil.example/cb" })}` });
  assert.equal(r.statusCode, 400);
  assert.equal(r.headers.location, undefined);
});

test("deny sends access_denied back; consent without the box is not accepted", async () => {
  const { secret } = await phoneWithConnection();
  const client = await registerClient();
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: "S256", state: "z" });
  const rid = requestId((await app.inject({ url: `/oauth/authorize?${q}` })).body);
  await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, action: "key", key: secret }) });
  const noBox = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, action: "allow" }) });
  assert.equal(noBox.statusCode, 200);
  assert.match(noBox.body, /Tick the box/);
  const deny = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, action: "deny" }) });
  const loc = new URL(String(deny.headers.location));
  assert.equal(loc.searchParams.get("error"), "access_denied");
  assert.equal(loc.searchParams.get("state"), "z");
});

test("a wrong key is refused and the sign-in locks after five tries", async () => {
  const client = await registerClient();
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: "S256" });
  const rid = requestId((await app.inject({ url: `/oauth/authorize?${q}` })).body);
  for (let i = 0; i < 5; i++) {
    const r = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, action: "key", key: "rly_" + "x".repeat(30) }) });
    assert.match(r.body, /not recognised/);
  }
  const { secret } = await phoneWithConnection();
  const locked = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, action: "key", key: secret }) });
  assert.match(locked.body, /Too many tries/);
});

test("confidential clients must send their secret (post or basic)", async () => {
  const { secret } = await phoneWithConnection();
  const client = await registerClient({ token_endpoint_auth_method: "client_secret_basic" });
  assert.match(client.client_secret ?? "", /^vrs_/);
  const { verifier, challenge } = pkce();
  const code = await authorize(client.client_id, challenge, { action: "key", key: secret });
  const noSecret = await exchange(client.client_id, code, verifier);
  assert.equal(noSecret.statusCode, 401);
  assert.equal(noSecret.json().error, "invalid_client");
  const code2 = await authorize(client.client_id, challenge, { action: "key", key: secret });
  const basic = Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64");
  const r = await app.inject({
    method: "POST",
    url: "/oauth/token",
    headers: { ...FORM, authorization: `Basic ${basic}` },
    payload: form({ grant_type: "authorization_code", code: code2, code_verifier: verifier, redirect_uri: REDIRECT }),
  });
  assert.equal(r.statusCode, 200, r.body);
});

test("the demo account signs in with a password and the demo phone answers at once", async () => {
  assert.ok(checkPassword("demo-pass-123", config.oauth.demoPasswordHash));
  assert.equal(checkPassword("nope", config.oauth.demoPasswordHash), false);
  const client = await registerClient();
  const { verifier, challenge } = pkce();
  const code = await authorize(client.client_id, challenge, { action: "demo", email: "Review@VitalRelay.app", password: "demo-pass-123" });
  const t = (await exchange(client.client_id, code, verifier)).json();
  const call = await mcp(t.access_token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "health_overview", arguments: {} } });
  assert.equal(call.statusCode, 200, call.body);
  const res = call.json().result;
  assert.equal(res.isError, undefined);
  assert.ok(res.structuredContent.receipt, "a demo answer carries a receipt like a phone's");
  const status = await mcp(t.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "relay_status", arguments: {} } });
  assert.equal(status.json().result.structuredContent.mode, "live");
  // catalog rules: AI clients get the answer alone, no service data
  for (const r of [res, status.json().result]) {
    assert.equal(r.structuredContent.timing, undefined);
    assert.ok(!r.content.some((c: { text?: string }) => c.text?.includes('"timing"')), "no timing text item");
  }
});

test("what the AI reads about the server names neither Android nor Health Connect", async () => {
  const client = await registerClient();
  const { verifier, challenge } = pkce();
  const code = await authorize(client.client_id, challenge, { action: "demo", email: "review@vitalrelay.app", password: "demo-pass-123" });
  const t = (await exchange(client.client_id, code, verifier)).json();
  const init = await mcp(t.access_token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  const server = init.json().result;
  assert.equal(server.serverInfo.icons, undefined, "claude.ai refuses servers with icons in serverInfo");
  const list = await mcp(t.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = list.json().result.tools as { description: string; inputSchema: unknown }[];
  assert.ok(tools.length >= 12);
  for (const text of [server.instructions, ...tools.map((x) => `${x.description} ${JSON.stringify(x.inputSchema)}`)]) {
    assert.doesNotMatch(text, /android|health connect/i);
  }
});

test("ChatGPT's redirect URIs register: the stable one and the per-callback fallback", async () => {
  for (const uri of ["https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/abc123"]) {
    const r = await app.inject({ method: "POST", url: "/oauth/register", payload: { client_name: "ChatGPT", redirect_uris: [uri], token_endpoint_auth_method: "client_secret_post" } });
    assert.equal(r.statusCode, 201, r.body);
  }
});

test("a pairing code confirmed by the app creates a connection named after the AI", async () => {
  const { deviceToken } = store.createDevice();
  const client = await registerClient({ client_name: "ChatGPT" });
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" });
  const page = (await app.inject({ url: `/oauth/authorize?${q}` })).body;
  const shown = /class="code">([A-Z0-9-]+)</.exec(page)?.[1];
  assert.ok(shown);
  const rid = requestId(page);
  const early = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, action: "code" }) });
  assert.match(early.body, /Not confirmed yet/);
  const preview = await app.inject({ url: `/v1/pairings/${shown}`, headers: { authorization: `Bearer ${deviceToken}` } });
  assert.equal(preview.statusCode, 200);
  assert.deepEqual([preview.json().client_name, preview.json().redirect_host], ["ChatGPT", "claude.ai"]);
  const unauth = await app.inject({ method: "POST", url: "/v1/pairings/approve", payload: { code: shown } });
  assert.equal(unauth.statusCode, 401);
  const ok = await app.inject({ method: "POST", url: "/v1/pairings/approve", headers: { authorization: `Bearer ${deviceToken}` }, payload: { code: shown!.toLowerCase() } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().connection.label, "ChatGPT");
  const twice = await app.inject({ method: "POST", url: "/v1/pairings/approve", headers: { authorization: `Bearer ${deviceToken}` }, payload: { code: shown } });
  assert.equal(twice.statusCode, 404);
  assert.equal(store.listConnections(store.authDevice(deviceToken)!.id).length, 1);
  const consent = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, action: "code" }) });
  assert.match(consent.body, /Allow ChatGPT/);
  const allowed = await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: rid, action: "allow", consent: "yes" }) });
  const code = new URL(String(allowed.headers.location)).searchParams.get("code")!;
  const t = await exchange(client.client_id, code, verifier);
  assert.equal(t.statusCode, 200, t.body);
});

test("a code approved in the app but then denied on the page leaves no connection; the app's connection limit applies", async () => {
  const { device, deviceToken } = store.createDevice();
  const client = await registerClient({ client_name: "Cursor" });
  const start = async () => {
    const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: "S256" });
    const page = (await app.inject({ url: `/oauth/authorize?${q}` })).body;
    return { rid: requestId(page), code: /class="code">([A-Z0-9-]+)</.exec(page)![1] };
  };
  const approve = (code: string) => app.inject({ method: "POST", url: "/v1/pairings/approve", headers: { authorization: `Bearer ${deviceToken}` }, payload: { code } });
  const a = await start();
  assert.equal((await approve(a.code)).statusCode, 200);
  assert.equal(store.listConnections(device.id).length, 1);
  await app.inject({ method: "POST", url: "/oauth/authorize", headers: FORM, payload: form({ request: a.rid, action: "deny" }) });
  assert.equal(store.listConnections(device.id).length, 0, "denied → the connection made by the code is gone");
  for (let i = 0; i < 12; i++) store.createConnection(device.id, "AI " + i);
  const b = await start();
  assert.equal((await approve(b.code)).statusCode, 409);
});
