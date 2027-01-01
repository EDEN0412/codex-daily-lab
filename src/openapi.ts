const schema = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const response = (name: string) => ({ $ref: `#/components/responses/${name}` });
const header = (name: string) => ({ $ref: `#/components/headers/${name}` });

const requestIdHeaders = { "X-Request-ID": header("RequestId") };
const createdHeaders = {
  ...requestIdHeaders,
  "Idempotency-Replayed": header("IdempotencyReplayed"),
  "Idempotency-Expires-At": header("IdempotencyExpiresAt"),
};
const singleTaskCreatedHeaders = { ...createdHeaders, Location: header("TaskLocation") };
const taskDetailHeaders = {
  ...requestIdHeaders,
  ETag: { description: "Validator for the task representation", required: true, schema: { type: "string" } },
  "Cache-Control": header("TaskListCacheControl"),
};
const taskDetailSuccessHeaders = { ...taskDetailHeaders, "Content-Length": header("TaskListContentLength") };
const taskUpdatedHeaders = { ...requestIdHeaders, ETag: taskDetailHeaders.ETag };
const taskNotModified = { description: "Task unchanged. No response body.", headers: taskDetailHeaders };
const retryAfterHeaders = { ...requestIdHeaders, "Retry-After": header("TaskWriteRetryAfter") };
const taskIdParameter = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
};
const ifMatchParameter = {
  name: "If-Match",
  in: "header",
  description: "Require a matching strong task ETag, or use * to require an existing task.",
  schema: { type: "string" },
};
const taskListHeaders = {
  ...requestIdHeaders,
  ETag: header("TaskListETag"),
  Link: header("TaskListNextLink"),
  "X-Tasks-Through": header("TaskListThrough"),
  "X-Total-Count": header("TaskListTotal"),
  "Cache-Control": header("TaskListCacheControl"),
};
const noStoreHeaders = { ...requestIdHeaders, "Cache-Control": header("NoStore") };
const openApiCacheHeaders = {
  ...requestIdHeaders,
  ETag: { description: "Validator for the OpenAPI document", required: true, schema: { type: "string" } },
  "Cache-Control": header("TaskListCacheControl"),
};
const openApiSuccessHeaders = { ...openApiCacheHeaders, "Content-Length": header("TaskListContentLength") };
const openApiNotModified = { description: "OpenAPI document unchanged. No response body.", headers: openApiCacheHeaders };
const exportHeaders = {
  ...requestIdHeaders,
  "Content-Disposition": header("ExportDisposition"),
  "Content-Encoding": header("ExportEncoding"),
  Vary: header("ExportVary"),
  "X-Export-Through": header("ExportThrough"),
  "Cache-Control": header("NoStore"),
};

function jsonResponse(description: string, schemaName: string, headers = requestIdHeaders) {
  return {
    description,
    headers,
    content: { "application/json": { schema: schema(schemaName) } },
  };
}

const creationErrors = {
  "400": response("InvalidInput"),
  "409": response("IdempotencyConflict"),
  "413": response("BodyTooLarge"),
  "415": response("UnsupportedMediaType"),
  "500": response("InternalError"),
  "503": response("TaskCreationUnavailable"),
};
const exportParameters = [
  { $ref: "#/components/parameters/ExportAcceptEncoding" },
  { $ref: "#/components/parameters/TaskAfter" },
  { $ref: "#/components/parameters/ExportThrough" },
];
const idempotencyParameter = { $ref: "#/components/parameters/IdempotencyKey" };

