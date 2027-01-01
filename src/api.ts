import { createRequestMetrics } from "./metrics.js";
import { openApiDocument } from "./openapi.js";
import { TextDecoder } from "node:util";
import { TaskIdempotency } from "./idempotency.js";
import { createHash, randomUUID } from "node:crypto";
import { pipeline, Readable } from "node:stream";
import { createServer } from "node:http";
import { createGzip } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";

import { openTaskDatabase, TaskStore } from "./task-store.js";
import type { Task } from "./task-store.js";

const maxBodyBytes = 4096;
const maxBatchBodyBytes = 32 * 1024;
const maxBatchItems = 50;
const openApiBody = JSON.stringify(openApiDocument);
const openApiETag = jsonETag(openApiBody);

function* taskExportLines(tasks: Iterable<Task>): Generator<string> {
  for (const task of tasks) {
    yield JSON.stringify(task) + "\n";
  }
}

function exportEncoding(acceptEncoding: string | undefined): "gzip" | "identity" | undefined {
  const weights = new Map<string, number>();
  for (const entry of (acceptEncoding ?? "").split(",")) {
    const match = /^(gzip|identity|\*)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(entry.trim());
    if (match) {
      const coding = match[1].toLowerCase();
      const weight = Number(match[2] ?? "1");
      weights.set(coding, Math.min(weights.get(coding) ?? 1, weight));
    }
  }

  const wildcard = weights.get("*");
  const gzip = weights.get("gzip") ?? wildcard ?? 0;
  const explicitIdentity = weights.get("identity");
  if (gzip > 0 && gzip >= (explicitIdentity ?? 0)) {
    return "gzip";
  }
  return (explicitIdentity ?? (wildcard === 0 ? 0 : 1)) > 0 ? "identity" : undefined;
}

const invalidAfter = "after must be a single non-negative safe integer";

function queryParameters(request: IncomingMessage): URLSearchParams {
  const target = request.url ?? "";
  const queryOffset = target.indexOf("?");
  return new URLSearchParams(queryOffset === -1 ? "" : target.slice(queryOffset + 1));
}

function parseTaskId(cursors: string[]): number | undefined {
  const text = cursors[0] ?? "0";
  const id = Number(text);
  if (cursors.length > 1 || !/^(0|[1-9]\d*)$/.test(text) || !Number.isSafeInteger(id)) {
    return undefined;
  }
  return id;
}

function exportTasks(request: IncomingMessage, response: ServerResponse, tasks: TaskStore): void {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "Method not allowed" }, { Allow: "GET, HEAD" });
    return;
  }

  response.setHeader("Vary", "Accept-Encoding");
  const encoding = exportEncoding(request.headers["accept-encoding"]);
  if (!encoding) {
    response.writeHead(406);
    response.end();
    return;
  }

  const query = queryParameters(request);
  const cursors = query.getAll("after");
  const after = parseTaskId(cursors);
  if (after === undefined) {
    sendJson(response, 400, { error: invalidAfter });
    return;
  }

  const upperBounds = query.getAll("through");
  const through = parseTaskId(upperBounds);
  if (through === undefined) {
    sendJson(response, 400, { error: "through must be a single non-negative safe integer" });
    return;
  }

  const snapshot = tasks.exportSnapshot(cursors.length ? after : undefined, upperBounds.length ? through : undefined);
  if (encoding === "gzip") {
    response.setHeader("Content-Encoding", "gzip");
  }
  response.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Content-Disposition": 'attachment; filename="tasks.ndjson"',
    "X-Export-Through": String(snapshot.through),
    "Cache-Control": "no-store",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }

  const lines = Readable.from(taskExportLines(snapshot.tasks), { objectMode: false, highWaterMark: 16 * 1024 });
  const streams = encoding === "gzip" ? [lines, createGzip(), response] : [lines, response];
  pipeline(streams, () => {
    // Pipeline closes the streams on errors, including client disconnects.
  });
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function sendTaskWriteError(response: ServerResponse, error: unknown): void {
  if (response.destroyed || response.headersSent) {
    return;
  }
  // Extended SQLite result codes keep the primary code in the low byte.
  const busy = error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR" &&
    "errcode" in error && typeof error.errcode === "number" && (error.errcode & 0xff) === 5;
  if (busy) {
    sendJson(response, 503, { error: "Task storage is busy" }, { "Retry-After": "1" });
    return;
  }
  sendJson(response, 500, { error: "Internal server error" });
}

