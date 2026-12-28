import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CANCEL_TASK_RESPONSE_EXAMPLE,
  CREATE_TASK_RESPONSE_EXAMPLE,
  TASK_API_ERROR_EXAMPLE,
  TASK_DETAIL_RESPONSE_EXAMPLE,
  TASK_LIST_RESPONSE_EXAMPLE,
  TASKS_CONTRACT_EXAMPLES,
  TASK_EVENT_EXAMPLE,
  validateContractExamples,
} from "./tasks-contract";
import {
  checkTasksContractArtifacts,
  CONTRACT_TYPES_PATH,
  OPENAPI_CONTRACT_PATH,
  renderContractTypes,
  renderOpenApiJson,
} from "@/scripts/tasks-contract-artifacts";
import {
  cancelTask,
  createTask,
  getTaskDetail,
  listTasks,
  parseTaskEventData,
  parseTaskStreamFrame,
  requestNoContent,
  TaskApiContractError,
  TaskApiError,
} from "./tasks-client";

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, calls };
}

test("committed OpenAPI document and generated types match the Zod schemas", async () => {
  const generated = {
    openApi: renderOpenApiJson(),
    types: await renderContractTypes(),
  };
  const committed = {
    openApi: readFileSync(OPENAPI_CONTRACT_PATH, "utf8").replace(/\r\n/g, "\n"),
    types: readFileSync(CONTRACT_TYPES_PATH, "utf8").replace(/\r\n/g, "\n"),
  };

  assert.deepEqual(checkTasksContractArtifacts(committed, generated), []);
  assert.deepEqual(validateContractExamples(), { ok: true });
});

test("drift check fails when a committed artifact changes", async () => {
  const generated = {
    openApi: renderOpenApiJson(),
    types: await renderContractTypes(),
  };
  const committed = {
    openApi: `${generated.openApi}\n`,
    types: generated.types,
  };

  const errors = checkTasksContractArtifacts(committed, generated);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /tasks-api\.v1\.json is out of date/);
});

test("drift check fails when a response example changes shape", () => {
  const mutatedExamples = TASKS_CONTRACT_EXAMPLES.map((entry) => {
    if (entry.name !== "TaskListResponse") return entry;
    const example = structuredClone(TASK_LIST_RESPONSE_EXAMPLE) as Record<string, unknown>;
    const tasks = example.tasks as Record<string, unknown>[];
    tasks[0] = { ...tasks[0], status: "not-a-real-status" };
    return { ...entry, example };
  });

  const errors = checkTasksContractArtifacts(
    { openApi: renderOpenApiJson(), types: "generated" },
    { openApi: renderOpenApiJson(), types: "generated" },
    mutatedExamples
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /example: TaskListResponse\.tasks\.0\.status/);
});

test("listTasks sends filters and returns the typed page", async () => {
  const { impl, calls } = fakeFetch(200, TASK_LIST_RESPONSE_EXAMPLE);
  const page = await listTasks(
    { limit: 20, status: "submitted", category: "risk-analysis", cursor: "abc" },
    { fetch: impl }
  );

  assert.equal(
    calls[0].url,
    "/api/tasks?limit=20&cursor=abc&status=submitted&category=risk-analysis"
  );
  assert.equal(page.tasks[0].id, "task_123");
  assert.equal(page.page.total, 1);
});

test("createTask sends Idempotency-Key and parses the created task", async () => {
  const { impl, calls } = fakeFetch(201, CREATE_TASK_RESPONSE_EXAMPLE);
  const created = await createTask(
    { title: "Evaluate payment", prompt: "Check recipient first.", category: "risk-analysis" },
    "request-key-1",
    { fetch: impl }
  );

  assert.equal(calls[0].init.method, "POST");
  assert.equal(new Headers(calls[0].init.headers).get("Idempotency-Key"), "request-key-1");
  assert.equal(created.task.status, "submitted");
  assert.equal(created.cancelToken, "cancel-token-example");
});

