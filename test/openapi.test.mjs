import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { test } from "node:test";
import { createApi } from "../dist/api.js";

async function setup(t) {
  const server = createApi().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return (path, options) => fetch(baseUrl + path, options);
}

function resolve(document, item) {
  if (!item.$ref) {
    return item;
  }
  assert.match(item.$ref, /^#\//);
  return item.$ref.slice(2).split("/").reduce((value, key) => {
    assert.ok(Object.hasOwn(value, key), `Unknown local reference: ${item.$ref}`);
    return value[key];
  }, document);
}

function verifyReferences(document, node) {
  if (node === null || typeof node !== "object") {
    return;
  }
  if (Object.hasOwn(node, "$ref")) {
    assert.ok(resolve(document, node));
  }
  for (const child of Object.values(node)) {
    verifyReferences(document, child);
  }
}

test("OpenAPI document has valid local references and describes the available API methods", async (t) => {
  const request = await setup(t);
  const response = await request("/openapi.json");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/json\b/);
  const document = await response.json();
  assert.equal(document.openapi, "3.1.0");
  verifyReferences(document, document);

  const expectedMethods = {
    "/health": ["get"],
    "/ready": ["get", "head"],
    "/tasks": ["get", "head", "post"],
    "/tasks/batch": ["post"],
    "/tasks/import": ["post"],
    "/tasks/export": ["get", "head"],
    "/tasks/search": ["get", "head"],
    "/tasks/{id}": ["delete", "get", "head", "patch"],
    "/metrics": ["get", "head"],
    "/openapi.json": ["get", "head"],
  };
  for (const [path, methods] of Object.entries(expectedMethods)) {
    assert.deepEqual(Object.keys(document.paths[path]).sort(), methods);
  }
  const operationIds = Object.values(document.paths)
    .flatMap((path) => Object.values(path).map((operation) => operation.operationId));
  assert.ok(operationIds.every((id) => typeof id === "string" && id.length > 0));
  assert.equal(new Set(operationIds).size, operationIds.length);
});

test("documented response codes, content types and headers match live HTTP responses", async (t) => {
  const request = await setup(t);
  const document = await (await request("/openapi.json")).json();
  const cases = [
    { path: "/health", status: 200 },
    { path: "/ready", status: 200 },
    { path: "/ready", method: "HEAD", status: 200 },
    { path: "/tasks", status: 200 },
    { path: "/tasks", method: "HEAD", status: 200 },
    { path: "/tasks", method: "HEAD", query: "?limit=0", status: 400 },
    { path: "/tasks", method: "HEAD", ifNoneMatch: "*", status: 304 },
    { path: "/tasks", query: "?limit=1", status: 200 },
    { path: "/tasks", query: "?limit=0", status: 400 },
    { path: "/tasks/export", status: 200 },
    { path: "/tasks/search", query: "?q=foo&includeTotal=true", status: 200 },
    { path: "/tasks/search", method: "HEAD", query: "?q=foo", ifNoneMatch: "*", status: 304 },
    { path: "/tasks/search", query: "?q=", status: 400 },
    { path: "/tasks/export", method: "HEAD", status: 200 },
    { path: "/tasks/export", query: "?after=1&through=2", status: 200 },
    { path: "/tasks/export", query: "?through=-1", status: 400 },
    { path: "/tasks/export", query: "?after=-1", status: 400 },
    { path: "/tasks/export", query: "?after=-1", method: "HEAD", status: 400 },
    { path: "/tasks/export", status: 406, acceptEncoding: "*;q=0" },
    { path: "/metrics", status: 200 },
    { path: "/metrics", method: "HEAD", status: 200 },
    { path: "/openapi.json", method: "HEAD", status: 200 },
    { path: "/openapi.json", ifNoneMatch: "*", status: 304 },
    { path: "/openapi.json", method: "HEAD", ifNoneMatch: "*", status: 304 },
    { path: "/tasks", method: "POST", body: '{"title":"First"}', status: 201, key: "one" },
    { path: "/tasks", method: "POST", body: '{"title":"Different"}', status: 409, key: "one" },
    { path: "/tasks", method: "POST", body: '{"title":""}', status: 400 },
    { path: "/tasks/batch", method: "POST", body: '{"tasks":[{"title":"Batch"}]}', status: 201 },
    { path: "/tasks/import", method: "POST", body: '{"title":"Import"}\n', type: "application/x-ndjson", status: 201 },
    { path: "/tasks/import", method: "POST", body: "invalid", type: "application/x-ndjson", status: 400 },
    { path: "/tasks/import", method: "POST", body: "invalid", type: "text/plain", status: 415 },
    { path: "/tasks", method: "POST", body: "x".repeat(4097), status: 413 },
  ];
  for (const { path, query = "", method = "GET", body, type = "application/json", status, key, acceptEncoding, ifNoneMatch } of cases) {
    const headers = { "Content-Type": type };
    if (key) {
      headers["Idempotency-Key"] = key;
    }
    if (acceptEncoding) {
      headers["Accept-Encoding"] = acceptEncoding;
    }
    if (ifNoneMatch) {
      headers["If-None-Match"] = ifNoneMatch;
    }
    const actual = await request(path + query, { method, headers, body });
    assert.equal(actual.status, status, `${method} ${path}`);
    const documented = resolve(document, document.paths[path][method.toLowerCase()].responses[status]);
    for (const [name, ref] of Object.entries(documented.headers)) {
      const definition = resolve(document, ref);
      if (definition.required) {
        assert.ok(actual.headers.has(name), `${method} ${path} missing ${name}`);
      }
      if (Object.hasOwn(definition.schema, "const")) {
        assert.equal(actual.headers.get(name), definition.schema.const);
      }
    }
    if (documented.content) {
      const contentType = actual.headers.get("content-type").split(";", 1)[0];
      assert.ok(Object.hasOwn(documented.content, contentType), `${method} ${path} ${contentType}`);
      await actual.text();
    } else {
      assert.equal(await actual.text(), "");
    }
  }
});

test("OpenAPI GET and HEAD share a validator and revalidate the same document", async (t) => {
  const request = await setup(t);
  const path = "/openapi.json";
  const initial = await request(path);
  const etag = initial.headers.get("etag");
  const body = await initial.text();
  assert.match(etag, /^"[^"]+"$/);
  assert.equal(initial.headers.get("content-length"), String(Buffer.byteLength(body)));

  for (const method of ["GET", "HEAD"]) {
    const match = await request(path, { method, headers: { "If-None-Match": `"stale", W/${etag}` } });
    assert.equal(match.status, 304);
    assert.equal(match.headers.get("etag"), etag);
    assert.equal(match.headers.get("cache-control"), "private, no-cache");
    assert.equal(await match.text(), "");

    const miss = await request(path, { method, headers: { "If-None-Match": '"stale"' } });
    assert.equal(miss.status, 200);
    for (const name of ["content-type", "content-length", "etag", "cache-control"]) {
      assert.equal(miss.headers.get(name), initial.headers.get(name));
    }
    assert.equal(await miss.text(), method === "GET" ? body : "");
  }
});

test("unsupported methods on the OpenAPI endpoint advertise GET and HEAD", async (t) => {
  const request = await setup(t);
  const response = await request("/openapi.json", { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
  assert.deepEqual(await response.json(), { error: "Method not allowed" });
});
