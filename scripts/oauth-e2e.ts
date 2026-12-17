// End-to-end check of the whole connection path, done the way ChatGPT and Claude do it:
// 401 → protected-resource metadata → server metadata → dynamic registration → authorize (PKCE S256 + resource)
// → reviewer demo sign-in → consent → code (iss checked) → token → initialize → tools/list → tools/call → refresh.
//
//   node --experimental-strip-types scripts/oauth-e2e.ts [base] [--client chatgpt|claude|all] [--auth none|client_secret_post|client_secret_basic]
//
// The demo password is read from DEMO_FILE (default ~/.vitalrelay/demo-review.txt) and never printed.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const flag = (f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const BASE = (argv.find((a) => a.startsWith("http")) ?? "https://relay.vitalrelay.app").replace(/\/+$/, "");
const RESOURCE = `${BASE}/mcp`;

const CLIENTS = {
  chatgpt: { client_name: "ChatGPT", redirect: "https://chatgpt.com/connector_platform_oauth_redirect", auth: "client_secret_post" },
  claude: { client_name: "Claude", redirect: "https://claude.ai/api/mcp/auth_callback", auth: "client_secret_post" },
} as const;
type ClientKey = keyof typeof CLIENTS;

function demoLogin() {
  const raw = readFileSync(process.env.DEMO_FILE ?? join(homedir(), ".vitalrelay", "demo-review.txt"), "utf8");
  const get = (k: string) => new RegExp(`^${k}\\s*[:=]\\s*(\\S+)\\s*$`, "mi").exec(raw)?.[1];
  const email = get("email");
  const password = get("password");
  if (!email || !password) throw new Error("demo file: email / password lines not found");
  return { email, password };
}

const b64url = (b: Buffer) => b.toString("base64url");
let failures = 0;
function check(ok: unknown, what: string, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
  return !!ok;
}
class Stop extends Error {}
function must(ok: unknown, what: string, detail = "") {
  if (!check(ok, what, detail)) throw new Stop(what);
}

const form = (o: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined) p.set(k, v);
  return p;
};

