import assert from "node:assert/strict";
import { once } from "node:events";
import { afterEach, beforeEach, test } from "node:test";
import { URL } from "node:url";
import { createApi } from "../dist/api.js";

let server;
let baseUrl;

beforeEach(async () => {
  server = createApi().listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await server[Symbol.asyncDispose]();
});

function postTask(body, contentType = "application/json") {
  return fetch(`${baseUrl}/tasks`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body,
  });
}

test("GET /health returns the service status", async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/json\b/);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("GET /tasks/export streams one UTF-8 JSON record per line in task order", async () => {
  const tasks = [
    { id: 1, title: '仕様を確認 📋\n"レビュー"' },
    { id: 2, title: "Ship the update" },
  ];
  for (const { title } of tasks) {
    const created = await postTask(JSON.stringify({ title }));
    assert.equal(created.status, 201);
    await created.json();
  }

  const response = await fetch(baseUrl + "/tasks/export");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  assert.equal(response.headers.get("content-disposition"), 'attachment; filename="tasks.ndjson"');
  assert.equal(response.headers.get("cache-control"), "no-store");
  const lines = (await response.text()).split("\n");
  assert.equal(lines.pop(), "");
  assert.deepEqual(lines.map((line) => JSON.parse(line)), tasks);
});

test("task export returns an empty file when there are no tasks", async () => {
  const response = await fetch(baseUrl + "/tasks/export");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "");
});

test("HEAD /tasks/export returns the download headers without a body", async () => {
  await (await postTask('{"title":"Run checks"}')).json();
  const response = await fetch(baseUrl + "/tasks/export", { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-disposition"), 'attachment; filename="tasks.ndjson"');
  assert.equal(response.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  assert.equal(await response.text(), "");
});

test("task export rejects writes and advertises GET and HEAD", async () => {
  const response = await fetch(baseUrl + "/tasks/export", { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
  assert.deepEqual(await response.json(), { error: "Method not allowed" });
});

test("GET /tasks starts with an empty list", async () => {
  const response = await fetch(`${baseUrl}/tasks`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { tasks: [] });
});

test("POST /tasks trims the title, assigns an ID, and adds the task to the list", async () => {
  const first = await postTask('{"title":"  Run the tests  "}', "application/json; charset=utf-8");
  const second = await postTask('{"title":"Review changes"}');
  const list = await fetch(`${baseUrl}/tasks`);

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(list.status, 200);
  const tasks = [
    { id: 1, title: "Run the tests" },
    { id: 2, title: "Review changes" },
  ];
  assert.deepEqual(await first.json(), tasks[0]);
  assert.deepEqual(await second.json(), tasks[1]);
  assert.deepEqual(await list.json(), { tasks });
});

test("POST /tasks rejects malformed JSON", async () => {
  const response = await postTask("{");
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid JSON" });
});

test("POST /tasks rejects missing, blank, non-string and long titles", async () => {
  for (const data of [null, {}, { title: " " }, { title: 42 }, { title: "a".repeat(121) }]) {
    const response = await postTask(JSON.stringify(data));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "title must contain 1 to 120 characters" });
  }
  const list = await fetch(`${baseUrl}/tasks`);
  assert.deepEqual(await list.json(), { tasks: [] });
});

test("POST /tasks accepts a title with 120 Unicode code points", async () => {
  const title = "📋".repeat(120);
  const response = await postTask(JSON.stringify({ title }));
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { id: 1, title });
});

test("POST /tasks requires application/json", async () => {
  const response = await postTask('{"title":"Review changes"}', "text/plain");
  assert.equal(response.status, 415);
  assert.deepEqual(await response.json(), { error: "Content-Type must be application/json" });
});

test("POST /tasks rejects requests over the body size limit", async () => {
  const response = await postTask(JSON.stringify({ title: "あ".repeat(1500) }));
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "Request body exceeds 4096 bytes" });
});

test("task search matches titles across case and Unicode composition", async () => {
  const title = "Review Cafe\u0301 notes";
  await (await postTask(JSON.stringify({ title }))).json();
  await (await postTask('{"title":"Write tests"}')).json();

  const response = await fetch(`${baseUrl}/tasks/search?q=%20CAF%C3%89%20`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { tasks: [{ id: 1, title }], nextAfter: null });
});

