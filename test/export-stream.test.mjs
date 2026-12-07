import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApi } from "../dist/api.js";
import { openTaskDatabase, TaskStore } from "../dist/task-store.js";

test("an NDJSON download emits all rows across database batches in ID order", async (t) => {
  const server = createApi().listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const expected = [];
  for (let batch = 0; batch < 5; batch++) {
    const tasks = Array.from({ length: 45 }, (_, index) => ({ title: `確認 ${batch}-${index}` }));
    const created = await fetch(url + "/tasks/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tasks }),
    });
    assert.equal(created.status, 201);
    expected.push(...(await created.json()).tasks);
  }

  const exported = await fetch(url + "/tasks/export");
  assert.equal(exported.status, 200);
  const lines = (await exported.text()).split("\n");
  assert.equal(lines.pop(), "");
  assert.equal(expected.length, 225);
  assert.deepEqual(lines.map((line) => JSON.parse(line)), expected);
});

test("an active export holds no read lock between batches and excludes later inserts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-export-"));
  const path = join(directory, "tasks.sqlite");
  const readDatabase = openTaskDatabase(path);
  const writeDatabase = openTaskDatabase(path);
  t.after(async () => {
    writeDatabase.close();
    readDatabase.close();
    await rm(directory, { recursive: true, force: true });
  });
  // A busy reader in rollback journal mode would cause the insert to fail.
  writeDatabase.exec("PRAGMA busy_timeout = 0");
  assert.equal(writeDatabase.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
  const reader = new TaskStore(readDatabase);
  const writer = new TaskStore(writeDatabase);
  const original = writer.createBatch(Array.from({ length: 225 }, (_, index) => `Task ${index}`));

  const active = reader.exportSnapshot()[Symbol.iterator]();
  assert.deepEqual(active.next(), { value: original[0], done: false });
  const late = writer.create("Added during export");
  assert.deepEqual(Array.from({ [Symbol.iterator]: () => active }), original.slice(1));
  assert.deepEqual([...reader.exportSnapshot()], [...original, late]);
});