async function mcp(token: string, body: unknown, protocol?: string) {
  const r = await fetch(RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(protocol ? { "mcp-protocol-version": protocol } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: r.status, json, text };
}

async function run(key: ClientKey, authOverride?: string) {
  const c = CLIENTS[key];
  const auth = authOverride ?? c.auth;
  console.log(`\n== ${c.client_name} (${auth}) → ${BASE}`);

  // 1. the first, unauthenticated request
  const r401 = await fetch(RESOURCE, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: key, version: "e2e" } } }),
  });
  const wwwAuth = r401.headers.get("www-authenticate") ?? "";
  must(r401.status === 401, "1. /mcp without a token → 401", String(r401.status));
  const prmUrl = /resource_metadata="([^"]+)"/.exec(wwwAuth)?.[1];
  must(prmUrl, "   WWW-Authenticate names resource_metadata", wwwAuth);

  // 2. protected resource metadata (RFC 9728), both the advertised URL and the path-inserted one
  const prm = await (await fetch(prmUrl!)).json();
  must(prm.resource === RESOURCE, "2. PRM resource = the URL the user typed", prm.resource);
  const prmPath = await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
  check(prmPath.ok, "   PRM at /.well-known/oauth-protected-resource/mcp", String(prmPath.status));
  const issuer = prm.authorization_servers?.[0];
  must(issuer, "   authorization_servers[0]", issuer);

  // 3. authorization server metadata (RFC 8414)
  const asm = await (await fetch(`${issuer}/.well-known/oauth-authorization-server`)).json();
  must(asm.issuer === issuer, "3. AS metadata issuer matches exactly", asm.issuer);
  must(asm.code_challenge_methods_supported?.includes("S256"), "   S256 advertised");
  must(asm.registration_endpoint, "   registration_endpoint", asm.registration_endpoint);
  check(asm.authorization_response_iss_parameter_supported === true, "   authorization_response_iss_parameter_supported");
  check(asm.token_endpoint_auth_methods_supported?.includes(auth), `   token auth method ${auth} advertised`);
  const oidc = await fetch(`${issuer}/.well-known/openid-configuration`);
  console.log(`  info openid-configuration → ${oidc.status} (not required)`);

  // 4. dynamic client registration (RFC 7591)
  const reg = await fetch(asm.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: c.client_name,
      redirect_uris: [c.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: auth,
      scope: asm.scopes_supported?.join(" "),
    }),
  });
  const client = await reg.json();
  must(reg.status === 201 && client.client_id, "4. DCR → 201 client_id", `${reg.status} ${client.error ?? ""} ${client.error_description ?? ""}`);
  check((auth === "none") === !client.client_secret, "   client_secret only for confidential clients");

  // 5. authorize with PKCE S256, state, scope and resource
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));
  const authz = new URL(asm.authorization_endpoint);
  authz.search = form({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: c.redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    scope: asm.scopes_supported?.join(" "),
    resource: RESOURCE,
  }).toString();
  const page = await fetch(authz, { redirect: "manual" });
  const html = await page.text();
  must(page.status === 200, "5. authorize page → 200", String(page.status));
  const request = /name="request" value="([^"]+)"/.exec(html)?.[1];
  must(request, "   page carries a sign-in request");
  const csp = page.headers.get("content-security-policy") ?? "";
  check(csp.includes(new URL(c.redirect).origin), "   CSP form-action allows the client's origin", csp.match(/form-action[^;]*/)?.[0]);
  console.log(`  info sign-in options on the page: ${[
    html.includes('value="key"') && "secret URL from the app",
    html.includes('value="code"') && "pairing code",
    html.includes('value="demo"') && "reviewer demo",
  ].filter(Boolean).join(", ")}`);

  // 6. reviewer demo sign-in, then consent
  const { email, password } = demoLogin();
  const post = (o: Record<string, string>) =>
    fetch(asm.authorization_endpoint, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form(o) });
  const signedIn = await post({ request: request!, action: "demo", email, password });
  const consentHtml = await signedIn.text();
  must(signedIn.status === 200 && consentHtml.includes('value="allow"'), "6. demo sign-in → consent page", String(signedIn.status));
  const allowed = await post({ request: request!, action: "allow", consent: "yes" });
  const loc = allowed.headers.get("location") ?? "";
  must(allowed.status === 303 && loc.startsWith(c.redirect), "7. Allow → 303 to the client's redirect", `${allowed.status} ${loc.slice(0, 60)}`);
  const back = new URL(loc);
  must(back.searchParams.get("state") === state, "   state returned unchanged");
  must(back.searchParams.get("iss") === asm.issuer, "   iss = issuer (RFC 9207, exact)", back.searchParams.get("iss") ?? "");
  const code = back.searchParams.get("code");
  must(code, "   code present");

  // 7. token exchange, authenticating the way the client registered
  const tokenReq = (o: Record<string, string>) => {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    const body: Record<string, string> = { ...o };
    if (auth === "client_secret_basic") {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`).toString("base64")}`;
    } else {
      body.client_id = client.client_id;
      if (auth === "client_secret_post") body.client_secret = client.client_secret;
    }
    return fetch(asm.token_endpoint, { method: "POST", headers, body: form(body) });
  };
  const tr = await tokenReq({ grant_type: "authorization_code", code: code!, redirect_uri: c.redirect, code_verifier: verifier, resource: RESOURCE });
  const tok = await tr.json();
  must(tr.status === 200 && tok.access_token, "8. token → access + refresh", `${tr.status} ${tok.error ?? ""} ${tok.error_description ?? ""}`);
  check(tok.token_type === "Bearer" && tok.refresh_token && tok.expires_in > 0, "   Bearer, refresh_token, expires_in", `${tok.token_type} ${tok.expires_in}`);

  // 8. MCP with the token
  const init = await mcp(tok.access_token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: `${key}-e2e`, version: "1" } },
  });
  const proto = init.json?.result?.protocolVersion;
  must(init.status === 200 && proto, "9. initialize", `${init.status} ${proto} ${init.json?.result?.serverInfo?.name}/${init.json?.result?.serverInfo?.version}`);
  check(!init.json?.result?.serverInfo?.icons, "   serverInfo has no icons (claude.ai rejects them)");
  const note = await mcp(tok.access_token, { jsonrpc: "2.0", method: "notifications/initialized" }, proto);
  check(note.status === 202 || note.status === 200, "   notifications/initialized accepted", String(note.status));
  const list = await mcp(tok.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }, proto);
  const tools: any[] = list.json?.result?.tools ?? [];
  must(tools.length > 0, "10. tools/list", `${tools.length} tools`);
  const noAnno = tools.filter((t) => ["readOnlyHint", "destructiveHint", "openWorldHint"].some((h) => typeof t.annotations?.[h] !== "boolean"));
  check(!noAnno.length, "    every tool has readOnly/destructive/openWorld hints", noAnno.map((t) => t.name).join(", "));
  const android = tools.filter((t) => /android|health connect/i.test(`${t.description} ${JSON.stringify(t.inputSchema)}`));
  check(!android.length, "    no Android in tool descriptions", android.map((t) => t.name).join(", "));
  const instr = init.json?.result?.instructions ?? "";
  check(!/android|health connect/i.test(instr), "    no Android in server instructions");

  for (const [name, args] of [
    ["health_overview", {}],
    ["get_metric_series", { metric: "steps", granularity: "day" }],
    ["relay_status", {}],
  ] as const) {
    const call = await mcp(tok.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } }, proto);
    const res = call.json?.result;
    const txt = (res?.content ?? []).map((x: any) => x.text ?? "").join(" ");
    const receipt = /#[0-9a-f]{4}\b/.exec(txt)?.[0] ?? "";
    must(call.status === 200 && res && !res.isError, `11. tools/call ${name}`, `${call.status} ${receipt} ${res?.isError ? txt.slice(0, 120) : ""}`);
    check(!txt.includes('"timing"') && !res.structuredContent?.timing, `    ${name}: no timing block`);
  }

  // 9. refresh rotates, the new access token works
  const rr = await tokenReq({ grant_type: "refresh_token", refresh_token: tok.refresh_token, resource: RESOURCE });
  const rt = await rr.json();
  must(rr.status === 200 && rt.access_token && rt.refresh_token !== tok.refresh_token, "12. refresh → new pair", `${rr.status} ${rt.error ?? ""}`);
  const after = await mcp(rt.access_token, { jsonrpc: "2.0", id: 4, method: "tools/list" }, proto);
  check(after.status === 200, "    new access token works", String(after.status));
}

async function favicons() {
  console.log(`\n== icons on ${BASE}`);
  for (const p of ["/favicon.ico", "/favicon.png", "/favicon.svg", "/apple-touch-icon.png"]) {
    const r = await fetch(`${BASE}${p}`);
    const type = r.headers.get("content-type") ?? "";
    const size = (await r.arrayBuffer()).byteLength;
    check(r.ok && /image\//.test(type), `${p}`, `${r.status} ${type} ${size} B`);
  }
}

const which = (flag("--client") ?? "all") as ClientKey | "all";
const keys: ClientKey[] = which === "all" ? ["chatgpt", "claude"] : [which];
for (const k of keys) {
  try {
    await run(k, flag("--auth"));
  } catch (e) {
    if (!(e instanceof Stop)) {
      failures++;
      console.log(`  FAIL ${(e as Error).message}`);
    }
  }
}
if (!argv.includes("--no-icons")) await favicons();
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