test("task search paginates matching tasks by ID without overlap", async () => {
  const titles = ["Review API", "Write docs", "Review CI", "Review tests"];
  for (const title of titles) {
    await (await postTask(JSON.stringify({ title }))).json();
  }
  const searchUrl = `${baseUrl}/tasks/search?q=review&limit=2`;
  const first = await fetch(searchUrl);
  assert.equal(first.status, 200);
  const page = await first.json();
  assert.deepEqual(page, { tasks: [{ id: 1, title: titles[0] }, { id: 3, title: titles[2] }], nextAfter: 3 });

  const second = await fetch(`${searchUrl}&after=${page.nextAfter}`);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { tasks: [{ id: 4, title: titles[3] }], nextAfter: null });
});

test("task search defaults to 20 tasks and handles an empty page", async () => {
  for (let i = 1; i <= 21; i++) {
    await (await postTask(JSON.stringify({ title: `Task ${i}` }))).json();
  }
  const response = await fetch(`${baseUrl}/tasks/search`);
  const page = await response.json();
  assert.equal(response.status, 200);
  assert.equal(page.tasks.length, 20);
  assert.equal(page.nextAfter, 20);

  const empty = await fetch(`${baseUrl}/tasks/search?after=21`);
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { tasks: [], nextAfter: null });
});

test("task search rejects invalid and repeated query parameters", async () => {
  const invalid = [
    "q=%20", `q=${"a".repeat(121)}`, "limit=", "limit=0", "limit=101", "limit=1e1",
    "after=-1", "after=1.5", "after=9007199254740992", "after=0&after=1", "q=a&q=b",
  ];
  for (const query of invalid) {
    const response = await fetch(`${baseUrl}/tasks/search?${query}`);
    assert.equal(response.status, 400, query);
    assert.equal(typeof (await response.json()).error, "string");
  }
});

