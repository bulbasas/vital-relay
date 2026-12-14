import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/db.ts";

test("a database from before push modes opens, gains push_mode = alert and keeps its devices", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-db-"));
  try {
    const path = join(dir, "relay.sqlite");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE devices (id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL, apns_token TEXT, apns_env TEXT, pro_until INTEGER)`);
    old.prepare("INSERT INTO devices (id, secret_hash, created_at, last_seen_at) VALUES ('d1', 'h', 1, 1)").run();
    old.close();

    const store = new Store(path);
    assert.equal(store.getDevice("d1")?.push_mode, "alert");
    store.setPushToken("d1", "ab".repeat(32), "sandbox", "silent");
    store.touchDevice("d1");
    const d = store.getDevice("d1");
    assert.equal(d?.push_mode, "silent");
    assert.ok(d && d.last_seen_at > 1);
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
