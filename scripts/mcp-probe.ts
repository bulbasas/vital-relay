// End-to-end probe: acts like an AI client against a relay URL.
//   npm run probe -- <mcp_url>                      (URL from the simulator / app)
//   npm run probe -- <mcp_url> --dump out.json      also save every answer, to diff app vs simulator
import { writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = process.argv[2];
const dumpAt = process.argv.indexOf("--dump");
const dump = dumpAt > 0 ? process.argv[dumpAt + 1] : undefined;
const answers: { tool: string; args: Record<string, unknown>; isError: boolean; text: string }[] = [];
if (!url) {
  console.error("usage: npm run probe -- <mcp_url>");
  process.exit(2);
}
const client = new Client({ name: "relay-probe", version: "0.1.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));
const { tools } = await client.listTools();
console.log(`tools (${tools.length}): ${tools.map((t) => t.name).join(", ")}`);

const show = async (name: string, args: Record<string, unknown> = {}) => {
  const t0 = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { type: string; text: string }[]).map((c) => c.text).join("\n");
  answers.push({ tool: name, args, isError: !!r.isError, text });
  const timing = (r.structuredContent as { timing?: unknown } | undefined)?.timing;
  console.log(`\n▶ ${name}(${JSON.stringify(args)}) ${r.isError ? "ERROR " : ""}${Date.now() - t0} ms\n  ${text.length > 400 ? text.slice(0, 400) + ` … (${text.length} chars)` : text}`);
  console.log(`  timing ${JSON.stringify(timing)}`);
  return r;
};

const iso = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10); // local day
const daysAgo = (n: number) => iso(new Date(Date.now() - n * 86_400_000));
const end = daysAgo(0);
const start = daysAgo(50);
const json = (r: Awaited<ReturnType<typeof show>>) => {
  try { return JSON.parse((r.content as { text: string }[])[0].text); } catch { return undefined; }
};

await show("relay_status");
await show("health_overview");
await show("list_available_metrics");
await show("get_metric_series", { metric: "hrv", granularity: "week", start, end });
await show("get_metric_series", { metric: "steps", granularity: "raw", start: daysAgo(1), end });
const workouts = json(await show("list_workouts", { limit: 3 }));
const workoutId = workouts?.workouts?.[0]?.id;
if (workoutId) await show("get_workout", { workout_id: workoutId });
else console.log("\n(no workout to open with get_workout)");
await show("get_sleep", {});
await show("define_metric", { name: "readiness", title: "Readiness", expression: "scale(0.5*z(hrv, 30d) - 0.3*z(resting_heart_rate, 30d) + 0.2*z(sleep_hours, 14d), -2, 2)", unit: "pts", description: "HRV up, resting HR down and good sleep vs your own baseline.", higher_is_better: true });
await show("define_metric", { name: "broken", title: "Broken", expression: "avg(steps)", description: "should fail on the relay" });
await show("list_custom_metrics");
await show("compute_custom_metric", { name: "readiness" });
await show("delete_custom_metric", { name: "probe_missing" });
await show("get_pending_result", { request_id: "r_doesnotexist" });
await client.close();
const called = new Set(answers.map((a) => a.tool));
const missing = tools.map((t) => t.name).filter((n) => !called.has(n));
console.log(`\ncalled ${called.size}/${tools.length} tools${missing.length ? ` — not called: ${missing.join(", ")}` : ""}`);
if (dump) writeFileSync(dump, JSON.stringify(answers, null, 2));