test("task search rejects writes and advertises GET and HEAD", async () => {
  const response = await fetch(`${baseUrl}/tasks/search`, { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
  assert.deepEqual(await response.json(), { error: "Method not allowed" });
});

test("descending search retains the literal query, ID range, and matching count across pages", async () => {
  for (const title of ["Café & 100%", "CAFÉ & 100%", "Café & 100", "Cafe\u0301 & 100%", "Café & 100%"]) {
    const response = await postTask(JSON.stringify({ title }));
    assert.equal(response.status, 201);
    await response.json();
  }
  const url = `${baseUrl}/tasks/search?q=CAF%C3%89%20%26%20100%25&order=desc&from=2&through=4&limit=1&includeTotal=true`;
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-total-count"), "2");
  assert.deepEqual(await first.json(), { tasks: [{ id: 4, title: "Cafe\u0301 & 100%" }], nextAfter: 4 });

  const link = first.headers.get("link");
  const [, target] = /^<([^>]+)>; rel="next"$/.exec(link);
  const next = await fetch(new URL(target, url));
  assert.equal(next.status, 200);
  assert.equal(next.headers.get("x-total-count"), "2");
  assert.equal(next.headers.get("link"), null);
  assert.deepEqual(await next.json(), { tasks: [{ id: 2, title: "CAFÉ & 100%" }], nextAfter: null });

  const head = await fetch(url, { method: "HEAD", headers: { "If-None-Match": first.headers.get("etag") } });
  assert.equal(head.status, 304);
  assert.equal(head.headers.get("x-total-count"), "2");
  assert.equal(head.headers.get("link"), link);
  assert.equal(await head.text(), "");
});

test("search can match an embedded null character in a stored title", async () => {
  const title = "before\u0000after";
  const created = await postTask(JSON.stringify({ title }));
  const task = await created.json();
  const response = await fetch(`${baseUrl}/tasks/search?q=%00&includeTotal=true`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-total-count"), "1");
  assert.deepEqual(await response.json(), { tasks: [task], nextAfter: null });
});

test("unknown routes return 404", async () => {
  const response = await fetch(`${baseUrl}/missing`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Not found" });
});

test("unsupported methods return 405 and describe the allowed methods", async () => {
  for (const [path, allowed] of [["/health", "GET"], ["/tasks", "GET, HEAD, POST"]]) {
    const response = await fetch(`${baseUrl}${path}`, { method: "PATCH" });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), allowed);
    assert.deepEqual(await response.json(), { error: "Method not allowed" });
  }
});

test("task pagination returns ascending pages and keeps the unpaginated response", async () => {
  const tasks = Array.from({ length: 5 }, (_, index) => ({
    id: index + 1, title: `Task ${index + 1}`,
  }));
  const seed = await fetch(baseUrl + "/tasks/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tasks: tasks.map(({ title }) => ({ title })) }),
  });
  assert.equal(seed.status, 201);
  await seed.json();

  const list = async (query) => {
    const response = await fetch(baseUrl + "/tasks" + query);
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await list("?limit=2");
  assert.deepEqual(first, { tasks: tasks.slice(0, 2), nextAfter: 2 });
  const second = await list(`?limit=2&after=${first.nextAfter}`);
  assert.deepEqual(second, { tasks: tasks.slice(2, 4), nextAfter: 4 });
  assert.deepEqual(await list(`?limit=2&after=${second.nextAfter}`), {
    tasks: tasks.slice(4), nextAfter: null,
  });
  assert.deepEqual(await list("?after=3&limit=2"), { tasks: tasks.slice(3), nextAfter: null });
  assert.deepEqual(await list("?after=9007199254740991"), { tasks: [], nextAfter: null });
  assert.deepEqual(await list("?ignored=1"), { tasks });
});

test("after alone uses a 50-task page and limit permits at most 100", async () => {
  for (let batch = 0; batch < 2; batch++) {
    const response = await fetch(baseUrl + "/tasks/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tasks: Array.from({ length: 50 }, () => ({ title: "Task" })) }),
    });
    assert.equal(response.status, 201);
    await response.json();
  }

  const byCursor = await fetch(baseUrl + "/tasks?after=0");
  assert.equal(byCursor.status, 200);
  const first = await byCursor.json();
  assert.equal(first.tasks.length, 50);
  assert.equal(first.nextAfter, 50);

  const maxLimit = await fetch(baseUrl + "/tasks?limit=100");
  assert.equal(maxLimit.status, 200);
  const page = await maxLimit.json();
  assert.equal(page.tasks.length, 100);
  assert.equal(page.nextAfter, null);
});

test("invalid and duplicate pagination parameters return 400", async () => {
  const invalid = {
    limit: ["0", "101", "-1", "1.5", "1e1", "", "01", "1%0A", "1&limit=1"],
    after: ["-1", "1.5", "1e2", "", "+1", "9007199254740992", "2&after=3"],
  };
  for (const [name, values] of Object.entries(invalid)) {
    for (const value of values) {
      const response = await fetch(`${baseUrl}/tasks?${name}=${value}`);
      assert.equal(response.status, 400, `${name}=${value}`);
      assert.match((await response.json()).error, new RegExp(`^${name} must`));
    }
  }
});

test("task lists revalidate with matching tags and return the updated list after a write", async () => {
  const url = baseUrl + "/tasks";
  const initial = await fetch(url);
  assert.equal(initial.status, 200);
  const etag = initial.headers.get("etag");
  assert.match(etag, /^"[a-f0-9]{64}"$/);
  assert.equal(initial.headers.get("cache-control"), "private, no-cache");
  assert.deepEqual(await initial.json(), { tasks: [] });

  for (const candidate of [etag, 'W/' + etag, '"other,tag", W/' + etag, "*"]) {
    const response = await fetch(url, { headers: { "If-None-Match": candidate } });
    assert.equal(response.status, 304);
    assert.equal(response.headers.get("etag"), etag);
    assert.equal(response.headers.get("cache-control"), "private, no-cache");
    assert.equal(await response.text(), "");
  }

  const malformed = await fetch(url, { headers: { "If-None-Match": etag + ", malformed" } });
  assert.equal(malformed.status, 200);
  await malformed.json();
  const created = await postTask('{"title":"New task"}');
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("etag"), null);
  const task = await created.json();
  const updated = await fetch(url, { headers: { "If-None-Match": etag } });
  assert.equal(updated.status, 200);
  assert.notEqual(updated.headers.get("etag"), etag);
  assert.deepEqual(await updated.json(), { tasks: [task] });
});

