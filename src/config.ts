const env = process.env;

const int = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? Number(v) : d);

export const config = {
  publicUrl: (env.PUBLIC_URL ?? "http://localhost:8083").replace(/\/+$/, ""),
  port: int(env.PORT, 8083),
  host: env.HOST ?? "0.0.0.0",
  dbPath: env.DB_PATH ?? "./data/relay.sqlite",
  liveTimeoutMs: int(env.LIVE_TIMEOUT_MS, 20_000),
  approvalWaitMs: int(env.APPROVAL_WAIT_MS, 40_000),
  maxResultBytes: int(env.MAX_RESULT_BYTES, 512 * 1024),
  /** The /debug page and API (test stands only): channel overrides, socket stats, a RAM event log. */
  debug: env.DEBUG_UI === "1",
  apns: {
    keyId: env.APNS_KEY_ID ?? "",
    teamId: env.APNS_TEAM_ID ?? "",
    keyPath: env.APNS_KEY_PATH ?? "",
    topic: env.APNS_TOPIC ?? "",
  },
  /** Only behind a reverse proxy that overwrites X-Forwarded-For: "true", or an IP/CIDR list. */
  trustProxy: env.TRUST_PROXY === "true" ? true : env.TRUST_PROXY ? env.TRUST_PROXY.split(",").map((s) => s.trim()) : false,
  oauth: {
    /** The reviewers' demo sign-in: both set, or the demo phone and its form stay off. */
    demoEmail: (env.DEMO_EMAIL ?? "").trim().toLowerCase(),
    /** "scrypt:<salt>:<hash>" (base64url), made by scripts/hash-password.ts */
    demoPasswordHash: env.DEMO_PASSWORD_HASH ?? "",
    /** Shows "confirm with a code in the app" on the sign-in page; on once the apps can approve codes (1.1). */
    pairingUi: env.PAIRING_UI === "1",
    /** The domain check of the ChatGPT plugin portal, served at /.well-known/openai-apps-challenge. */
    openaiChallenge: (env.OPENAI_APPS_CHALLENGE ?? "").trim(),
  },
  version: "0.2.1",
};

export type Config = typeof config;