function jsonETag(body: string): string {
  return '"' + createHash("sha256").update(body).digest("hex") + '"';
}

function matchesETag(header: string | undefined, etag: string, strong = false): boolean {
  const value = header?.trim() ?? "";
  if (value === "*") {
    return true;
  }

  // A quoted tag can contain a comma. Strong comparison rejects weak tags.
  const member = /[ \t]*(?:(W\/)?("[!#-~\x80-\xff]*"))?[ \t]*(?:,|$)/y;
  let matched = false;
  while (member.lastIndex < value.length) {
    const entry = member.exec(value);
    if (!entry) {
      return false;
    }
    matched ||= entry[2] === etag && (!strong || entry[1] === undefined);
  }
  return matched;
}

function sendRevalidatableJson(
  request: IncomingMessage,
  response: ServerResponse,
  body: string,
  etag: string,
  extraHeaders: Record<string, string> = {},
): void {
  const headers = { ...extraHeaders, ETag: etag, "Cache-Control": "private, no-cache" };
  if (matchesETag(request.headers["if-none-match"], etag)) {
    response.writeHead(304, headers);
    response.end();
    return;
  }
  response.writeHead(200, {
    ...headers,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(request.method === "HEAD" ? undefined : body);
}

function sendTaskList(
  request: IncomingMessage,
  response: ServerResponse,
  result: { tasks: Task[] },
  pageHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(result);
  sendRevalidatableJson(request, response, body, jsonETag(body), pageHeaders);
}

function listTasks(request: IncomingMessage, response: ServerResponse, tasks: TaskStore, search = false): void {
  const query = queryParameters(request);
  const limits = query.getAll("limit");
  const cursors = query.getAll("after");
  const ceilings = query.getAll("through");
  const orders = query.getAll("order");
  const floors = query.getAll("from");
  const terms = search ? query.getAll("q") : [];
  const term = terms[0]?.trim().normalize("NFC").toLowerCase();
  if (terms.length > 1 || (term !== undefined && (term.length === 0 || [...term].length > 120))) {
    sendJson(response, 400, { error: "q must be a single value containing 1 to 120 characters" });
    return;
  }
  const totals = query.getAll("includeTotal");
  const totalOption = totals[0] ?? "false";
  if (totals.length > 1 || (totalOption !== "false" && totalOption !== "true")) {
    sendJson(response, 400, { error: "includeTotal must be a single true or false value" });
    return;
  }
  const includeTotal = totalOption === "true";
  if (!search && !includeTotal && [limits, cursors, ceilings, orders, floors].every((values) => values.length === 0)) {
    sendTaskList(request, response, { tasks: tasks.values() });
    return;
  }

  const limitText = limits[0] ?? (search ? "20" : "50");
  const limit = Number(limitText);
  if (limits.length > 1 || !/^[1-9]\d{0,2}$/.test(limitText) || limit > 100) {
    sendJson(response, 400, { error: "limit must be a single integer from 1 to 100" });
    return;
  }
  const after = parseTaskId(cursors);
  if (after === undefined) {
    sendJson(response, 400, { error: invalidAfter });
    return;
  }
  const from = floors.length === 0 ? 1 : parseTaskId(floors);
  if (from === undefined || from === 0) {
    sendJson(response, 400, { error: "from must be a single positive safe integer" });
    return;
  }
  const order = orders[0] ?? "asc";
  if (orders.length > 1 || (order !== "asc" && order !== "desc")) {
    sendJson(response, 400, { error: "order must be asc or desc and may only be specified once" });
    return;
  }

  const pageHeaders: Record<string, string> = {};
  let through: number | undefined;
  if (ceilings.length > 0) {
    const requested = ceilings.length === 1 && ceilings[0] === "latest"
      ? Number.MAX_SAFE_INTEGER
      : parseTaskId(ceilings);
    if (requested === undefined) {
      sendJson(response, 400, { error: "through must be a single non-negative safe integer or latest" });
      return;
    }
    through = tasks.taskIdCeiling(requested);
    pageHeaders["X-Tasks-Through"] = String(through);
  }

  const options = { after: cursors.length ? after : undefined, from, limit, through, order, term } as const;
  const { total, ...page } = includeTotal
    ? tasks.pageWithTotal(options)
    : { ...tasks.page(options), total: undefined };
  if (total !== undefined) {
    pageHeaders["X-Total-Count"] = String(total);
  }
  if (page.nextAfter !== null) {
    const ceiling = through === undefined ? "" : `&through=${through}`;
    const descending = order === "desc" ? "&order=desc" : "";
    const floor = floors.length === 0 ? "" : `&from=${from}`;
    const count = includeTotal ? "&includeTotal=true" : "";
    const searchTerm = term === undefined ? "" : `&q=${encodeURIComponent(term)}`;
    pageHeaders.Link = `<?limit=${limit}&after=${page.nextAfter}${ceiling}${descending}${floor}${count}${searchTerm}>; rel="next"`;
  }
  sendTaskList(request, response, page, pageHeaders);
}

function acceptsJson(
  request: IncomingMessage,
  response: ServerResponse,
  expected: "application/json" | "application/x-ndjson" = "application/json",
): boolean {
  const mediaType = request.headers["content-type"]
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== expected) {
    sendJson(response, 415, { error: `Content-Type must be ${expected}` });
    return false;
  }

  return true;
}

function isValidIdempotencyKey(key: string | string[]): key is string {
  return typeof key === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(key);
}

async function readBody(
  request: IncomingMessage,
  response: ServerResponse,
  maxBytes: number,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      sendJson(response, 413, { error: `Request body exceeds ${maxBytes} bytes` }, { Connection: "close" });
      return;
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

async function readJsonBody(
  request: IncomingMessage,
  response: ServerResponse,
  maxBytes: number,
): Promise<unknown> {
  const body = await readBody(request, response, maxBytes);
  if (body === undefined) {
    return;
  }
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    sendJson(response, 400, { error: "Invalid JSON" });
    return;
  }
}

async function readNdjsonBody(request: IncomingMessage, response: ServerResponse): Promise<unknown[] | undefined> {
  const body = await readBody(request, response, maxBatchBodyBytes);
  if (body === undefined) {
    return;
  }
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    sendJson(response, 400, { error: "NDJSON must use valid UTF-8" });
    return;
  }

  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  if (lines.length < 1 || lines.length > maxBatchItems) {
    sendJson(response, 400, { error: "tasks must contain 1 to 50 items" });
    return;
  }

  const items: unknown[] = [];
  for (const [index, line] of lines.entries()) {
    try {
      items.push(JSON.parse(line));
    } catch {
      sendJson(response, 400, { error: "Invalid NDJSON", index });
      return;
    }
  }
  return items;
}