test("task page validators only change when that page's response changes", async () => {
  for (const title of ["first", "second"]) {
    const created = await postTask(JSON.stringify({ title }));
    assert.equal(created.status, 201);
    await created.json();
  }

  const firstUrl = baseUrl + "/tasks?limit=1";
  const lastUrl = baseUrl + "/tasks?limit=1&after=1";
  const first = await fetch(firstUrl);
  const last = await fetch(lastUrl);
  const firstTag = first.headers.get("etag");
  const lastTag = last.headers.get("etag");
  assert.notEqual(firstTag, lastTag);
  assert.equal((await first.json()).nextAfter, 1);
  assert.equal((await last.json()).nextAfter, null);

  const created = await postTask('{"title":"third"}');
  assert.equal(created.status, 201);
  await created.json();
  const unchanged = await fetch(firstUrl, { headers: { "If-None-Match": firstTag } });
  assert.equal(unchanged.status, 304);
  const changed = await fetch(lastUrl, { headers: { "If-None-Match": lastTag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), lastTag);
  assert.equal((await changed.json()).nextAfter, 2);
  const invalid = await fetch(baseUrl + "/tasks?limit=0", { headers: { "If-None-Match": "*" } });
  assert.equal(invalid.status, 400);
  await invalid.json();
});

test("HEAD /tasks returns the GET headers for full lists and pages without a body", async () => {
  for (const title of ["確認する", "レビュー 🚀"]) {
    const created = await postTask(JSON.stringify({ title }));
    assert.equal(created.status, 201);
    await created.json();
  }
  for (const query of ["", "?limit=1", "?limit=1&after=1"]) {
    const url = baseUrl + "/tasks" + query;
    const get = await fetch(url);
    const bytes = (await get.arrayBuffer()).byteLength;
    assert.equal(get.headers.get("content-length"), String(bytes));
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    for (const name of ["content-type", "content-length", "cache-control", "etag"]) {
      assert.ok(get.headers.has(name));
      assert.equal(head.headers.get(name), get.headers.get(name));
    }
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  }
});

test("conditional HEAD mirrors task-list validation and 304 responses", async () => {
  const url = baseUrl + "/tasks?limit=1";
  const initial = await fetch(url, { method: "HEAD" });
  const headers = { "If-None-Match": initial.headers.get("etag") };
  const unchanged = await fetch(url, { method: "HEAD", headers });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get("etag"), headers["If-None-Match"]);
  assert.equal(unchanged.headers.get("content-length"), null);
  assert.equal(await unchanged.text(), "");

  const created = await postTask('{"title":"New task"}');
  assert.equal(created.status, 201);
  await created.json();
  const updated = await fetch(url, { method: "HEAD", headers });
  assert.equal(updated.status, 200);
  assert.notEqual(updated.headers.get("etag"), headers["If-None-Match"]);
  assert.equal(await updated.text(), "");

  const invalid = await fetch(baseUrl + "/tasks?after=-1", {
    method: "HEAD",
    headers: { "If-None-Match": "*" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(await invalid.text(), "");
});

test("paginated tasks expose a next link on GET, HEAD, and 304", async () => {
  for (const title of ["first", "second", "third"]) {
    const created = await postTask(JSON.stringify({ title }));
    assert.equal(created.status, 201);
    await created.json();
  }

  const firstUrl = baseUrl + "/tasks?limit=2";
  const first = await fetch(firstUrl);
  const link = first.headers.get("link");
  assert.equal(link, '<?limit=2&after=2>; rel="next"');
  assert.deepEqual(await first.json(), {
    tasks: [{ id: 1, title: "first" }, { id: 2, title: "second" }],
    nextAfter: 2,
  });

  const head = await fetch(firstUrl, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("link"), link);
  assert.equal(await head.text(), "");

  for (const method of ["GET", "HEAD"]) {
    const cached = await fetch(firstUrl, { method, headers: { "If-None-Match": first.headers.get("etag") } });
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get("link"), link);
    assert.equal(await cached.text(), "");
  }

  const [, target] = /^<([^>]+)>; rel="next"$/.exec(link);
  const next = await fetch(new URL(target, firstUrl));
  assert.equal(next.status, 200);
  assert.equal(next.headers.get("link"), null);
  assert.deepEqual(await next.json(), { tasks: [{ id: 3, title: "third" }], nextAfter: null });

  const full = await fetch(baseUrl + "/tasks");
  assert.equal(full.headers.get("link"), null);
  assert.equal((await full.json()).tasks.length, 3);
});

test("pinned task pagination excludes later inserts and preserves its ceiling in next links", async () => {
  for (const title of ["first", "second", "third"]) {
    const created = await postTask(JSON.stringify({ title }));
    assert.equal(created.status, 201);
    await created.json();
  }

  const firstUrl = baseUrl + "/tasks?limit=2&through=latest";
  const first = await fetch(firstUrl);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-tasks-through"), "3");
  const link = first.headers.get("link");
  assert.equal(link, '<?limit=2&after=2&through=3>; rel="next"');
  assert.equal((await first.json()).nextAfter, 2);

  const created = await postTask('{"title":"late"}');
  assert.equal(created.status, 201);
  await created.json();

  const [, target] = /^<([^>]+)>; rel="next"$/.exec(link);
  const nextUrl = new URL(target, firstUrl);
  const next = await fetch(nextUrl);
  assert.equal(next.headers.get("x-tasks-through"), "3");
  assert.equal(next.headers.get("link"), null);
  assert.deepEqual(await next.json(), { tasks: [{ id: 3, title: "third" }], nextAfter: null });

  const head = await fetch(nextUrl, { method: "HEAD", headers: { "If-None-Match": next.headers.get("etag") } });
  assert.equal(head.status, 304);
  assert.equal(head.headers.get("x-tasks-through"), "3");
  assert.equal(await head.text(), "");

  const live = await fetch(baseUrl + "/tasks?after=2");
  assert.equal(live.headers.get("x-tasks-through"), null);
  assert.deepEqual((await live.json()).tasks.map(({ id }) => id), [3, 4]);
});

test("task pagination validates ceilings and allows zero or an empty range", async () => {
  const empty = await fetch(baseUrl + "/tasks?through=latest");
  assert.equal(empty.headers.get("x-tasks-through"), "0");
  assert.deepEqual(await empty.json(), { tasks: [], nextAfter: null });

  const created = await postTask('{"title":"task"}');
  assert.equal(created.status, 201);
  await created.json();
  for (const query of ["through=0", "after=1&through=1"]) {
    const response = await fetch(baseUrl + "/tasks?" + query);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { tasks: [], nextAfter: null });
  }
  for (const through of ["", "-1", "1.5", "01", "9007199254740992", "latest&through=1"]) {
    const response = await fetch(baseUrl + "/tasks?through=" + through);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /^through must/);
  }
});

