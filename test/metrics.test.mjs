import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApi } from "../dist/api.js";

async function start(t, databasePath) {
  const server = createApi(databasePath).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test("metrics start at zero and exclude GET, HEAD, and rejected metrics requests", async (t) => {
  const { url } = await start(t);
  const head = await fetch(url + "/metrics", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("cache-control"), "no-store");
  assert.equal(await head.text(), "");

  const rejected = await fetch(url + "/metrics", { method: "POST" });
  assert.equal(rejected.status, 405);
  assert.equal(rejected.headers.get("allow"), "GET, HEAD");
  assert.deepEqual(await rejected.json(), { error: "Method not allowed" });

  const expected = {
    requests: { completed: 0, aborted: 0, clientErrors: 0, serverErrors: 0, errorRate: 0 },
    responseTimeMs: { average: 0, max: 0 },
  };
  for (const path of ["/metrics", "/metrics?poll=2"]) {
    const response = await fetch(url + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), expected);
  }
});

test("metrics count completed requests by status and report response times", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-metrics-"));
  const databasePath = join(directory, "tasks.sqlite");
  const { url } = await start(t, databasePath);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`
      CREATE TRIGGER reject_task BEFORE INSERT ON tasks
      BEGIN SELECT RAISE(ABORT, 'test write failure'); END;
    `);
  } finally {
    database.close();
  }

  const health = await fetch(url + "/health");
  assert.equal(health.status, 200);
  await health.text();
  const missing = await fetch(url + "/missing?test=123");
  assert.equal(missing.status, 404);
  await missing.text();
  const failed = await fetch(url + "/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"title":"Cannot save"}',
  });
  assert.equal(failed.status, 500);
  await failed.text();

  const snapshot = await (await fetch(url + "/metrics")).json();
  assert.deepEqual(snapshot.requests, {
    completed: 3, aborted: 0, clientErrors: 1, serverErrors: 1, errorRate: 2 / 3,
  });
  const { average, max } = snapshot.responseTimeMs;
  assert.ok(Number.isFinite(average) && average > 0);
  assert.ok(Number.isFinite(max) && max >= average);
});

test("metrics count an interrupted request separately from completed responses", { timeout: 5000 }, async (t) => {
  const { server, url } = await start(t);
  const pending = once(server, "request");
  const client = request(url + "/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": "200" },
  });
  client.on("error", () => {});
  t.after(() => client.destroy());
  client.write('{"title":');

  const [, response] = await pending;
  const closed = once(response, "close");
  client.destroy();
  await closed;

  const snapshot = await (await fetch(url + "/metrics")).json();
  assert.deepEqual(snapshot, {
    requests: { completed: 0, aborted: 1, clientErrors: 0, serverErrors: 0, errorRate: 0 },
    responseTimeMs: { average: 0, max: 0 },
  });
});