function taskTitle(data: unknown): string | undefined {
  const rawTitle =
    typeof data === "object" && data !== null && "title" in data ? data.title : undefined;
  const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
  return title.length > 0 && [...title].length <= 120 ? title : undefined;
}

async function readTaskTitle(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<string | undefined> {
  const data = await readJsonBody(request, response, maxBodyBytes);
  if (data === undefined) {
    return;
  }
  const title = taskTitle(data);
  if (title === undefined) {
    sendJson(response, 400, { error: "title must contain 1 to 120 characters" });
  }
  return title;
}

function idempotencyHeaders(result: { status: "created" | "replayed"; expiresAt: number }): Record<string, string> {
  return {
    "Idempotency-Replayed": String(result.status === "replayed"),
    "Idempotency-Expires-At": new Date(result.expiresAt).toISOString(),
  };
}

async function createTask(
  request: IncomingMessage,
  response: ServerResponse,
  tasks: TaskStore,
  idempotency: TaskIdempotency<Task>,
): Promise<void> {
  if (!acceptsJson(request, response)) {
    return;
  }

  const key = request.headers["idempotency-key"];
  if (key !== undefined && !isValidIdempotencyKey(key)) {
    sendJson(response, 400, { error: "Invalid Idempotency-Key" });
    return;
  }

  const title = await readTaskTitle(request, response);
  if (title === undefined) {
    return;
  }

  const registerTask = () => tasks.create(title);

  if (key === undefined) {
    const task = registerTask();
    sendJson(response, 201, task, { Location: `/tasks/${task.id}` });
    return;
  }

  const result = idempotency.create(key, title, registerTask);
  if (result.status === "conflict") {
    sendJson(response, 409, { error: "Idempotency-Key was already used for another title" });
    return;
  }
  if (result.status === "full") {
    sendJson(response, 503, { error: "Idempotency-Key capacity reached" }, { "Retry-After": String(result.retryAfterSeconds) });
    return;
  }
  sendJson(response, 201, result.value, {
    Location: `/tasks/${result.value.id}`,
    ...idempotencyHeaders(result),
  });
}

function writeTask<T>(
  request: IncomingMessage, response: ServerResponse, tasks: TaskStore, id: number, write: () => T,
): T | undefined {
  const ifMatch = request.headers["if-match"];
  if (ifMatch === undefined) {
    return write();
  }
  const result = tasks.writeIfCurrent(id, (task) => matchesETag(ifMatch, jsonETag(JSON.stringify(task)), true), write);
  if (result.status === "written") {
    return result.value;
  }
  if (result.status === "stale") {
    sendJson(response, 412, { error: "If-Match does not match the current task" });
  } else {
    sendJson(response, 404, { error: "Not found" });
  }
}

async function updateTask(request: IncomingMessage, response: ServerResponse, tasks: TaskStore, id: number): Promise<void> {
  if (!tasks.get(id)) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }
  if (!acceptsJson(request, response)) {
    return;
  }
  const title = await readTaskTitle(request, response);
  if (title === undefined) {
    return;
  }
  const task = writeTask(request, response, tasks, id, () => tasks.update(id, title));
  if (task) {
    sendJson(response, 200, task, { ETag: jsonETag(JSON.stringify(task)) });
  } else if (!response.headersSent) {
    sendJson(response, 404, { error: "Not found" });
  }
}