test("descending pages retain the direction and pinned ceiling in next links and conditional responses", async () => {
  for (const title of ["first", "second", "third"]) {
    const response = await postTask(JSON.stringify({ title }));
    assert.equal(response.status, 201);
    await response.json();
  }

  const url = baseUrl + "/tasks?limit=2&order=desc&through=latest";
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("x-tasks-through"), "3");
  const link = first.headers.get("link");
  assert.equal(link, '<?limit=2&after=2&through=3&order=desc>; rel="next"');
  assert.deepEqual(await first.json(), {
    tasks: [{ id: 3, title: "third" }, { id: 2, title: "second" }],
    nextAfter: 2,
  });

  const [, target] = /^<([^>]+)>; rel="next"$/.exec(link);
  const next = await fetch(new URL(target, url));
  assert.equal(next.status, 200);
  assert.equal(next.headers.get("link"), null);
  assert.deepEqual(await next.json(), { tasks: [{ id: 1, title: "first" }], nextAfter: null });

  const head = await fetch(url, {
    method: "HEAD",
    headers: { "If-None-Match": first.headers.get("etag") },
  });
  assert.equal(head.status, 304);
  assert.equal(head.headers.get("link"), link);
  assert.equal(head.headers.get("x-tasks-through"), "3");
  assert.equal(await head.text(), "");
});

