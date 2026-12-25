import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApi } from "../dist/api.js";

test("readiness reports SQLite read failures and recovers without restarting the API", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "codex-readiness-"));
  const path = join(dir, "tasks.sqlite");
  const server = createApi(path).listen(0, "127.0.0.1");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    await rm(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const database = new DatabaseSync(path);
  t.after(() => database.close());

  const initial = await fetch(url + "/ready");
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get("cache-control"), "no-store");
  assert.deepEqual(await initial.json(), { status: "ready" });

  database.exec("ALTER TABLE tasks RENAME TO temporarily_unavailable");
  const unavailable = await fetch(url + "/ready");
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.ok(unavailable.headers.has("x-request-id"));
  assert.deepEqual(await unavailable.json(), { status: "unavailable" });

  const head = await fetch(url + "/ready", { method: "HEAD" });
  assert.equal(head.status, 503);
  assert.equal(head.headers.get("cache-control"), "no-store");
  assert.equal(await head.text(), "");

  const health = await fetch(url + "/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const unsupported = await fetch(url + "/ready", { method: "POST" });
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.get("allow"), "GET, HEAD");
  assert.deepEqual(await unsupported.json(), { error: "Method not allowed" });

  database.exec("ALTER TABLE temporarily_unavailable RENAME TO tasks");
  const recovered = await fetch(url + "/ready");
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { status: "ready" });
});