function taskDetail(request: IncomingMessage, response: ServerResponse, tasks: TaskStore, id: number): void {
  switch (request.method) {
    case "GET":
    case "HEAD": {
      const task = tasks.get(id);
      if (task) {
        const body = JSON.stringify(task);
        sendRevalidatableJson(request, response, body, jsonETag(body));
        return;
      }
      break;
    }
    case "PATCH":
      void updateTask(request, response, tasks, id).catch((error: unknown) => sendTaskWriteError(response, error));
      return;
    case "DELETE":
      try {
        if (writeTask(request, response, tasks, id, () => tasks.delete(id))) {
          response.writeHead(204).end();
          return;
        }
      } catch (error) {
        sendTaskWriteError(response, error);
        return;
      }
      if (response.headersSent) {
        return;
      }
      break;
    default:
      sendJson(response, 405, { error: "Method not allowed" }, { Allow: "GET, HEAD, PATCH, DELETE" });
      return;
  }
  sendJson(response, 404, { error: "Not found" });
}

async function createTaskBatch(
  request: IncomingMessage,
  response: ServerResponse,
  registerTasks: (titles: string[]) => Task[],
  idempotency: TaskIdempotency<Task[]>,
  format: "json" | "ndjson",
): Promise<void> {
  const importing = format === "ndjson";
  if (!acceptsJson(request, response, importing ? "application/x-ndjson" : "application/json")) {
    return;
  }
  const key = request.headers["idempotency-key"];
  if (key !== undefined && !isValidIdempotencyKey(key)) {
    sendJson(response, 400, { error: "Invalid Idempotency-Key" });
    return;
  }

  const data = importing
    ? await readNdjsonBody(request, response)
    : await readJsonBody(request, response, maxBatchBodyBytes);
  if (data === undefined) {
    return;
  }
  const items = importing ? data
    : typeof data === "object" && data !== null && "tasks" in data ? data.tasks : undefined;
  if (!Array.isArray(items) || items.length < 1 || items.length > maxBatchItems) {
    sendJson(response, 400, { error: "tasks must contain 1 to 50 items" });
    return;
  }

  const titles: string[] = [];
  for (const [index, item] of items.entries()) {
    const title = taskTitle(item);
    if (title === undefined) {
      sendJson(response, 400, { error: "title must contain 1 to 120 characters", index });
      return;
    }
    titles.push(title);
  }

  if (key === undefined) {
    sendJson(response, 201, { tasks: registerTasks(titles) });
    return;
  }
  const result = idempotency.create(key, JSON.stringify(titles), () => registerTasks(titles));
  if (result.status === "conflict") {
    sendJson(response, 409, { error: "Idempotency-Key was already used for another batch" });
    return;
  }
  if (result.status === "full") {
    sendJson(response, 503, { error: "Idempotency-Key capacity reached" }, { "Retry-After": String(result.retryAfterSeconds) });
    return;
  }
  sendJson(response, 201, { tasks: result.value }, idempotencyHeaders(result));
}

