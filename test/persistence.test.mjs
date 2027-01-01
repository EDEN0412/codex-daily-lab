import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApi } from "../dist/api.js";
import { openTaskDatabase, TaskStore } from "../dist/task-store.js";

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "codex-task-db-"));
  const path = join(directory, "tasks.sqlite");
  const servers = new Set();
  t.after(async () => {
    for (const server of servers) {
      await server[Symbol.asyncDispose]();
    }
    await rm(directory, { recursive: true, force: true });
  });

  async function start() {
    const server = createApi(path).listen(0, "127.0.0.1");
    servers.add(server);
    await once(server, "listening");
    const url = `http://127.0.0.1:${server.address().port}/tasks`;
    return {
      url,
      async close() {
        await server[Symbol.asyncDispose]();
        servers.delete(server);
      },
      list: async () => (await fetch(url)).json(),
      post: (endpoint, body, key) => fetch(url + endpoint, {
        method: "POST",
        headers: {
          "Content-Type": endpoint === "/import" ? "application/x-ndjson" : "application/json",
          "Idempotency-Key": key,
        },
        body: endpoint === "/import" ? body : JSON.stringify(body),
      }),
    };
  }
  return { path, start };
}

test("the page and matching count share a snapshot when another connection edits a title", async (t) => {
  const { path } = await setup(t);
  const reader = openTaskDatabase(path);
  const writer = openTaskDatabase(path);
  t.after(() => {
    reader.close();
    writer.close();
  });
  reader.exec("PRAGMA journal_mode = WAL");
  const changes = new TaskStore(writer);
  changes.createBatch(["Match A", "Match B"]);

  class StoreWithConcurrentEdit extends TaskStore {
    page(options) {
      changes.update(2, "Different title");
      return super.page(options);
    }
  }

  const store = new StoreWithConcurrentEdit(reader);
  const options = { from: 1, order: "asc", term: "match", limit: 10 };
  const initial = store.pageWithTotal(options);
  assert.equal(initial.total, 2);
  assert.deepEqual(initial.tasks.map(({ id }) => id), [1, 2]);
  const next = store.pageWithTotal(options);
  assert.equal(next.total, 1);
  assert.deepEqual(next.tasks.map(({ id }) => id), [1]);
  assert.equal(reader.isTransaction, false);
});

test("file storage retains tasks and all idempotency scopes after restarting the API", async (t) => {
  const { start } = await setup(t);
  const api = await start();
  const title = "確認 📋\u0000\ud800";
  const operations = [
    ["", { title }, { id: 1, title }],
    ["/batch", { tasks: [{ title: "Batch" }] }, { tasks: [{ id: 2, title: "Batch" }] }],
    ["/import", '{"title":"Imported"}\n', { tasks: [{ id: 3, title: "Imported" }] }],
  ];
  const expiresByEndpoint = new Map();
  for (const [endpoint, body, expected] of operations) {
    const response = await api.post(endpoint, body, "shared-key");
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("idempotency-replayed"), "false");
    const expires = response.headers.get("idempotency-expires-at");
    assert.equal(new Date(expires).toISOString(), expires);
    expiresByEndpoint.set(endpoint, expires);
    assert.deepEqual(await response.json(), expected);
  }
  await api.close();

  const restarted = await start();
  for (const [endpoint, body, expected] of operations) {
    const response = await restarted.post(endpoint, body, "shared-key");
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("idempotency-replayed"), "true");
    assert.equal(response.headers.get("idempotency-expires-at"), expiresByEndpoint.get(endpoint));
    assert.deepEqual(await response.json(), expected);
  }

  const next = await restarted.post("", { title: "Next" }, "new-key");
  assert.deepEqual(await next.json(), { id: 4, title: "Next" });
  assert.deepEqual(await restarted.list(), {
    tasks: [{ id: 1, title }, { id: 2, title: "Batch" }, { id: 3, title: "Imported" }, { id: 4, title: "Next" }],
  });
});

test("two API instances sharing a SQLite file cannot register the same key twice", async (t) => {
  const { start } = await setup(t);
  const first = await start();
  const second = await start();
  const responses = await Promise.all([
    first.post("", { title: "Shared task" }, "once"),
    second.post("", { title: "Shared task" }, "once"),
  ]);
  assert.deepEqual(responses.map((r) => r.headers.get("idempotency-replayed")).sort(), ["false", "true"]);
  for (const response of responses) {
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { id: 1, title: "Shared task" });
  }
  assert.deepEqual(await second.list(), { tasks: [{ id: 1, title: "Shared task" }] });
});

