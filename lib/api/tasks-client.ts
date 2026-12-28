/**
 * Typed HTTP client for the AgentMesh task API.
 *
 * Types come from the generated contract in `./tasks-api.d.ts`. Responses and
 * stream frames are also parsed with the shared Zod schemas, so a backend
 * change that breaks the contract fails at the fetch boundary instead of
 * leaking an untyped object into the UI.
 */
import { z } from "zod";
import { CoordinationEventSchema } from "@/lib/types";
import type { components, operations } from "./tasks-api";
import {
  ApiErrorSchema,
  CancelTaskResponseSchema,
  CreateTaskResponseSchema,
  TaskDetailResponseSchema,
  TaskListResponseSchema,
} from "./tasks-contract";

export type TaskListResponse = components["schemas"]["TaskListResponse"];
export type TaskDetailResponse = components["schemas"]["TaskDetailResponse"];
export type CreateTaskResponse = components["schemas"]["CreateTaskResponse"];
export type CancelTaskResponse = components["schemas"]["CancelTaskResponse"];
export type TaskCreateInput = components["schemas"]["TaskCreateInput"];
export type TaskStreamEvent = components["schemas"]["CoordinationEvent"];
export type ListTasksQuery = NonNullable<operations["listTasks"]["parameters"]["query"]>;
export type ApiErrorBody = components["schemas"]["ApiError"];

export type TaskStreamFrame = {
  id: string;
  event: TaskStreamEvent;
};

export type TaskRequestOptions = {
  signal?: AbortSignal;
  fetch?: typeof fetch;
};

/** Non-2xx response from the task API, including the contract error fields. */
export class TaskApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly issues?: unknown[];

  constructor(status: number, message: string, code?: string, issues?: unknown[]) {
    super(message);
    this.name = "TaskApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

/** 2xx response whose body does not match the versioned contract. */
export class TaskApiContractError extends Error {
  constructor(url: string, issues: string[]) {
    super(`Task API response from ${url} did not match the contract: ${issues.join("; ")}`);
    this.name = "TaskApiContractError";
  }
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
    return `${path}: ${issue.message}`;
  });
}

async function sendRequest(
  url: string,
  init: RequestInit,
  options: TaskRequestOptions
): Promise<Response> {
  const fetchImpl = options.fetch ?? fetch;
  return fetchImpl(url, {
    ...init,
    cache: "no-store",
    signal: options.signal,
  });
}

/** Read a response body as JSON. 204/205 and empty bodies return undefined. */
async function readJsonBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return undefined;
  const text = await response.text();
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function throwApiError(status: number, data: unknown): never {
  const parsedError = ApiErrorSchema.safeParse(data);
  if (parsedError.success) {
    throw new TaskApiError(
      status,
      parsedError.data.error,
      parsedError.data.code,
      parsedError.data.issues
    );
  }
  throw new TaskApiError(status, `Request failed with status ${status}`);
}

async function requestJson<T>(
  url: string,
  schema: z.ZodType<T>,
  init: RequestInit,
  options: TaskRequestOptions
): Promise<T> {
  const response = await sendRequest(url, init, options);
  const data = await readJsonBody(response);

  if (!response.ok) {
    throwApiError(response.status, data);
  }

  if (data === undefined) {
    throw new TaskApiContractError(url, [
      response.status === 204 || response.status === 205
        ? `<root>: expected a JSON body but got ${response.status} No Content`
        : "<root>: expected a JSON body but got an empty response",
    ]);
  }

  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new TaskApiContractError(url, formatIssues(parsed.error));
  }
  return parsed.data;
}

/**
 * Send a request for an endpoint that returns no body, such as 204 No Content.
 *
 * Throws `TaskApiError` for non-2xx responses. A 2xx response is valid with an
 * empty body or an ignored body.
 */
export async function requestNoContent(
  url: string,
  init: RequestInit = {},
  options: TaskRequestOptions = {}
): Promise<void> {
  const response = await sendRequest(url, init, options);
  if (!response.ok) {
    throwApiError(response.status, await readJsonBody(response));
  }
}

/** GET /api/tasks — cursor-paginated task history with optional filters. */
export async function listTasks(
  query: ListTasksQuery = {},
  options: TaskRequestOptions = {}
): Promise<TaskListResponse> {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.status) params.set("status", query.status);
  if (query.category) params.set("category", query.category);
  const search = params.toString();
  const result = await requestJson(
    `/api/tasks${search ? `?${search}` : ""}`,
    TaskListResponseSchema,
    { method: "GET" },
    options
  );
  return result as TaskListResponse;
}

/** POST /api/tasks — create a task, optionally with an Idempotency-Key. */
export async function createTask(
  input: TaskCreateInput,
  idempotencyKey?: string,
  options: TaskRequestOptions = {}
): Promise<CreateTaskResponse> {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
  const result = await requestJson(
    "/api/tasks",
    CreateTaskResponseSchema,
    { method: "POST", headers, body: JSON.stringify(input) },
    options
  );
  return result as CreateTaskResponse;
}

/** GET /api/tasks/{id} — task with events and execution result. */
export async function getTaskDetail(
  taskId: string,
  options: TaskRequestOptions = {}
): Promise<TaskDetailResponse> {
  const result = await requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}`,
    TaskDetailResponseSchema,
    { method: "GET" },
    options
  );
  return result as TaskDetailResponse;
}

/** POST /api/tasks/{id}/cancel — cancel a task before signing starts. */
export async function cancelTask(
  taskId: string,
  cancelToken: string,
  options: TaskRequestOptions = {}
): Promise<CancelTaskResponse> {
  const result = await requestJson(
    `/api/tasks/${encodeURIComponent(taskId)}/cancel`,
    CancelTaskResponseSchema,
    { method: "POST", headers: { "X-Cancel-Token": cancelToken } },
    options
  );
  return result as CancelTaskResponse;
}

/** URL for the Server-Sent Events task stream. */
export function taskStreamUrl(taskId: string): string {
  return `/api/stream/${encodeURIComponent(taskId)}`;
}

/** Decode one `data:` payload from an SSE event. Throws on malformed input. */
export function parseTaskEventData(data: string): TaskStreamEvent {
  const event = CoordinationEventSchema.parse(JSON.parse(data));
  return event as TaskStreamEvent;
}

/**
 * Decode one SSE frame for `/api/stream/{taskId}`.
 *
 * Frames use `id: <event.id>` and `data: <CoordinationEvent JSON>`, followed by
 * a blank line. Comment lines (`: heartbeat`) and frames without `data:` are
 * ignored and return null. Malformed JSON or a non-conforming event throws.
 */
export function parseTaskStreamFrame(frame: string): TaskStreamFrame | null {
  let id: string | null = null;
  const dataLines: string[] = [];

  for (const rawLine of frame.split(/\r?\n/)) {
    if (rawLine === "" || rawLine.startsWith(":")) continue;
    const colon = rawLine.indexOf(":");
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    const rawValue = colon === -1 ? "" : rawLine.slice(colon + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "id") id = value;
    else if (field === "data") dataLines.push(value);
  }

  if (dataLines.length === 0) return null;
  const event = parseTaskEventData(dataLines.join("\n"));
  return { id: id ?? event.id, event };
}
