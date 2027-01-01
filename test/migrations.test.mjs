import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { promisify } from "node:util";
import { createApi } from "../dist/api.js";
import { openTaskDatabase } from "../dist/task-store.js";

const legacySchema = `
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title_json TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS task_idempotency (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    response_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (scope, key)
  ) STRICT;
`;

async function databasePath(t) {
  const directory = await mkdtemp(join(tmpdir(), "codex-migration-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "tasks.sqlite");
}

function inspect(path, work) {
  const database = new DatabaseSync(path);
  try {
    return work(database);
  } finally {
    database.close();
  }
}

function version(database) {
  return database.prepare("PRAGMA user_version").get().user_version;
}

test("fresh databases migrate to version 3 and repeated startups are safe", async (t) => {
  const path = await databasePath(t);
  for (let i = 0; i < 2; i++) {
    const database = openTaskDatabase(path);
    try {
      assert.equal(version(database), 3);
      const indexes = database.prepare("PRAGMA index_list(task_idempotency)").all();
      assert.ok(indexes.some((index) => index.name === "task_idempotency_expires_at_idx"));
      const plan = database.prepare(
        "EXPLAIN QUERY PLAN DELETE FROM task_idempotency WHERE expires_at <= ?",
      ).all(Date.now());
      assert.ok(plan.some((step) => step.detail.includes("task_idempotency_expires_at_idx")));
      const capacityPlan = database.prepare(
        "EXPLAIN QUERY PLAN SELECT expires_at FROM task_idempotency WHERE scope = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1 OFFSET ?",
      ).all("single", Date.now(), 999);
      assert.ok(capacityPlan.some((step) => step.detail.includes("COVERING INDEX task_idempotency_scope_expires_at_idx")));
    } finally {
      database.close();
    }
  }
});

test("concurrent processes initialise the same new database successfully", { timeout: 10_000 }, async (t) => {
  const path = await databasePath(t);
  const moduleUrl = new URL("../dist/task-store.js", import.meta.url).href;
  const script = `
    const { openTaskDatabase } = await import(process.argv[1]);
    const database = openTaskDatabase(process.argv[2]);
    database.close();
  `;
  const run = promisify(execFile);
  await Promise.all([
    run(process.execPath, ["--input-type=module", "--eval", script, moduleUrl, path], { timeout: 8_000 }),
    run(process.execPath, ["--input-type=module", "--eval", script, moduleUrl, path], { timeout: 8_000 }),
  ]);
  inspect(path, (database) => assert.equal(version(database), 3));
});

test("unversioned databases retain task IDs and live idempotency keys during migration", async (t) => {
  const path = await databasePath(t);
  const legacyTask = { id: 7, title: "既存のタスク 📋" };
  inspect(path, (database) => {
    database.exec(legacySchema);
    assert.equal(version(database), 0);
    database.prepare("INSERT INTO tasks (id, title_json) VALUES (?, ?)").run(
      legacyTask.id, JSON.stringify(legacyTask.title),
    );
    database.prepare(
      "INSERT INTO task_idempotency VALUES (?, ?, ?, ?, ?)",
    ).run("single", "legacy-key", JSON.stringify(legacyTask.title), JSON.stringify(legacyTask), Date.now() + 600_000);
  });

  const server = createApi(path).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${server.address().port}/tasks`;
    const retry = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "legacy-key" },
      body: JSON.stringify({ title: legacyTask.title }),
    });
    assert.equal(retry.status, 201);
    assert.equal(retry.headers.get("idempotency-replayed"), "true");
    assert.deepEqual(await retry.json(), legacyTask);

    const next = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"title":"New task"}',
    });
    assert.equal(next.status, 201);
    const newTask = { id: 8, title: "New task" };
    assert.deepEqual(await next.json(), newTask);
    assert.deepEqual(await (await fetch(url)).json(), { tasks: [legacyTask, newTask] });
  } finally {
    await server[Symbol.asyncDispose]();
  }
  inspect(path, (database) => assert.equal(version(database), 3));
});

test("version 1 databases apply the remaining migrations", async (t) => {
  const path = await databasePath(t);
  inspect(path, (database) => {
    database.exec(legacySchema);
    database.exec("PRAGMA user_version = 1");
  });
  const database = openTaskDatabase(path);
  try {
    assert.equal(version(database), 3);
    assert.ok(database.prepare(
      "SELECT name FROM sqlite_schema WHERE name = 'task_idempotency_expires_at_idx'",
    ).get());
  } finally {
    database.close();
  }
});

test("an incompatible legacy table is rejected without changing its data or version", async (t) => {
  const path = await databasePath(t);
  inspect(path, (database) => {
    database.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, name TEXT)");
    database.exec("INSERT INTO tasks VALUES (1, 'keep me')");
  });
  assert.throws(() => openTaskDatabase(path), /incompatible SQLite table: tasks/);
  inspect(path, (database) => {
    assert.equal(version(database), 0);
    assert.equal(database.prepare("SELECT name FROM tasks WHERE id = 1").get().name, "keep me");
    assert.equal(database.prepare("SELECT name FROM sqlite_schema WHERE name = 'task_idempotency'").get(), undefined);
  });
});

test("a later migration failure rolls back previously applied schema changes and version updates", async (t) => {
  const path = await databasePath(t);
  inspect(path, (database) => {
    database.exec("CREATE TABLE unrelated (expires_at INTEGER)");
    database.exec("CREATE INDEX task_idempotency_expires_at_idx ON unrelated (expires_at)");
  });
  assert.throws(() => openTaskDatabase(path), /already exists/);
  inspect(path, (database) => {
    assert.equal(version(database), 0);
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    assert.deepEqual(tables.map((row) => row.name), ["unrelated"]);
  });
});

test("newer schema versions are rejected without modifying existing tables", async (t) => {
  const path = await databasePath(t);
  inspect(path, (database) => {
    database.exec("CREATE TABLE future_tasks (title TEXT)");
    database.exec("INSERT INTO future_tasks VALUES ('keep me')");
    database.exec("PRAGMA user_version = 99");
  });
  assert.throws(() => openTaskDatabase(path), /version 99 is newer than supported version 3/);
  inspect(path, (database) => {
    assert.equal(version(database), 99);
    assert.equal(database.prepare("SELECT title FROM future_tasks").get().title, "keep me");
    assert.equal(database.prepare("SELECT name FROM sqlite_schema WHERE name = 'tasks'").get(), undefined);
  });
});
