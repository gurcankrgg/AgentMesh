/**
 * Versioned OpenAPI contract for the AgentMesh task API.
 *
 * The Zod schemas in `lib/types` and `lib/tasks/query` stay the single source
 * of truth. This module converts them to JSON Schema for an OpenAPI 3.1
 * document (v1) and keeps the response examples next to the schemas so the
 * drift check can validate both the document and the examples.
 */
import { z } from "zod";
import {
  CoordinationEventSchema,
  ExecutionResultSchema,
  TaskCategorySchema,
  TaskCreateInputSchema,
  TaskSchema,
  TaskStatusSchema,
} from "@/lib/types";
import { TASK_PAGE_SIZE_DEFAULT, TASK_PAGE_SIZE_MAX } from "@/lib/tasks/query";

export const TASKS_API_CONTRACT_VERSION = "1.0.0" as const;

export const TaskPageInfoSchema = z.object({
  limit: z.number().int().min(1).max(TASK_PAGE_SIZE_MAX),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  total: z.number().int().nonnegative(),
});
export type TaskPageInfo = z.infer<typeof TaskPageInfoSchema>;

export const TaskListResponseSchema = z.object({
  tasks: z.array(TaskSchema),
  page: TaskPageInfoSchema,
});

export const TaskDetailResponseSchema = z.object({
  task: TaskSchema,
  events: z.array(CoordinationEventSchema),
  execution: ExecutionResultSchema.nullable(),
});

export const CreateTaskResponseSchema = z.object({
  task: TaskSchema,
  /** Returned only to the submitter; needed to cancel this task. */
  cancelToken: z.string().optional(),
});

export const CancelTaskResponseSchema = z.object({
  task: TaskSchema,
});

export const ApiErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  issues: z.array(z.unknown()).optional(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorSchema>;

export const TaskListQueryParamsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(TASK_PAGE_SIZE_MAX).default(TASK_PAGE_SIZE_DEFAULT),
  cursor: z.string().min(1).max(512).optional(),
  status: TaskStatusSchema.optional(),
  category: TaskCategorySchema.optional(),
});

export const TASK_EXAMPLE = {
  id: "task_123",
  title: "Evaluate Stellar Testnet payment",
  prompt: "Check the recipient and amount before settlement.",
  category: "risk-analysis",
  status: "submitted",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:01.000Z",
  revision: 1,
  participants: [],
} as const;

export const TASK_EVENT_EXAMPLE = {
  id: "task_123-init",
  taskId: "task_123",
  type: "task.submitted",
  timestamp: "2026-01-01T00:00:00.000Z",
  layer: "system",
  payloadPreview: "New risk-analysis task accepted",
} as const;

export const TASK_LIST_RESPONSE_EXAMPLE = {
  tasks: [TASK_EXAMPLE],
  page: { limit: 20, hasMore: false, nextCursor: null, total: 1 },
};

export const TASK_DETAIL_RESPONSE_EXAMPLE = {
  task: TASK_EXAMPLE,
  events: [TASK_EVENT_EXAMPLE],
  execution: null,
};

export const CREATE_TASK_RESPONSE_EXAMPLE = {
  task: TASK_EXAMPLE,
  cancelToken: "cancel-token-example",
};

export const CANCEL_TASK_RESPONSE_EXAMPLE = {
  task: { ...TASK_EXAMPLE, status: "cancelled" },
};

export const TASK_API_ERROR_EXAMPLE = {
  error: "invalid_input",
  issues: [],
};

export const IDEMPOTENCY_CONFLICT_ERROR_EXAMPLE = {
  error: "This Idempotency-Key was already used for a different task. Use a new key.",
  code: "idempotency_conflict",
};

/**
 * Success and error examples paired with the Zod schema they must satisfy.
 * The drift check validates every entry; tests mutate one to prove that a
 * changed response fails the check.
 */