test("failed idempotency persistence rolls back every task in a batch", async (t) => {
  const { path, start } = await setup(t);
  const api = await start();
  const database = new DatabaseSync(path);
  try {
    database.exec(`
      CREATE TRIGGER reject_idempotency_write BEFORE INSERT ON task_idempotency
      BEGIN SELECT RAISE(ABORT, 'test write failure'); END;
    `);
    const body = { tasks: [{ title: "First" }, { title: "Second" }] };
    const failed = await api.post("/batch", body, "retry");
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), { error: "Internal server error" });
    assert.deepEqual(await api.list(), { tasks: [] });

    database.exec("DROP TRIGGER reject_idempotency_write");
    const retry = await api.post("/batch", body, "retry");
    assert.equal(retry.status, 201);
    assert.deepEqual(await retry.json(), { tasks: [{ id: 1, title: "First" }, { id: 2, title: "Second" }] });
  } finally {
    database.close();
  }
});

test("updates and deletions survive reopening the database without reusing IDs", async (t) => {
  const { start } = await setup(t);
  const api = await start();
  assert.equal((await api.post("", { title: "Original" }, "first")).status, 201);
  assert.equal((await api.post("", { title: "Remove" }, "second")).status, 201);
  const update = await fetch(api.url + "/1", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: '{"title":"Updated"}',
  });
  assert.equal(update.status, 200);
  assert.deepEqual(await update.json(), { id: 1, title: "Updated" });
  assert.equal((await fetch(api.url + "/2", { method: "DELETE" })).status, 204);
  await api.close();

  const restarted = await start();
  assert.deepEqual(await restarted.list(), { tasks: [{ id: 1, title: "Updated" }] });
  const missing = await fetch(restarted.url + "/2");
  assert.equal(missing.status, 404);
  await missing.json();
  const next = await restarted.post("", { title: "Next" }, "third");
  assert.deepEqual(await next.json(), { id: 3, title: "Next" });
});

test("conditional update and deletion across API instances cannot both succeed", async (t) => {
  const { start } = await setup(t);
  const first = await start();
  const second = await start();
  const created = await first.post("", { title: "Original" }, "original");
  assert.equal(created.status, 201);
  await created.json();
  const firstUrl = first.url + "/1";
  const secondUrl = second.url + "/1";
  const read = await fetch(firstUrl);
  const etag = read.headers.get("etag");
  assert.ok(etag);
  await read.json();

  const [patch, remove] = await Promise.all([
    fetch(firstUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "If-Match": etag },
      body: '{"title":"Updated"}',
    }),
    fetch(secondUrl, { method: "DELETE", headers: { "If-Match": etag } }),
  ]);
  if (patch.status === 200) {
    assert.equal(remove.status, 412);
    assert.deepEqual(await second.list(), { tasks: [{ id: 1, title: "Updated" }] });
  } else {
    assert.equal(patch.status, 404);
    assert.equal(remove.status, 204);
    assert.deepEqual(await first.list(), { tasks: [] });
  }
  await patch.text();
  await remove.text();
});

test("a held SQLite write lock returns a retryable response and the same update can succeed later", async (t) => {
  const { path, start } = await setup(t);
  const api = await start();
  const created = await api.post("", { title: "Original" }, "original");
  assert.equal(created.status, 201);
  await created.json();
  const url = api.url + "/1";
  const read = await fetch(url);
  const etag = read.headers.get("etag");
  assert.ok(etag);
  await read.json();
  const options = {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "If-Match": etag },
    body: '{"title":"Updated"}',
  };

  const locker = new DatabaseSync(path);
  try {
    locker.exec("BEGIN IMMEDIATE");
    const unavailable = await fetch(url, options);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get("retry-after"), "1");
    assert.deepEqual(await unavailable.json(), { error: "Task storage is busy" });
    assert.deepEqual(await api.list(), { tasks: [{ id: 1, title: "Original" }] });
  } finally {
    locker.close();
  }

  const retry = await fetch(url, options);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { id: 1, title: "Updated" });
});