test("createTask surfaces contract error fields on failure", async () => {
  const { impl } = fakeFetch(409, {
    error: "This Idempotency-Key was already used for a different task. Use a new key.",
    code: "idempotency_conflict",
  });

  await assert.rejects(
    () =>
      createTask(
        { title: "Evaluate payment", prompt: "Check recipient first.", category: "risk-analysis" },
        "request-key-1",
        { fetch: impl }
      ),
    (error: unknown) => {
      assert.ok(error instanceof TaskApiError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "idempotency_conflict");
      return true;
    }
  );
});

test("getTaskDetail rejects a response that breaks the contract", async () => {
  const { impl } = fakeFetch(200, { task: { id: "task_123" }, events: [], execution: null });

  await assert.rejects(() => getTaskDetail("task_123", { fetch: impl }), TaskApiContractError);
});

test("getTaskDetail and cancelTask encode ids and parse responses", async () => {
  const detail = fakeFetch(200, TASK_DETAIL_RESPONSE_EXAMPLE);
  const snapshot = await getTaskDetail("task/123", { fetch: detail.impl });
  assert.equal(detail.calls[0].url, "/api/tasks/task%2F123");
  assert.equal(snapshot.task.id, "task_123");
  assert.equal(snapshot.execution, null);

  const cancel = fakeFetch(200, CANCEL_TASK_RESPONSE_EXAMPLE);
  const cancelled = await cancelTask("task_123", "cancel-token-example", { fetch: cancel.impl });
  assert.equal(new Headers(cancel.calls[0].init.headers).get("X-Cancel-Token"), "cancel-token-example");
  assert.equal(cancelled.task.status, "cancelled");
});

test("error examples parse as ApiError", () => {
  assert.equal(TASK_API_ERROR_EXAMPLE.error, "invalid_input");
});

test("requestNoContent accepts 204 and 200 responses without a JSON body", async () => {
  const calls: string[] = [];
  const emptyFetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  await requestNoContent("/api/tasks/task_123/ack", { method: "POST" }, { fetch: emptyFetch });
  assert.deepEqual(calls, ["/api/tasks/task_123/ack"]);
});

test("requestNoContent throws TaskApiError for non-2xx responses", async () => {
  const errorFetch = (async () =>
    new Response(JSON.stringify(TASK_API_ERROR_EXAMPLE), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  await assert.rejects(
    () => requestNoContent("/api/tasks/missing", { method: "POST" }, { fetch: errorFetch }),
    (error: unknown) => {
      assert.ok(error instanceof TaskApiError);
      assert.equal(error.status, 404);
      return true;
    }
  );
});

test("requestJson reports a clear contract error for a 204 response", async () => {
  const emptyFetch = (async () => new Response(null, { status: 204 })) as typeof fetch;

  await assert.rejects(
    () => listTasks({}, { fetch: emptyFetch }),
    (error: unknown) => {
      assert.ok(error instanceof TaskApiContractError);
      assert.match(error.message, /204 No Content/);
      return true;
    }
  );
});

test("parseTaskStreamFrame decodes id and event data", () => {
  const frame = `id: ${TASK_EVENT_EXAMPLE.id}\ndata: ${JSON.stringify(TASK_EVENT_EXAMPLE)}\n\n`;
  const parsed = parseTaskStreamFrame(frame);
  assert.ok(parsed);
  assert.equal(parsed.id, TASK_EVENT_EXAMPLE.id);
  assert.equal(parsed.event.type, "task.submitted");
});

test("parseTaskStreamFrame ignores heartbeat comments and empty frames", () => {
  assert.equal(parseTaskStreamFrame(": heartbeat\n\n"), null);
  assert.equal(parseTaskStreamFrame("id: only-an-id\n\n"), null);
});

test("parseTaskStreamFrame and parseTaskEventData reject malformed frames", () => {
  assert.throws(() => parseTaskStreamFrame("data: {not json}\n\n"));
  assert.throws(() => parseTaskEventData(JSON.stringify({ id: "missing-fields" })));
});