test("task order alone requests a page and validates the direction and cursor boundary", async () => {
  const created = await postTask('{"title":"task"}');
  assert.equal(created.status, 201);
  const task = await created.json();
  for (const order of ["asc", "desc"]) {
    const response = await fetch(baseUrl + "/tasks?order=" + order);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { tasks: [task], nextAfter: null });
  }
  const empty = await fetch(baseUrl + "/tasks?order=desc&after=0");
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { tasks: [], nextAfter: null });
  for (const order of ["", "DESC", "newest", "asc&order=desc"]) {
    const response = await fetch(baseUrl + "/tasks?order=" + order);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /^order must/);
  }
});

test("task ID ranges stay inclusive and bounded when following links in either direction", async () => {
  for (const title of ["one", "two", "three", "four"]) {
    const created = await postTask(JSON.stringify({ title }));
    assert.equal(created.status, 201);
    await created.json();
  }

  for (const order of ["asc", "desc"]) {
    const url = baseUrl + "/tasks?limit=2&from=2&through=4&order=" + order;
    const first = await fetch(url);
    assert.equal(first.status, 200);
    const page = await first.json();
    const ids = order === "asc" ? [2, 3, 4] : [4, 3, 2];
    assert.deepEqual(page.tasks.map(({ id }) => id), ids.slice(0, 2));
    assert.equal(page.nextAfter, 3);

    const link = first.headers.get("link");
    const [, target] = /^<([^>]+)>; rel="next"$/.exec(link);
    const nextUrl = new URL(target, url);
    assert.equal(nextUrl.searchParams.get("from"), "2");
    assert.equal(nextUrl.searchParams.get("through"), "4");
    const head = await fetch(url, { method: "HEAD", headers: { "If-None-Match": first.headers.get("etag") } });
    assert.equal(head.status, 304);
    assert.equal(head.headers.get("link"), link);

    const created = await postTask('{"title":"added between pages"}');
    assert.equal(created.status, 201);
    await created.json();
    const last = await fetch(nextUrl);
    assert.equal(last.status, 200);
    assert.equal(last.headers.get("link"), null);
    const lastPage = await last.json();
    assert.deepEqual(lastPage.tasks.map(({ id }) => id), ids.slice(2));
    assert.equal(lastPage.nextAfter, null);
  }
});

test("task lower bounds reject invalid input and handle empty or open-ended ranges", async () => {
  const created = await postTask('{"title":"first"}');
  assert.equal(created.status, 201);
  const task = await created.json();
  const openEnded = await fetch(baseUrl + "/tasks?from=1");
  assert.equal(openEnded.status, 200);
  assert.deepEqual(await openEnded.json(), { tasks: [task], nextAfter: null });
  for (const query of ["from=2&through=1", "from=2&order=desc&after=2", "from=9007199254740991"]) {
    const empty = await fetch(baseUrl + "/tasks?" + query);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { tasks: [], nextAfter: null });
  }
  for (const from of ["", "0", "-1", "01", "1.5", "9007199254740992", "1&from=2"]) {
    const invalid = await fetch(baseUrl + "/tasks?from=" + from);
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /^from must/);
  }
});

test("task totals count the pinned range before applying ascending or descending cursors", async () => {
  for (const title of ["a", "b", "c", "d"]) {
    const created = await postTask(JSON.stringify({ title }));
    assert.equal(created.status, 201);
    await created.json();
  }
  for (const order of ["asc", "desc"]) {
    const url = baseUrl + "/tasks?from=2&through=4&limit=2&includeTotal=true&order=" + order;
    const first = await fetch(url);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-total-count"), "3");
    const ids = order === "asc" ? [2, 3, 4] : [4, 3, 2];
    assert.deepEqual((await first.json()).tasks.map(({ id }) => id), ids.slice(0, 2));
    const link = first.headers.get("link");
    const [, target] = /^<([^>]+)>; rel="next"$/.exec(link);
    const nextUrl = new URL(target, url);
    assert.equal(nextUrl.searchParams.get("includeTotal"), "true");

    const created = await postTask('{"title":"outside the range"}');
    assert.equal(created.status, 201);
    await created.json();
    const next = await fetch(nextUrl);
    assert.equal(next.status, 200);
    assert.equal(next.headers.get("x-total-count"), "3");
    assert.deepEqual((await next.json()).tasks.map(({ id }) => id), ids.slice(2));

    const head = await fetch(nextUrl, { method: "HEAD", headers: { "If-None-Match": next.headers.get("etag") } });
    assert.equal(head.status, 304);
    assert.equal(head.headers.get("x-total-count"), "3");
    assert.equal(await head.text(), "");
  }
  const pastEnd = await fetch(baseUrl + "/tasks?after=999&includeTotal=true");
  assert.equal(pastEnd.headers.get("x-total-count"), "6");
  assert.deepEqual(await pastEnd.json(), { tasks: [], nextAfter: null });
});