export const TASKS_CONTRACT_EXAMPLES = [
  { name: "TaskListResponse", schema: TaskListResponseSchema, example: TASK_LIST_RESPONSE_EXAMPLE },
  { name: "TaskDetailResponse", schema: TaskDetailResponseSchema, example: TASK_DETAIL_RESPONSE_EXAMPLE },
  { name: "CreateTaskResponse", schema: CreateTaskResponseSchema, example: CREATE_TASK_RESPONSE_EXAMPLE },
  { name: "CancelTaskResponse", schema: CancelTaskResponseSchema, example: CANCEL_TASK_RESPONSE_EXAMPLE },
  { name: "ApiError", schema: ApiErrorSchema, example: TASK_API_ERROR_EXAMPLE },
  {
    name: "IdempotencyConflictError",
    schema: ApiErrorSchema,
    example: IDEMPOTENCY_CONFLICT_ERROR_EXAMPLE,
  },
] as const;

export type ContractExample = {
  name: string;
  schema: z.ZodType;
  example: unknown;
};

export type ExampleValidationResult =
  | { ok: true }
  | { ok: false; errors: string[] };

/** Validate one response example against its schema. */
export function validateExample(entry: ContractExample): ExampleValidationResult {
  const parsed = entry.schema.safeParse(entry.example);
  if (parsed.success) return { ok: true };
  return {
    ok: false,
    errors: parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${entry.name}.${path}: ${issue.message}`;
    }),
  };
}

/** Validate all response examples. */
export function validateContractExamples(
  examples: readonly ContractExample[] = TASKS_CONTRACT_EXAMPLES
): ExampleValidationResult {
  const errors: string[] = [];
  for (const entry of examples) {
    const result = validateExample(entry);
    if (!result.ok) errors.push(...result.errors);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

function toSchema(schema: z.ZodType, io: "input" | "output" = "output"): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io,
    unrepresentable: "any",
  }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

function jsonResponse(schemaName: string, description: string, example?: unknown) {
  const content: Record<string, unknown> = {
    schema: { $ref: `#/components/schemas/${schemaName}` },
  };
  if (example !== undefined) content.example = example;
  return {
    description,
    content: { "application/json": content },
  };
}

function errorResponse(description: string) {
  return jsonResponse("ApiError", description);
}

const lastEventIdParameter = {
  name: "Last-Event-ID",
  in: "header",
  required: false,
  description: "Resume strictly after this event id. Unknown ids trigger a full replay.",
  schema: { type: "string" },
};

/**
 * Build the OpenAPI 3.1 document for version 1 of the task API.
 * Deterministic: same schemas in, byte-identical JSON out.
 */