export function createApi(databasePath = ":memory:") {
  const database = openTaskDatabase(databasePath);
  const tasks = new TaskStore(database);
  const metrics = createRequestMetrics(Object.keys(openApiDocument.paths).filter((path) => path !== "/metrics"));
  const idempotency = new TaskIdempotency<Task>(database, "single");
  const importIdempotency = new TaskIdempotency<Task[]>(database, "import");
  const batchIdempotency = new TaskIdempotency<Task[]>(database, "batch");

  function registerBatch(titles: string[]): Task[] {
    return tasks.createBatch(titles);
  }

  function handleRequest(request: IncomingMessage, response: ServerResponse): void {
    response.setHeader("X-Request-ID", randomUUID());
    const path = request.url?.split("?", 1)[0];
    const taskId = Number(/^\/tasks\/([1-9]\d*)$/.exec(path ?? "")?.[1]);
    const isTaskDetail = Number.isSafeInteger(taskId);
    if (path !== "/metrics") {
      metrics.observe(response, isTaskDetail ? "/tasks/{id}" : path);
    }
    if (path === "/health") {
      if (request.method === "GET") {
        sendJson(response, 200, { status: "ok" });
      } else {
        sendJson(response, 405, { error: "Method not allowed" }, { Allow: "GET" });
      }
      return;
    }

    if (path === "/ready") {
      const headers = { "Cache-Control": "no-store" };
      if (request.method !== "GET" && request.method !== "HEAD") {
        sendJson(response, 405, { error: "Method not allowed" }, { ...headers, Allow: "GET, HEAD" });
        return;
      }

      try {
        database.prepare("SELECT id, title_json FROM tasks LIMIT 1").get();
      } catch {
        sendJson(response, 503, { status: "unavailable" }, headers);
        return;
      }
      sendJson(response, 200, { status: "ready" }, headers);
      return;
    }

    if (path === "/tasks/batch" || path === "/tasks/import") {
      if (request.method !== "POST") {
        sendJson(response, 405, { error: "Method not allowed" }, { Allow: "POST" });
        return;
      }
      const importing = path === "/tasks/import";
      const store = importing ? importIdempotency : batchIdempotency;
      void createTaskBatch(request, response, registerBatch, store, importing ? "ndjson" : "json")
        .catch((error: unknown) => sendTaskWriteError(response, error));
      return;
    }

    if (path === "/metrics") {
      const headers = { "Cache-Control": "no-store" };
      if (request.method === "GET") {
        sendJson(response, 200, metrics.snapshot(), headers);
      } else if (request.method === "HEAD") {
        response.writeHead(200, { ...headers, "Content-Type": "application/json; charset=utf-8" });
        response.end();
      } else {
        sendJson(response, 405, { error: "Method not allowed" }, { ...headers, Allow: "GET, HEAD" });
      }
      return;
    }

    if (path === "/openapi.json") {
      if (request.method === "GET" || request.method === "HEAD") {
        sendRevalidatableJson(request, response, openApiBody, openApiETag);
      } else {
        sendJson(response, 405, { error: "Method not allowed" }, { Allow: "GET, HEAD" });
      }
      return;
    }

    if (path === "/tasks/export") {
      exportTasks(request, response, tasks);
      return;
    }

    if (path === "/tasks/search") {
      if (request.method === "GET" || request.method === "HEAD") {
        listTasks(request, response, tasks, true);
      } else {
        sendJson(response, 405, { error: "Method not allowed" }, { Allow: "GET, HEAD" });
      }
      return;
    }

    if (path === "/tasks") {
      if (request.method === "GET" || request.method === "HEAD") {
        listTasks(request, response, tasks);
      } else if (request.method === "POST") {
        void createTask(request, response, tasks, idempotency)
          .catch((error: unknown) => sendTaskWriteError(response, error));
      } else {
        sendJson(response, 405, { error: "Method not allowed" }, { Allow: "GET, HEAD, POST" });
      }
      return;
    }

    if (isTaskDetail) {
      taskDetail(request, response, tasks, taskId);
      return;
    }
    sendJson(response, 404, { error: "Not found" });
  }

  const server = createServer((request, response) => {
    try {
      handleRequest(request, response);
    } catch {
      if (!response.destroyed && !response.headersSent) {
        sendJson(response, 500, { error: "Internal server error" });
      } else {
        response.destroy();
      }
    }
  });
  server.once("close", () => database.close());
  return server;
}