test("task totals are opt-in and validate the query parameter", async () => {
  const empty = await fetch(baseUrl + "/tasks?includeTotal=true");
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get("x-total-count"), "0");
  assert.deepEqual(await empty.json(), { tasks: [], nextAfter: null });
  const full = await fetch(baseUrl + "/tasks?includeTotal=false");
  assert.equal(full.headers.get("x-total-count"), null);
  assert.deepEqual(await full.json(), { tasks: [] });

  for (const value of ["", "0", "yes", "TRUE", "true&includeTotal=false"]) {
    const invalid = await fetch(baseUrl + "/tasks?includeTotal=" + value);
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /^includeTotal must/);
  }
});

test("GET /tasks/:id returns the task at the creation URL", async () => {
  const created = await postTask('{"title":"Review changes"}');
  const location = created.headers.get("location");
  assert.equal(location, "/tasks/1");
  const response = await fetch(new URL(location, baseUrl));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), await created.json());
});

test("PATCH /tasks/:id updates the title while preserving the ID and list order", async () => {
  await (await postTask('{"title":"Draft changes"}')).json();
  await (await postTask('{"title":"Run tests"}')).json();
  const url = new URL("/tasks/1", baseUrl);
  const headers = { "Content-Type": "application/json" };
  const invalid = await fetch(url, { method: "PATCH", headers, body: '{"title":" "}' });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "title must contain 1 to 120 characters" });
  assert.deepEqual(await (await fetch(url)).json(), { id: 1, title: "Draft changes" });

  const updated = await fetch(url, { method: "PATCH", headers, body: '{"title":"  Review changes  "}' });
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), { id: 1, title: "Review changes" });
  assert.deepEqual(await (await fetch(new URL("/tasks", baseUrl))).json(), {
    tasks: [
      { id: 1, title: "Review changes" },
      { id: 2, title: "Run tests" },
    ],
  });
});

test("DELETE /tasks/:id removes the task without reusing its ID", async () => {
  await (await postTask('{"title":"Draft changes"}')).json();
  await (await postTask('{"title":"Review changes"}')).json();
  const url = new URL("/tasks/1", baseUrl);
  const deleted = await fetch(url, { method: "DELETE" });
  assert.equal(deleted.status, 204);
  assert.equal(await deleted.text(), "");
  assert.deepEqual(await (await fetch(new URL("/tasks", baseUrl))).json(), {
    tasks: [{ id: 2, title: "Review changes" }],
  });
  const response = await postTask('{"title":"Run tests"}');
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { id: 3, title: "Run tests" });

  for (const method of ["GET", "PATCH", "DELETE"]) {
    const missing = await fetch(url, { method });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: "Not found" });
  }
});

test("task routes distinguish invalid IDs from unsupported methods", async () => {
  await (await postTask('{"title":"Review changes"}')).json();
  for (const path of ["/tasks/0", "/tasks/01", "/tasks/1.5", "/tasks/1/extra", "/tasks/9007199254740992"]) {
    const response = await fetch(new URL(path, baseUrl));
    assert.equal(response.status, 404);
    await response.json();
  }
  const response = await fetch(new URL("/tasks/1", baseUrl), { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD, PATCH, DELETE");
  assert.deepEqual(await response.json(), { error: "Method not allowed" });
});

test("task detail revalidation follows title updates and reports missing deleted tasks", async () => {
  const created = await postTask('{"title":"Draft"}');
  const url = new URL(created.headers.get("location"), baseUrl);
  const original = await fetch(url);
  assert.equal(original.status, 200);
  const etag = original.headers.get("etag");
  assert.ok(etag);
  await original.json();
  const headers = { "If-None-Match": etag };
  const unchanged = await fetch(url, { method: "HEAD", headers });
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), "");
  const update = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: '{"title":"Published"}',
  });
  assert.equal(update.status, 200);
  await update.json();
  const next = await fetch(url, { headers });
  assert.equal(next.status, 200);
  assert.notEqual(next.headers.get("etag"), etag);
  assert.deepEqual(await next.json(), { id: 1, title: "Published" });
  assert.equal((await fetch(url, { method: "DELETE" })).status, 204);
  assert.equal((await fetch(url, { method: "HEAD", headers })).status, 404);
  const metrics = await (await fetch(baseUrl + "/metrics")).json();
  assert.ok(metrics.routes["/tasks/{id}"].requests.completed >= 5);
  assert.equal(Object.hasOwn(metrics.routes, "/tasks/1"), false);
});

