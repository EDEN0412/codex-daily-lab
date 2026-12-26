import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApi } from "../dist/api.js";
import { createRequestMetrics } from "../dist/metrics.js";
import { openApiDocument } from "../dist/openapi.js";

const bucketLimits = [10, 50, 100, 250, 500, 1000, null];

const emptyTotals = {
  requests: { completed: 0, aborted: 0, clientErrors: 0, serverErrors: 0, errorRate: 0 },
  responseTimeMs: {
    average: 0,
    max: 0,
    buckets: bucketLimits.map((upperBoundMs) => ({ upperBoundMs, count: 0 })),
  },
};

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

  const routeNames = Object.keys(openApiDocument.paths).filter((path) => path !== "/metrics");
  const routes = Object.fromEntries([...routeNames, "unmatched"].map((route) => [route, emptyTotals]));
  for (const path of ["/metrics", "/metrics?poll=2"]) {
    const response = await fetch(url + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { ...emptyTotals, routes });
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

  const health = await fetch(url + "/health?probe=1");
  assert.equal(health.status, 200);
  await health.text();
  for (const path of ["/missing?test=123", "/__proto__"]) {
    const missing = await fetch(url + path);
    assert.equal(missing.status, 404);
    await missing.text();
  }
  const unsupportedMethod = await fetch(url + "/health", { method: "POST" });
  assert.equal(unsupportedMethod.status, 405);
  await unsupportedMethod.text();
  const failed = await fetch(url + "/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"title":"Cannot save"}',
  });
  assert.equal(failed.status, 500);
  await failed.text();

  const snapshot = await (await fetch(url + "/metrics")).json();
  assert.deepEqual(snapshot.requests, {
    completed: 5, aborted: 0, clientErrors: 3, serverErrors: 1, errorRate: 4 / 5,
  });
  const { routes } = snapshot;
  assert.deepEqual(routes["/health"].requests, {
    completed: 2, aborted: 0, clientErrors: 1, serverErrors: 0, errorRate: 1 / 2,
  });
  assert.deepEqual(routes["/tasks"].requests, {
    completed: 1, aborted: 0, clientErrors: 0, serverErrors: 1, errorRate: 1,
  });
  assert.deepEqual(routes.unmatched.requests, {
    completed: 2, aborted: 0, clientErrors: 2, serverErrors: 0, errorRate: 1,
  });
  assert.deepEqual(routes["/tasks/batch"], emptyTotals);
  for (const path of ["/health?probe=1", "/missing?test=123", "/__proto__"]) {
    assert.equal(Object.hasOwn(routes, path), false);
  }
  for (const totals of [snapshot, routes["/health"], routes["/tasks"], routes.unmatched]) {
    const { average, max, buckets } = totals.responseTimeMs;
    assert.ok(Number.isFinite(average) && average > 0);
    assert.ok(Number.isFinite(max) && max >= average);
    assert.equal(buckets.reduce((count, bucket) => count + bucket.count, 0), totals.requests.completed);
  }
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
  const { routes, ...totals } = snapshot;
  const expected = { ...emptyTotals, requests: { ...emptyTotals.requests, aborted: 1 } };
  assert.deepEqual(totals, expected);
  assert.deepEqual(routes["/tasks"], expected);
  assert.deepEqual(routes.unmatched, emptyTotals);
});

test("route metrics are isolated to the server that handled the request", async (t) => {
  const first = await start(t);
  const second = await start(t);
  const response = await fetch(first.url + "/health");
  assert.equal(response.status, 200);
  await response.text();

  const firstSnapshot = await (await fetch(first.url + "/metrics")).json();
  const secondSnapshot = await (await fetch(second.url + "/metrics")).json();
  assert.equal(firstSnapshot.routes["/health"].requests.completed, 1);
  assert.deepEqual(secondSnapshot.routes["/health"], emptyTotals);
});

test("latency buckets count exact upper bounds, overflow, and only completed requests", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const metrics = createRequestMetrics(["/health"]);
  const observations = [
    { path: "/health", durationMs: 0 },
    { path: "/health", durationMs: 10 },
    { path: "/health", durationMs: 10.5 },
    { path: "/health", durationMs: 50 },
    { path: "/health", durationMs: 100 },
    { path: "/health", durationMs: 250 },
    { path: "/health", durationMs: 500 },
    { path: "/health", durationMs: 1000 },
    { path: "/missing", durationMs: 1000.5 },
    { path: "/health", durationMs: 2000, aborted: true },
  ];

  for (const { path, durationMs, aborted } of observations) {
    const response = Object.assign(new EventEmitter(), {
      statusCode: path === "/health" ? 200 : 404,
      writableFinished: !aborted,
    });
    metrics.observe(response, path);
    now += durationMs;
    response.emit("close");
  }

  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.responseTimeMs.buckets.map(({ count }) => count), [2, 2, 1, 1, 1, 1, 1]);
  assert.deepEqual(snapshot.routes["/health"].responseTimeMs.buckets.map(({ count }) => count), [2, 2, 1, 1, 1, 1, 0]);
  assert.deepEqual(snapshot.routes.unmatched.responseTimeMs.buckets.map(({ count }) => count), [0, 0, 0, 0, 0, 0, 1]);
  assert.equal(snapshot.responseTimeMs.max, 1000.5);
  assert.equal(snapshot.requests.aborted, 1);
});