const ifNoneMatchParameter = {
  name: "If-None-Match",
  in: "header",
  description: "Previously received ETag values for this representation. A match returns 304.",
  schema: { type: "string" },
};
const taskPageLimit = {
  name: "limit",
  in: "query",
  description: "Maximum tasks per page. Use decimal digits.",
  schema: { type: "integer", minimum: 1, maximum: 100 },
};
const taskListParameters = [
  ifNoneMatchParameter,
  {
    name: "includeTotal",
    in: "query",
    description: "Set to true to return X-Total-Count and request a page.",
    schema: { type: "boolean", default: false },
  },
  { ...taskPageLimit, description: "Maximum tasks per page. Defaults to 50 for a page request without limit." },
  {
    name: "after",
    in: "query",
    description: "Exclusive cursor. Use nextAfter from the previous page. Returns IDs above the cursor in ascending order or below it in descending order.",
    schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    name: "order",
    in: "query",
    description: "Sort a page by task ID. Omit after for the first descending page.",
    schema: { type: "string", enum: ["asc", "desc"], default: "asc" },
  },
  {
    name: "from",
    in: "query",
    description: "Inclusive minimum task ID in either sort order. Next-page links carry this value forward.",
    schema: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    name: "through",
    in: "query",
    description: "Inclusive task ID ceiling. Use latest to pin the current maximum ID, or reuse X-Tasks-Through.",
    schema: {
      oneOf: [
        { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        { type: "string", const: "latest" },
      ],
    },
  },
];
const taskListSuccessHeaders = { ...taskListHeaders, "Content-Length": header("TaskListContentLength") };
const taskListNotModified = { description: "Task list unchanged. No response body.", headers: taskListHeaders };
const taskSearchParameters = [
  ...taskListParameters.map((parameter) => parameter.name === "limit"
    ? { ...taskPageLimit, schema: { ...taskPageLimit.schema, default: 20 } }
    : parameter),
  {
    name: "q",
    in: "query",
    description: "Literal title substring, matched after NFC normalization and lowercasing. Searches all titles if omitted.",
    schema: { type: "string", minLength: 1, maxLength: 120 },
  },
];

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Codex Daily Lab API",
    version: "0.1.0",
    description: "Task management API. Unknown paths return 404. Unsupported methods return 405 with an Allow header.",
  },
  paths: {
    "/health": {
      get: {
        operationId: "getHealth",
        summary: "Check that the HTTP server responds",
        responses: { "200": jsonResponse("Service is running", "Health") },
      },
    },
    "/ready": {
      get: {
        operationId: "getReadiness",
        summary: "Check that the API can read the SQLite task table",
        responses: {
          "200": jsonResponse("Task storage is readable", "Ready", noStoreHeaders),
          "503": jsonResponse("Task storage is unavailable", "Unavailable", noStoreHeaders),
        },
      },
      head: {
        operationId: "getReadinessHeaders",
        summary: "Check task storage readiness without a response body",
        responses: {
          "200": { description: "Task storage is readable", headers: noStoreHeaders },
          "503": { description: "Task storage is unavailable", headers: noStoreHeaders },
        },
      },
    },
    "/tasks": {
      get: {
        operationId: "listTasks",
        summary: "List tasks by ID",
        description: "Provide limit, after, from, through, order, or includeTotal=true to request a page. Otherwise, the response contains all tasks in ascending ID order without a cursor.",
        parameters: taskListParameters,
        responses: {
          "200": jsonResponse("Task list or a page with the next cursor", "TaskListResult", taskListSuccessHeaders),
          "304": taskListNotModified,
          "400": response("InvalidPagination"),
          "500": response("InternalError"),
        },
      },
      head: {
        operationId: "getTaskListHeaders",
        summary: "Get task list or page metadata without the response body",
        parameters: taskListParameters,
        responses: {
          "200": { description: "Headers of the corresponding GET response", headers: taskListSuccessHeaders },
          "304": taskListNotModified,
          "400": { description: "Invalid pagination without a response body", headers: requestIdHeaders },
          "500": { description: "Internal error without a response body", headers: requestIdHeaders },
        },
      },
      post: {
        operationId: "createTask",
        summary: "Create one task",
        parameters: [idempotencyParameter],
        requestBody: {
          required: true,
          description: "JSON request body, at most 4 KiB.",
          content: { "application/json": { schema: schema("TaskInput") } },
        },
        responses: {
          "201": jsonResponse("Created task or original result of a retry", "Task", singleTaskCreatedHeaders),
          ...creationErrors,
        },
      },
    },
    "/tasks/{id}": {
      get: {
        operationId: "getTask",
        summary: "Retrieve a task",
        parameters: [taskIdParameter, ifNoneMatchParameter],
        responses: {
          "200": jsonResponse("Task", "Task", taskDetailSuccessHeaders),
          "304": taskNotModified,
          "404": response("TaskNotFound"),
          "500": response("InternalError"),
        },
      },
      head: {
        operationId: "getTaskHeaders",
        summary: "Get task headers",
        parameters: [taskIdParameter, ifNoneMatchParameter],
        responses: {
          "200": { description: "Headers of the corresponding GET response", headers: taskDetailSuccessHeaders },
          "304": taskNotModified,
          "404": { description: "Task not found", headers: requestIdHeaders },
          "500": { description: "Internal error", headers: requestIdHeaders },
        },
      },
      patch: {
        operationId: "updateTask",
        summary: "Update a task title",
        parameters: [taskIdParameter, ifMatchParameter],
        requestBody: {
          required: true,
          description: "JSON request body, at most 4 KiB.",
          content: { "application/json": { schema: schema("TaskInput") } },
        },
        responses: {
          "200": jsonResponse("Updated task", "Task", taskUpdatedHeaders),
          "400": response("InvalidInput"),
          "404": response("TaskNotFound"),
          "412": response("TaskPreconditionFailed"),
          "413": response("BodyTooLarge"),
          "415": response("UnsupportedMediaType"),
          "500": response("InternalError"),
          "503": response("TaskStorageBusy"),
        },
      },
      delete: {
        operationId: "deleteTask",
        summary: "Delete a task",
        parameters: [taskIdParameter, ifMatchParameter],
        responses: {
          "204": { description: "Deleted task", headers: requestIdHeaders },
          "404": response("TaskNotFound"),
          "412": response("TaskPreconditionFailed"),
          "500": response("InternalError"),
          "503": response("TaskStorageBusy"),
        },
      },
    },
    "/tasks/search": {
      get: {
        operationId: "searchTasks",
        summary: "Find tasks by title",
        parameters: taskSearchParameters,
        responses: {
          "200": jsonResponse("Matching tasks and next cursor", "TaskPage", taskListSuccessHeaders),
          "304": taskListNotModified,
          "400": response("InvalidPagination"),
          "500": response("InternalError"),
        },
      },
      head: {
        operationId: "getTaskSearchHeaders",
        summary: "Get task search metadata without the response body",
        parameters: taskSearchParameters,
        responses: {
          "200": { description: "Headers of the corresponding search response", headers: taskListSuccessHeaders },
          "304": taskListNotModified,
          "400": { description: "Invalid search query without a response body", headers: requestIdHeaders },
          "500": { description: "Internal error without a response body", headers: requestIdHeaders },
        },
      },
    },
    "/tasks/batch": {
      post: {
        operationId: "createTaskBatch",
        summary: "Create up to 50 tasks atomically",
        parameters: [idempotencyParameter],
        requestBody: {
          required: true,
          description: "JSON request body, at most 32 KiB. Every task must be valid before saving.",
          content: { "application/json": { schema: schema("TaskBatchInput") } },
        },
        responses: {
          "201": jsonResponse("Created tasks in input order or original result of a retry", "TaskList", createdHeaders),
          ...creationErrors,
        },
      },
    },
    "/tasks/import": {
      post: {
        operationId: "importTasks",
        summary: "Import up to 50 tasks from NDJSON",
        parameters: [idempotencyParameter],
        requestBody: {
          required: true,
          description: "UTF-8 NDJSON, 1 to 50 records, at most 32 KiB. New IDs are allocated. All records must be valid.",
          content: {
            "application/x-ndjson": {
              schema: { type: "string" },
              example: '{"title":"First task"}\n{"id":10,"title":"Second task"}\n',
            },
          },
        },
        responses: {
          "201": jsonResponse("Imported tasks in input order or original result of a retry", "TaskList", createdHeaders),
          ...creationErrors,
        },
      },
    },
    "/tasks/export": {
      get: {
        operationId: "exportTasks",
        summary: "Download tasks as NDJSON, optionally starting after a task ID",
        parameters: exportParameters,
        responses: {
          "200": {
            description: "UTF-8 NDJSON streamed in ascending ID order, one task per line. Tasks inserted after the export starts are excluded. May be empty.",
            headers: exportHeaders,
            content: {
              "application/x-ndjson": {
                schema: { type: "string" },
                example: '{"id":1,"title":"First task"}\n',
              },
            },
          },
          "400": response("InvalidPagination"),
          "406": response("ExportEncodingUnavailable"),
          "500": response("InternalError"),
        },
      },
      head: {
        operationId: "getExportHeaders",
        summary: "Get NDJSON download headers",
        parameters: exportParameters,
        responses: {
          "200": { description: "Download headers without a response body", headers: exportHeaders },
          "400": { description: "Invalid task ID bound without a response body", headers: requestIdHeaders },
          "406": response("ExportEncodingUnavailable"),
          "500": { description: "Internal error without a response body", headers: requestIdHeaders },
        },
      },
    },
    "/metrics": {
      get: {
        operationId: "getRequestMetrics",
        summary: "Read aggregate and per-route request metrics for this server instance",
        responses: { "200": jsonResponse("In-memory metrics since server startup", "RequestMetrics", noStoreHeaders) },
      },
      head: {
        operationId: "getMetricsHeaders",
        summary: "Get request metrics headers",
        responses: { "200": { description: "Metrics headers without a response body", headers: noStoreHeaders } },
      },
    },
    "/openapi.json": {
      get: {
        operationId: "getOpenApiDocument",
        summary: "Read the OpenAPI document",
        parameters: [ifNoneMatchParameter],
        responses: {
          "200": jsonResponse("OpenAPI 3.1 document", "OpenApiDocument", openApiSuccessHeaders),
          "304": openApiNotModified,
        },
      },
      head: {
        operationId: "getOpenApiHeaders",
        summary: "Get the OpenAPI document headers",
        parameters: [ifNoneMatchParameter],
        responses: {
          "200": { description: "JSON document headers without a response body", headers: openApiSuccessHeaders },
          "304": openApiNotModified,
        },
      },
    },
  },
  components: {
    schemas: {
      Health: {
        type: "object",
        required: ["status"],
        properties: { status: { type: "string", const: "ok" } },
      },
      Ready: {
        type: "object",
        required: ["status"],
        properties: { status: { type: "string", const: "ready" } },
      },
      Unavailable: {
        type: "object",
        required: ["status"],
        properties: { status: { type: "string", const: "unavailable" } },
      },
      RequestMetrics: {
        allOf: [
          schema("RequestTotals"),
          {
            type: "object",
            required: ["routes"],
            properties: {
              routes: {
                type: "object",
                description: "Counters per documented path except /metrics. Unknown paths share the unmatched bucket.",
                required: ["unmatched"],
                additionalProperties: schema("RequestTotals"),
              },
            },
          },
        ],
      },
      RequestTotals: {
        type: "object",
        required: ["requests", "responseTimeMs"],
        properties: {
          requests: {
            type: "object",
            required: ["completed", "aborted", "clientErrors", "serverErrors", "errorRate"],
            properties: {
              completed: { type: "integer", minimum: 0 },
              aborted: { type: "integer", minimum: 0 },
              clientErrors: { type: "integer", minimum: 0, description: "Completed responses with status 4xx." },
              serverErrors: { type: "integer", minimum: 0, description: "Completed responses with status 5xx." },
              errorRate: {
                type: "number", minimum: 0, maximum: 1,
                description: "Fraction of completed responses with status 4xx or 5xx, or zero before the first completion.",
              },
            },
          },
          responseTimeMs: {
            type: "object",
            description: "Time from receipt by the HTTP request handler to completion. Average, maximum, and counts start at zero.",
            required: ["average", "max", "buckets"],
            properties: {
              average: { type: "number", minimum: 0 },
              max: { type: "number", minimum: 0 },
              buckets: {
                type: "array",
                description: "Non-cumulative counts, ordered by inclusive upper bound. Each completed response is counted once.",
                items: {
                  type: "object",
                  required: ["upperBoundMs", "count"],
                  properties: {
                    upperBoundMs: {
                      type: ["integer", "null"],
                      minimum: 1,
                      description: "Inclusive upper bound in milliseconds. Null represents the final open-ended bucket.",
                    },
                    count: { type: "integer", minimum: 0 },
                  },
                },
              },
            },
          },
        },
      },
      Task: {
        type: "object",
        required: ["id", "title"],
        properties: {
          id: { type: "integer", minimum: 1 },
          title: { type: "string", minLength: 1, maxLength: 120 },
        },
      },
      TaskInput: {
        type: "object",
        required: ["title"],
        properties: {
          title: { type: "string", description: "1 to 120 Unicode code points after trimming whitespace." },
        },
      },
      TaskList: {
        type: "object",
        required: ["tasks"],
        properties: { tasks: { type: "array", items: schema("Task") } },
      },
      TaskListResult: {
        oneOf: [
          { allOf: [schema("TaskList"), { not: { required: ["nextAfter"] } }] },
          schema("TaskPage"),
        ],
      },
      TaskPage: {
        allOf: [
          schema("TaskList"),
          {
            type: "object",
            required: ["nextAfter"],
            properties: {
              nextAfter: {
                type: ["integer", "null"],
                minimum: 1,
                description: "Pass this ID as after to continue. Null indicates the last page.",
              },
            },
          },
        ],
      },
      TaskBatchInput: {
        type: "object",
        required: ["tasks"],
        properties: { tasks: { type: "array", minItems: 1, maxItems: 50, items: schema("TaskInput") } },
      },
      ErrorResponse: {
        type: "object",
        required: ["error"],
        properties: {
          error: { type: "string" },
          index: { type: "integer", minimum: 0, description: "Index of the invalid task or NDJSON line, when applicable." },
        },
      },
      OpenApiDocument: { type: "object", required: ["openapi", "info", "paths"] },
    },
    parameters: {
      TaskAfter: {
        name: "after",
        in: "query",
        description: "Exclusive task ID cursor in decimal digits. Use nextAfter when paging, or the last complete record ID when resuming an export.",
        schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
      ExportThrough: {
        name: "through",
        in: "query",
        description: "Inclusive task ID ceiling. Reuse X-Export-Through to resume the same export. A bound at or below after produces an empty response.",
        schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
      ExportAcceptEncoding: {
        name: "Accept-Encoding",
        in: "header",
        description: "Supports gzip and identity, with optional quality weights. Defaults to identity when omitted.",
        schema: { type: "string" },
      },
      IdempotencyKey: {
        name: "Idempotency-Key",
        in: "header",
        required: false,
        description: "Scoped to the operation and valid for 10 minutes. Reusing it with an equivalent title or ordered title list replays the original result.",
        schema: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$" },
      },
    },
    headers: {
      TaskWriteRetryAfter: {
        description: "Suggested retry delay in seconds for SQLite contention or idempotency key capacity",
        schema: { type: "integer", minimum: 1 },
      },
      TaskLocation: {
        description: "Relative URL for the created task",
        required: true,
        schema: { type: "string", format: "uri-reference" },
      },
      RequestId: {
        description: "Server-generated request identifier",
        required: true,
        schema: { type: "string", format: "uuid" },
      },
      IdempotencyExpiresAt: {
        description: "UTC expiration of the idempotency key. Present on successful keyed writes and replays.",
        schema: { type: "string", format: "date-time" },
      },
      IdempotencyReplayed: {
        description: "Present when the request uses an idempotency key",
        schema: { type: "string", enum: ["true", "false"] },
      },
      TaskListThrough: {
        description: "Effective maximum ID when through is specified. Next-page links carry this value forward, including after deletions.",
        schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
      TaskListTotal: {
        description: "Total matching tasks in the inclusive ID range, ignoring after and limit. Present when includeTotal=true.",
        schema: { type: "integer", minimum: 0 },
      },
      TaskListNextLink: {
        description: 'When a next page exists, a relative link with rel="next", resolved against the current request URL.',
        schema: { type: "string" },
      },
      TaskListContentLength: {
        description: "Length of the corresponding GET response body in bytes",
        required: true,
        schema: { type: "integer", minimum: 0 },
      },
      TaskListETag: {
        description: "Validator for the returned task list or page",
        required: true,
        schema: { type: "string" },
      },
      TaskListCacheControl: {
        description: "Private clients can store this response and must revalidate it before reuse",
        required: true,
        schema: { type: "string", const: "private, no-cache" },
      },
      ExportEncoding: {
        description: "Present when the NDJSON response uses gzip compression.",
        schema: { type: "string", enum: ["gzip"] },
      },
      ExportThrough: {
        description: "Effective inclusive ID ceiling, or 0 before any ID has been assigned. Deletions do not lower it. Present on GET and HEAD.",
        required: true,
        schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
      ExportVary: {
        description: "The response can vary with the requested content coding.",
        required: true,
        schema: { type: "string", const: "Accept-Encoding" },
      },
      ExportDisposition: {
        description: "Suggested download file name",
        required: true,
        schema: { type: "string", const: 'attachment; filename="tasks.ndjson"' },
      },
      NoStore: {
        description: "Response caching policy",
        required: true,
        schema: { type: "string", const: "no-store" },
      },
    },
    responses: {
      TaskNotFound: jsonResponse("Task not found", "ErrorResponse"),
      TaskPreconditionFailed: jsonResponse("If-Match does not match the current task", "ErrorResponse"),
      ExportEncodingUnavailable: {
        description: "The client accepts neither gzip nor an uncompressed response.",
        headers: { ...requestIdHeaders, Vary: header("ExportVary") },
      },
      InvalidPagination: jsonResponse("Malformed, duplicate, or out-of-range pagination parameters", "ErrorResponse"),
      InvalidInput: jsonResponse("Invalid body, task, or idempotency key", "ErrorResponse"),
      IdempotencyConflict: jsonResponse("The key was already used with a different payload", "ErrorResponse"),
      BodyTooLarge: jsonResponse("Request body exceeds the byte limit", "ErrorResponse"),
      UnsupportedMediaType: jsonResponse("Unexpected or missing Content-Type", "ErrorResponse"),
      InternalError: jsonResponse("Internal server or storage error", "ErrorResponse"),
      TaskCreationUnavailable: jsonResponse("Task storage is busy or the operation has 1,000 active idempotency keys", "ErrorResponse", retryAfterHeaders),
      TaskStorageBusy: jsonResponse("Task storage is temporarily busy. Retry after the suggested delay.", "ErrorResponse", retryAfterHeaders),
    },
  },
};