export function buildTasksOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "AgentMesh Task API",
      version: TASKS_API_CONTRACT_VERSION,
      description:
        "HTTP task API exposed by the Next.js proxy routes and the AgentMesh backend. " +
        "All task activity is Stellar Testnet only.",
    },
    servers: [{ url: "/", description: "Same-origin Next.js proxy" }],
    paths: {
      "/api/tasks": {
        get: {
          operationId: "listTasks",
          summary: "List tasks with filters and cursor pagination",
          parameters: [
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: TASK_PAGE_SIZE_MAX, default: TASK_PAGE_SIZE_DEFAULT } },
            { name: "cursor", in: "query", required: false, schema: { type: "string", minLength: 1, maxLength: 512 } },
            { name: "status", in: "query", required: false, schema: { $ref: "#/components/schemas/TaskStatus" } },
            { name: "category", in: "query", required: false, schema: { $ref: "#/components/schemas/TaskCategory" } },
          ],
          responses: {
            "200": jsonResponse("TaskListResponse", "A page of tasks", TASK_LIST_RESPONSE_EXAMPLE),
            "400": errorResponse("Invalid query parameters or cursor"),
            "503": errorResponse("Backend unavailable or waking up"),
            "504": errorResponse("Backend timed out"),
          },
        },
        post: {
          operationId: "createTask",
          summary: "Create a task",
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: false,
              description: "Visible ASCII 1-255 chars without spaces. Reusing it for the same body returns 200 with the original task.",
              schema: { type: "string", minLength: 1, maxLength: 255 },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/TaskCreateInput" },
              },
            },
          },
          responses: {
            "200": jsonResponse("CreateTaskResponse", "Idempotent replay of an existing task", CREATE_TASK_RESPONSE_EXAMPLE),
            "201": jsonResponse("CreateTaskResponse", "Task created", CREATE_TASK_RESPONSE_EXAMPLE),
            "400": errorResponse("Invalid JSON body, invalid input, or invalid Idempotency-Key"),
            "409": jsonResponse("ApiError", "Idempotency-Key already used for a different task", IDEMPOTENCY_CONFLICT_ERROR_EXAMPLE),
            "429": jsonResponse("ApiError", "Queue is full", { error: "queue_full" }),
            "503": errorResponse("Backend unavailable or shutting down"),
            "504": errorResponse("Backend timed out"),
          },
        },
      },
      "/api/tasks/{id}": {
        get: {
          operationId: "getTaskDetail",
          summary: "Get a task with its coordination events and execution result",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string", minLength: 1 } },
          ],
          responses: {
            "200": jsonResponse("TaskDetailResponse", "Task detail snapshot", TASK_DETAIL_RESPONSE_EXAMPLE),
            "404": errorResponse("Task not found"),
            "503": errorResponse("Backend unavailable or waking up"),
            "504": errorResponse("Backend timed out"),
          },
        },
      },
      "/api/tasks/{id}/cancel": {
        post: {
          operationId: "cancelTask",
          summary: "Cancel a task before signing starts",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string", minLength: 1 } },
            {
              name: "X-Cancel-Token",
              in: "header",
              required: true,
              description: "Token returned when the task was created.",
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": jsonResponse("CancelTaskResponse", "Task cancelled", CANCEL_TASK_RESPONSE_EXAMPLE),
            "403": errorResponse("Caller does not own the cancel token"),
            "404": errorResponse("Task not found"),
            "409": errorResponse("Task already ended or settlement has started"),
            "503": errorResponse("Backend unavailable or waking up"),
            "504": errorResponse("Backend timed out"),
          },
        },
      },
      "/api/stream/{taskId}": {
        get: {
          operationId: "streamTaskEvents",
          summary: "Server-Sent Events stream of task coordination events",
          description:
            "Streams text/event-stream. Each event frame carries `id: <event.id>`, " +
            "`data: <CoordinationEvent JSON>`, then a blank line. Lines starting with " +
            "`:` are comments (heartbeats) and MUST be ignored. Reconnect with " +
            "`Last-Event-ID` to resume strictly after the last decoded event id; an " +
            "unknown id triggers a full replay that clients reconcile by event id.",
          parameters: [
            { name: "taskId", in: "path", required: true, schema: { type: "string", minLength: 1 } },
            lastEventIdParameter,
          ],
          responses: {
            "200": {
              description:
                "Event stream of CoordinationEvent frames. The schema is a string; " +
                "decode each data line with parseTaskStreamFrame from lib/api/tasks-client.ts.",
              content: {
                "text/event-stream": {
                  schema: { type: "string" },
                  example:
                    'id: task_123-init\ndata: {"id":"task_123-init","taskId":"task_123","type":"task.submitted","timestamp":"2026-01-01T00:00:00.000Z","layer":"system","payloadPreview":"New risk-analysis task accepted"}\n\n',
                },
              },
            },
            "404": errorResponse("Task not found"),
            "502": errorResponse("Backend returned an invalid or empty event stream"),
            "503": errorResponse("Backend unavailable or shutting down"),
          },
        },
      },
    },
    components: {
      schemas: {
        Task: toSchema(TaskSchema),
        TaskCreateInput: toSchema(TaskCreateInputSchema, "input"),
        TaskStatus: toSchema(TaskStatusSchema),
        TaskCategory: toSchema(TaskCategorySchema),
        CoordinationEvent: toSchema(CoordinationEventSchema),
        TaskListResponse: toSchema(TaskListResponseSchema),
        TaskDetailResponse: toSchema(TaskDetailResponseSchema),
        CreateTaskResponse: toSchema(CreateTaskResponseSchema),
        CancelTaskResponse: toSchema(CancelTaskResponseSchema),
        ApiError: toSchema(ApiErrorSchema),
      },
    },
  };
}
