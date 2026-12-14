// Relay debug page. Talks only to this relay: GET /debug/api/state every second, POST /debug/api/call on demand.
// Everything is rendered with textContent — event details come from the phone and must never become HTML.
"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = "relay-debug-secret";
  let secret = "";
  let polling = false;
  let busy = false;

  const localDay = (d = new Date()) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const PRESETS = {
    health_overview: ["health_overview", {}],
    get_sleep: ["get_sleep", {}],
    steps: ["get_metric_series", { metric: "steps", granularity: "day" }],
    relay_status: ["relay_status", {}],
  };
  const DEFAULT_ARGS = {
    get_metric_series: { metric: "steps", granularity: "day" },
    list_workouts: { limit: 5 },
    get_workout: { workout_id: "" },
    define_metric: { name: "debug_metric", title: "Debug", expression: "avg(steps, 7d)", description: "Created from the debug page." },
    compute_custom_metric: { name: "debug_metric" },
    delete_custom_metric: { name: "debug_metric" },
    get_pending_result: { request_id: "" },
    health_overview: { date: localDay() },
  };

  /** Accepts a full MCP URL, "Bearer rly_…" or the bare token. */
  function parseSecret(s) {
    const m = String(s).match(/rly_[A-Za-z0-9_-]+/);
    return m ? m[0] : "";
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${secret}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
    return data;
  }

  const ago = (ms) => {
    if (ms === null || ms === undefined) return "никогда";
    if (ms < 1000) return `${ms} мс`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} с`;
    return `${Math.floor(ms / 60_000)} мин ${Math.round((ms % 60_000) / 1000)} с`;
  };
  const clock = (t) => {
    const d = new Date(t);
    return d.toLocaleTimeString("ru-RU", { hour12: false }) + "." + String(d.getMilliseconds()).padStart(3, "0");
  };
  const el = (tag, text, cls) => {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  };
  function fillDl(dl, rows) {
    dl.replaceChildren();
    for (const [k, v, cls] of rows) {
      dl.append(el("dt", k), el("dd", v, cls));
    }
  }

  // ── state ─────────────────────────────────────────────────────────────────
  function render(s) {
    $("updated").textContent = `· обновлено ${clock(s.now)}`;
    const mode = s.status?.mode ?? "?";
    $("mode").textContent = mode;
    $("mode").className = `badge ${mode}`;
    $("mode-note").textContent = `${s.connection.label}${s.connection.client_name ? ` (${s.connection.client_name})` : ""} · устройство ${s.device.id}`;

    const k = s.socket;
    const pongCls = k.last_pong_ms_ago === null || k.last_pong_ms_ago === undefined ? "warn" : k.last_pong_ms_ago <= s.relay.ping_every_ms + 1500 ? "good" : "bad";
    fillDl($("socket"), k.open
      ? [
          ["сокет", k.live ? "открыт, live" : "открыт, но молчит — не live", k.live ? "good" : "bad"],
          ["слышно", `${ago(k.heard_ms_ago)} назад`, k.heard_ms_ago <= s.relay.live_within_ms ? "good" : "bad"],
          ["последний pong", k.last_pong_ms_ago == null ? "не было" : `${ago(k.last_pong_ms_ago)} назад`, pongCls],
          ["ping телефона", k.last_phone_ping_ms_ago == null ? "не было" : `${ago(k.last_phone_ping_ms_ago)} назад`],
          ["pong / ping", `${k.pongs} / ${k.phone_pings}`],
          ["открыт", ago(k.open_for_ms)],
        ]
      : [["сокет", "нет", "bad"]]);
    const seenAgo = s.now - Date.parse(s.status?.phone_last_seen ?? 0);
    fillDl($("push"), [
      ["push-токен", s.device.push_token ? `есть (${s.device.apns_env})` : "нет", s.device.push_token ? "good" : "bad"],
      ["режим push", s.device.push_mode],
      ["APNs на relay", s.device.can_push ? "да" : "нет", s.device.can_push ? "good" : "warn"],
      ["телефон виден", `${ago(seenAgo)} назад`],
      ["TTL запроса", ago(s.relay.request_ttl_ms)],
    ]);

    const v = $("pong-verdict");
    if (!k.open) v.textContent = "";
    else if (k.pongs > 0) {
      v.textContent = "✓ Телефон отвечает на ping сервера: live-статус надёжен.";
      v.className = "verdict good";
    } else if (k.open_for_ms > s.relay.ping_every_ms * 2.5) {
      v.textContent = "✗ pong нет: телефон шлёт только свои ping. Окно live 15 с короче его интервала — live будет «мигать».";
      v.className = "verdict bad";
    } else {
      v.textContent = "… ждём первый ping сервера (раз в 10 с)";
      v.className = "verdict muted";
    }

    renderPending(s);
    renderEvents(s);
    if ($("tool").options.length === 0) {
      for (const t of s.tools) $("tool").append(new Option(t, t));
      pickTool("health_overview");
    }
  }

  function renderPending(s) {
    const body = $("pending").tBodies[0];
    body.replaceChildren();
    $("pending-empty").hidden = s.pending.length > 0;
    for (const p of s.pending) {
      const tr = document.createElement("tr");
      tr.append(
        el("td", p.id),
        el("td", `${p.tool} · ${p.summary}`),
        el("td", p.via === "live" ? "live" : `push ${p.push ?? ""}`),
        el("td", `возраст ${ago(p.age_ms)}`),
        el("td", p.answered ? (p.answer_ok ? "ответ готов" : "ответ: ошибка") : `истечёт через ${ago(p.expires_in_ms)}`, p.answered ? "good" : ""),
      );
      const td = document.createElement("td");
      const b = el("button", "Забрать");
      b.type = "button";
      b.addEventListener("click", () => send("get_pending_result", { request_id: p.id }, "auto"));
      td.append(b);
      tr.append(td);
      body.append(tr);
    }
  }

  function renderEvents(s) {
    const body = $("events").tBodies[0];
    body.replaceChildren();
    for (const e of [...s.events].reverse()) {
      const { t, kind, request, ...rest } = e;
      const details = Object.entries(rest)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
        .join("  ");
      const tr = document.createElement("tr");
      tr.append(el("td", clock(t)), el("td", kind, `kind-${kind}`), el("td", request ?? ""), el("td", details));
      body.append(tr);
    }
  }

  async function poll() {
    if (!secret || busy) return;
    busy = true;
    try {
      render(await api("/debug/api/state"));
    } catch (e) {
      $("updated").textContent = `· ошибка: ${e.message}`;
      if (e.status === 401) disconnect();
    } finally {
      busy = false;
    }
  }

  // ── asking ────────────────────────────────────────────────────────────────
  function pickTool(name, args) {
    $("tool").value = name;
    $("args").value = JSON.stringify(args ?? DEFAULT_ARGS[name] ?? {}, null, 0);
  }

  async function send(tool, args, channel) {
    const button = $("send");
    button.disabled = true;
    const started = Date.now();
    const tick = setInterval(() => ($("waiting").textContent = `ждём… ${ago(Date.now() - started)}`), 200);
    try {
      const r = await api("/debug/api/call", { tool, args, channel });
      showResult(r);
    } catch (e) {
      showResult({ tool, channel, elapsed_ms: Date.now() - started, error: e.message });
    } finally {
      clearInterval(tick);
      $("waiting").textContent = "";
      button.disabled = false;
      poll();
    }
  }

  function showResult(r) {
    $("result-panel").hidden = false;
    const res = r.result;
    $("result-meta").textContent = `· ${r.tool} · канал ${r.channel} · ${ago(r.elapsed_ms)}${res?.isError ? " · isError" : ""}`;
    const timing = res?.structuredContent?.timing;
    const table = $("timing");
    table.replaceChildren();
    for (const [k, v] of Object.entries(timing ?? {})) {
      const tr = document.createElement("tr");
      tr.append(el("td", k), el("td", typeof v === "number" && k.endsWith("_ms") ? `${v} мс` : String(v)));
      table.append(tr);
    }
    if (r.error) {
      $("result-text").textContent = `Ошибка: ${r.error}`;
      return;
    }
    // the last text item is the timing; show the answer itself, pretty-printed when it is JSON
    const texts = (res?.content ?? []).map((c) => c.text).filter((t) => !t.startsWith('{"timing"'));
    $("result-text").textContent = texts
      .map((t) => {
        try {
          return JSON.stringify(JSON.parse(t), null, 2);
        } catch {
          return t;
        }
      })
      .join("\n\n");
  }

  // ── wiring ────────────────────────────────────────────────────────────────
  function connect(s) {
    secret = parseSecret(s);
    if (!secret) return;
    try {
      sessionStorage.setItem(KEY, secret);
    } catch {
      /* private mode: keep it in memory only */
    }
    $("secret").value = "";
    $("app").hidden = false;
    poll();
    if (!polling) {
      polling = true;
      setInterval(poll, 1000);
    }
  }

  function disconnect() {
    secret = "";
    try {
      sessionStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
    $("app").hidden = true;
  }

  document.addEventListener("DOMContentLoaded", () => {
    $("auth").addEventListener("submit", (e) => {
      e.preventDefault();
      connect($("secret").value);
    });
    $("forget").addEventListener("click", disconnect);
    $("tool").addEventListener("change", () => pickTool($("tool").value));
    for (const b of document.querySelectorAll("[data-preset]")) {
      b.addEventListener("click", () => {
        const [tool, args] = PRESETS[b.dataset.preset];
        pickTool(tool, args);
      });
    }
    $("send").addEventListener("click", () => {
      let args;
      try {
        args = JSON.parse($("args").value || "{}");
      } catch {
        showResult({ tool: $("tool").value, channel: "-", elapsed_ms: 0, error: "Аргументы — не JSON." });
        return;
      }
      const channel = document.querySelector('input[name="channel"]:checked').value;
      send($("tool").value, args, channel);
    });
    let saved = "";
    try {
      saved = sessionStorage.getItem(KEY) || "";
    } catch {
      /* ignore */
    }
    if (saved) connect(saved);
  });
})();