test("search links retain their ceiling after deletion and revalidate updated totals", async () => {
  for (const title of ["Match A", "Match B", "Match C"]) {
    const created = await postTask(JSON.stringify({ title }));
    assert.equal(created.status, 201);
    await created.json();
  }

  const url = baseUrl + "/tasks/search?q=match&through=latest&includeTotal=true&limit=1";
  const initial = await fetch(url);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get("x-tasks-through"), "3");
  assert.equal(initial.headers.get("x-total-count"), "3");
  const etag = initial.headers.get("etag");
  const link = initial.headers.get("link");
  await initial.json();

  assert.equal((await fetch(baseUrl + "/tasks/3", { method: "DELETE" })).status, 204);
  const revalidated = await fetch(url, { headers: { "If-None-Match": etag } });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers.get("x-total-count"), "2");
  assert.equal(revalidated.headers.get("x-tasks-through"), "3");
  assert.equal(revalidated.headers.get("link"), link);
  assert.equal(await revalidated.text(), "");

  const [, target] = /^<([^>]+)>; rel="next"$/.exec(link);
  const exportHead = await fetch(baseUrl + "/tasks/export?through=3", { method: "HEAD" });
  assert.equal(exportHead.status, 200);
  assert.equal(exportHead.headers.get("x-export-through"), "3");
  const created = await postTask('{"title":"Match D"}');
  assert.equal(created.status, 201);
  await created.json();
  const next = await fetch(new URL(target, url));
  assert.equal(next.status, 200);
  assert.equal(next.headers.get("x-tasks-through"), "3");
  assert.deepEqual(await next.json(), { tasks: [{ id: 2, title: "Match B" }], nextAfter: null });
});

test("conditional task updates allow only one writer with the same validator", async () => {
  const created = await postTask('{"title":"Original"}');
  const url = new URL(created.headers.get("location"), baseUrl);
  await created.json();
  const original = await fetch(url);
  const etag = original.headers.get("etag");
  await original.json();

  const results = await Promise.all(["First", "Second"].map((title) => fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "If-Match": '"other", ' + etag },
    body: JSON.stringify({ title }),
  })));
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 412]);
  const written = results.find(({ status }) => status === 200);
  const stale = results.find(({ status }) => status === 412);
  const task = await written.json();
  assert.deepEqual(await stale.json(), { error: "If-Match does not match the current task" });

  const current = await fetch(url);
  assert.equal(current.headers.get("etag"), written.headers.get("etag"));
  assert.notEqual(current.headers.get("etag"), etag);
  assert.deepEqual(await current.json(), task);
});

test("conditional deletion rejects weak, stale and malformed validators", async () => {
  const created = await postTask('{"title":"Keep until confirmed"}');
  const url = new URL(created.headers.get("location"), baseUrl);
  await created.json();
  const head = await fetch(url, { method: "HEAD" });
  const etag = head.headers.get("etag");

  for (const validator of ["W/" + etag, '"stale"', etag + ", invalid"]) {
    const result = await fetch(url, { method: "DELETE", headers: { "If-Match": validator } });
    assert.equal(result.status, 412);
    await result.json();
  }

  const options = { method: "DELETE", headers: { "If-Match": "*" } };
  const removed = await fetch(url, options);
  assert.equal(removed.status, 204);
  assert.equal(await removed.text(), "");
  const missing = await fetch(url, options);
  assert.equal(missing.status, 404);
  await missing.json();
});
