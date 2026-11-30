import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath, URL } from "node:url";
import { promisify } from "node:util";
import { createApi } from "../dist/api.js";
import { openTaskDatabase, TaskStore } from "../dist/task-store.js";

const run = promisify(execFile);
const entryPoint = fileURLToPath(new URL("../dist/backup.js", import.meta.url));

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "codex-backup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "tasks.sqlite");
  const destination = join(directory, "snapshot.sqlite");
  const backup = (args = [destination], path = source) => run(
    process.execPath, [entryPoint, ...args], {
      env: { ...process.env, TASK_DB_PATH: path },
      timeout: 10_000,
    },
  );
  return { backup, directory, source, destination };
}

async function start(path) {
  const server = createApi(path).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/tasks`;
  return {
    close: () => server[Symbol.asyncDispose](),
    list: async () => (await fetch(url)).json(),
    post: (title, key) => fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ title }),
    }),
  };
}

test("backup from a live API preserves tasks, schema version, and idempotency records", async (t) => {
  const { backup, directory, source, destination } = await setup(t);
  const api = await start(source);
  try {
    const task = { id: 1, title: "確認 📋" };
    const first = await api.post(task.title, "saved-key");
    assert.equal(first.status, 201);
    assert.deepEqual(await first.json(), task);

    assert.match((await backup()).stdout, /SQLite backup created/);
    const snapshot = new DatabaseSync(destination, { readOnly: true });
    try {
      assert.equal(snapshot.prepare("PRAGMA user_version").get().user_version, 2);
      assert.equal(snapshot.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      snapshot.close();
    }
    if (process.platform !== "win32") {
      assert.equal((await stat(destination)).mode & 0o777, 0o600);
    }

    const newTaskResponse = await api.post("After snapshot", "new-key");
    assert.equal(newTaskResponse.status, 201);
    await newTaskResponse.json();

    const restored = await start(destination);
    try {
      assert.deepEqual(await restored.list(), { tasks: [task] });
      const replay = await restored.post(task.title, "saved-key");
      assert.equal(replay.status, 201);
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
      assert.deepEqual(await replay.json(), task);
      assert.deepEqual(await restored.list(), { tasks: [task] });
    } finally {
      await restored.close();
    }
    assert.equal((await api.list()).tasks.length, 2);
    assert.equal((await readdir(directory)).some((name) => name.startsWith(".task-backup-")), false);
  } finally {
    await api.close();
  }
});

test("backup includes committed WAL data while the original database is still open", async (t) => {
  const { backup, source, destination } = await setup(t);
  const database = openTaskDatabase(source);
  try {
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA wal_autocheckpoint = 0");
    const task = new TaskStore(database).create("WAL record");

    await backup();
    const snapshot = new DatabaseSync(destination, { readOnly: true });
    try {
      assert.deepEqual(new TaskStore(snapshot).values(), [task]);
    } finally {
      snapshot.close();
    }
    assert.deepEqual(new TaskStore(database).values(), [task]);
  } finally {
    database.close();
  }
});

test("backup refuses existing files, links, and its own source without replacing them", async (t) => {
  const { backup, directory, source, destination } = await setup(t);
  const database = openTaskDatabase(source);
  const original = new TaskStore(database).create("Keep my data");
  database.close();

  await writeFile(destination, "existing");
  await assert.rejects(backup(), /EEXIST/);
  assert.equal(await readFile(destination, "utf8"), "existing");

  const linked = join(directory, "existing-link.sqlite");
  await symlink(destination, linked);
  await assert.rejects(backup([linked]), /EEXIST/);
  assert.equal(await readFile(linked, "utf8"), "existing");

  await assert.rejects(backup([source]), /different from the source/);
  const unchanged = new DatabaseSync(source, { readOnly: true });
  try {
    assert.deepEqual(new TaskStore(unchanged).values(), [original]);
  } finally {
    unchanged.close();
  }
  assert.equal((await readdir(directory)).some((name) => name.startsWith(".task-backup-")), false);
});

test("invalid arguments or databases fail without publishing a partial backup", async (t) => {
  const { backup, directory, source, destination } = await setup(t);
  await assert.rejects(backup([], source), /Usage/);
  await assert.rejects(backup([destination], ""), /TASK_DB_PATH/);
  await assert.rejects(backup([destination], ":memory:"), /TASK_DB_PATH/);
  await assert.rejects(backup([destination], source), /ENOENT/);

  await writeFile(source, "This file is not a database.");
  await assert.rejects(backup());
  assert.equal(await readFile(source, "utf8"), "This file is not a database.");
  assert.deepEqual(await readdir(directory), ["tasks.sqlite"]);
});