test("batch and NDJSON idempotency replay and recovery work across instances during write contention", async (t) => {
  const { path, start } = await setup(t);
  const first = await start();
  const second = await start();
  const key = "same-key";

  for (const [endpoint, body, changedBody, pendingBody, expectedTasks] of [
    ["/batch", { tasks: [{ title: "Batch" }] }, { tasks: [{ title: "Changed batch" }] },
      { tasks: [{ title: "Next batch" }] }, [{ id: 1, title: "Batch" }]],
    ["/import", '{"title":"Import"}\n', '{"title":"Changed import"}\n',
      '{"title":"Next import"}\n', [{ id: 3, title: "Import" }]],
  ]) {
    const initial = await first.post(endpoint, body, key);
    assert.equal(initial.status, 201);
    assert.equal(initial.headers.get("idempotency-replayed"), "false");
    assert.deepEqual(await initial.json(), { tasks: expectedTasks });

    const locker = new DatabaseSync(path);
    try {
      locker.exec("BEGIN IMMEDIATE");
      const replay = await second.post(endpoint, body, key);
      assert.equal(replay.status, 201);
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
      assert.deepEqual(await replay.json(), { tasks: expectedTasks });

      const conflict = await second.post(endpoint, changedBody, key);
      assert.equal(conflict.status, 409);
      await conflict.json();

      const busy = await second.post(endpoint, pendingBody, "pending");
      assert.equal(busy.status, 503);
      assert.equal(busy.headers.get("retry-after"), "1");
      await busy.json();
    } finally {
      locker.close();
    }

    const results = await Promise.all([
      first.post(endpoint, pendingBody, "pending"),
      second.post(endpoint, pendingBody, "pending"),
    ]);
    assert.deepEqual(results.map((result) => result.headers.get("idempotency-replayed")).sort(), ["false", "true"]);
    for (const response of results) {
      assert.equal(response.status, 201);
      assert.equal((await response.json()).tasks[0].id, expectedTasks[0].id + 1);
    }
  }
  assert.deepEqual((await second.list()).tasks.map(({ title }) => title), ["Batch", "Next batch", "Import", "Next import"]);
});

test("expired keys create one new task when reused concurrently across API instances", async (t) => {
  const { path, start } = await setup(t);
  const first = await start();
  const second = await start();
  const initial = await first.post("", { title: "Original" }, "shared");
  assert.equal(initial.status, 201);
  assert.deepEqual(await initial.json(), { id: 1, title: "Original" });
  const database = new DatabaseSync(path);
  try {
    database.prepare("UPDATE task_idempotency SET expires_at = 0 WHERE scope = ? AND key = ?").run("single", "shared");
  } finally {
    database.close();
  }

  const results = await Promise.all([
    first.post("", { title: "New task" }, "shared"),
    second.post("", { title: "New task" }, "shared"),
  ]);
  assert.deepEqual(results.map((result) => result.headers.get("idempotency-replayed")).sort(), ["false", "true"]);
  const expires = results[0].headers.get("idempotency-expires-at");
  assert.ok(Date.parse(expires) > Date.now());
  for (const result of results) {
    assert.equal(result.status, 201);
    assert.equal(result.headers.get("idempotency-expires-at"), expires);
    assert.deepEqual(await result.json(), { id: 2, title: "New task" });
  }
  assert.deepEqual(await second.list(), { tasks: [{ id: 1, title: "Original" }, { id: 2, title: "New task" }] });
});

test("idempotency capacity reports when a slot may reopen and still permits another registration scope", async (t) => {
  const { path, start } = await setup(t);
  const api = await start();
  const expires = Date.now() + 60_000;
  const database = new DatabaseSync(path);
  try {
    database.prepare(`
      WITH RECURSIVE keys(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM keys WHERE id < 1000)
      INSERT INTO task_idempotency
      SELECT 'single', 'seed-' || id, '""', '{}', ? FROM keys
    `).run(expires);
  } finally {
    database.close();
  }
  const saturated = await api.post("", { title: "Blocked" }, "new-key");
  assert.equal(saturated.status, 503);
  const delay = Number(saturated.headers.get("retry-after"));
  assert.ok(delay > 0 && delay <= 60);
  assert.deepEqual(await saturated.json(), { error: "Idempotency-Key capacity reached" });

  const batch = await api.post("/batch", { tasks: [{ title: "Allowed" }] }, "new-key");
  assert.equal(batch.status, 201);
  assert.deepEqual(await batch.json(), { tasks: [{ id: 1, title: "Allowed" }] });
});
