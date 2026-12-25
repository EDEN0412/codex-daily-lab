import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { createApi } from "../dist/api.js";
import { openTaskDatabase, TaskStore } from "../dist/task-store.js";

async function rawExport(url, acceptEncoding, method = "GET", query = "") {
  const headers = acceptEncoding === undefined ? {} : { "Accept-Encoding": acceptEncoding };
  const client = request(url + "/tasks/export" + query, { headers, method });
  const pending = once(client, "response");
  client.end();
  const [response] = await pending;
  const chunks = [];
  for await (const chunk of response) {
    chunks.push(chunk);
  }
  return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) };
}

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

  const plain = await rawExport(url);
  const gzip = await rawExport(url, "gzip");
  assert.equal(plain.status, 200);
  assert.equal(gzip.status, 200);
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(gzip.headers["content-encoding"], "gzip");
  assert.equal(gzip.headers["content-disposition"], plain.headers["content-disposition"]);
  assert.equal(gzip.headers.vary, "Accept-Encoding");
  assert.deepEqual(gunzipSync(gzip.body), plain.body);
  assert.ok(gzip.body.length < plain.body.length);

  const lines = plain.body.toString("utf8").split("\n");
  assert.equal(lines.pop(), "");
  assert.equal(expected.length, 225);
  assert.deepEqual(lines.map((line) => JSON.parse(line)), expected);
  assert.equal(plain.headers["x-export-through"], "225");
  const savedCeiling = plain.headers["x-export-through"];

  const added = await fetch(url + "/tasks/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tasks: [{ title: "Added after the first export" }] }),
  });
  assert.equal(added.status, 201);
  const { tasks: [late] } = await added.json();
  const pinned = await rawExport(url, "gzip", "GET", `?after=100&through=${savedCeiling}`);
  assert.equal(pinned.status, 200);
  assert.equal(pinned.headers["x-export-through"], savedCeiling);
  assert.deepEqual(
    gunzipSync(pinned.body).toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line)),
    expected.slice(100),
  );
  const headPinned = await rawExport(url, "gzip", "HEAD", `?after=100&through=${savedCeiling}`);
  assert.equal(headPinned.status, 200);
  assert.equal(headPinned.headers["x-export-through"], savedCeiling);
  assert.equal(headPinned.body.length, 0);
  const empty = await rawExport(url, undefined, "GET", `?after=${savedCeiling}&through=${savedCeiling}`);
  assert.equal(empty.status, 200);
  assert.equal(empty.headers["x-export-through"], savedCeiling);
  assert.equal(empty.body.length, 0);

  const resumed = await rawExport(url, "gzip", "GET", "?after=100");
  assert.equal(resumed.status, 200);
  const resumedLines = gunzipSync(resumed.body).toString("utf8").trimEnd().split("\n");
  assert.deepEqual(resumedLines.map((line) => JSON.parse(line)), [...expected.slice(100), late]);
  assert.deepEqual((await rawExport(url, undefined, "GET", `?after=0&through=${savedCeiling}`)).body, plain.body);
  const futureCeiling = await rawExport(url, undefined, "HEAD", "?through=9007199254740991");
  assert.equal(futureCeiling.status, 200);
  assert.equal(futureCeiling.headers["x-export-through"], String(late.id));

  const finished = await rawExport(url, undefined, "GET", "?after=9007199254740991");
  assert.equal(finished.status, 200);
  assert.equal(finished.body.length, 0);
  const head = await rawExport(url, "gzip", "HEAD", "?after=100");
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-encoding"], "gzip");
  assert.equal(head.body.length, 0);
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

  const active = reader.exportSnapshot().tasks[Symbol.iterator]();
  assert.deepEqual(active.next(), { value: original[0], done: false });
  const late = writer.create("Added during export");
  assert.deepEqual(Array.from({ [Symbol.iterator]: () => active }), original.slice(1));
  assert.deepEqual([...reader.exportSnapshot().tasks], [...original, late]);
});

test("export negotiates weights and wildcard for GET and HEAD, including an empty dataset", async (t) => {
  const server = createApi().listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const cases = [
    ["", 200, undefined],
    ["br", 200, undefined],
    ["GZIP;q=0.3", 200, "gzip"],
    ["gzip;q=0.2, identity;q=1", 200, undefined],
    ["gzip;q=0, *;q=1", 200, undefined],
    ["br, *;q=0.7", 200, "gzip"],
    ["gzip;q=0, identity;q=0", 406, undefined],
    ["*;q=0, gzip;q=0.8", 200, "gzip"],
    ["*;q=0, identity;q=1", 200, undefined],
    ["*;q=0", 406, undefined],
  ];
  for (const [acceptEncoding, status, encoding] of cases) {
    for (const method of ["GET", "HEAD"]) {
      const result = await rawExport(url, acceptEncoding, method);
      assert.equal(result.status, status, `${method}: ${acceptEncoding}`);
      assert.equal(result.headers.vary, "Accept-Encoding");
      assert.equal(result.headers["content-encoding"], encoding);
      assert.equal(result.headers["x-export-through"], status === 200 ? "0" : undefined);
      const decoded = method === "GET" && encoding === "gzip" ? gunzipSync(result.body) : result.body;
      assert.equal(decoded.length, 0);
    }
  }
});

test("export rejects invalid and duplicate cursors on GET and HEAD", async (t) => {
  const server = createApi().listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;

  for (const value of ["", "-1", "1.5", "02", "1e2", "1%0A", "9007199254740992", "1&after=2"]) {
    const result = await rawExport(url, "gzip", "GET", `?after=${value}`);
    assert.equal(result.status, 400, value);
    assert.equal(result.headers["content-encoding"], undefined);
    assert.match(JSON.parse(result.body.toString("utf8")).error, /^after must/);
  }
  const head = await rawExport(url, undefined, "HEAD", "?after=-1");
  assert.equal(head.status, 400);
  assert.equal(head.body.length, 0);
});

test("export rejects invalid upper bounds on GET and HEAD", async (t) => {
  const server = createApi().listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;

  for (const value of ["", "-1", "1.5", "01", "1e2", "1%0A", "9007199254740992", "1&through=2"]) {
    const result = await rawExport(url, "gzip", "GET", `?through=${value}`);
    assert.equal(result.status, 400, value);
    assert.equal(result.headers["x-export-through"], undefined);
    assert.match(JSON.parse(result.body.toString("utf8")).error, /^through must/);
  }
  const head = await rawExport(url, undefined, "HEAD", "?through=-1");
  assert.equal(head.status, 400);
  assert.equal(head.body.length, 0);
});
