/**
 * Task history query: bounded pages, stable ordering, opaque cursors and
 * status/category filters shared by the Express API and the Next.js proxy.
 */
import { z } from "zod";
import { TaskCategorySchema, TaskStatusSchema, type Task } from "@/lib/types";

export const TASK_PAGE_SIZE_DEFAULT = 20;
export const TASK_PAGE_SIZE_MAX = 50;

export const TaskListQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(TASK_PAGE_SIZE_MAX)
    .default(TASK_PAGE_SIZE_DEFAULT),
  cursor: z.string().trim().min(1).max(512).optional(),
  status: TaskStatusSchema.optional(),
  category: TaskCategorySchema.optional(),
});
export type TaskListQuery = z.infer<typeof TaskListQuerySchema>;

export const TASK_LIST_FILTER_PARAMS = [
  "limit",
  "cursor",
  "status",
  "category",
] as const;

const TaskCursorSchema = z.object({
  createdAt: z.string().min(1),
  id: z.string().min(1),
});
export type TaskCursor = z.infer<typeof TaskCursorSchema>;

export class InvalidTaskCursorError extends Error {
  constructor(message = "Cursor could not be decoded") {
    super(message);
    this.name = "InvalidTaskCursorError";
  }
}

export class TaskListQueryError extends Error {
  constructor(readonly issues: unknown[]) {
    super("Invalid task list query");
    this.name = "TaskListQueryError";
  }
}

export type TaskPageInfo = {
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
  total: number;
};

export type TaskPage = {
  tasks: Task[];
  page: TaskPageInfo;
};

export function encodeTaskCursor(cursor: TaskCursor): string {
  return Buffer.from(
    JSON.stringify({ createdAt: cursor.createdAt, id: cursor.id }),
    "utf8"
  ).toString("base64url");
}

export function decodeTaskCursor(raw: string): TaskCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new InvalidTaskCursorError();
  }
  const result = TaskCursorSchema.safeParse(parsed);
  if (!result.success || Number.isNaN(Date.parse(result.data.createdAt))) {
    throw new InvalidTaskCursorError();
  }
  return result.data;
}

/* Newest first; the id tiebreak keeps equal createdAt timestamps stable. */
export function compareTasksForHistory(a: Task, b: Task): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

function isAfterCursor(task: Task, cursor: TaskCursor): boolean {
  if (task.createdAt !== cursor.createdAt) return task.createdAt < cursor.createdAt;
  return task.id < cursor.id;
}

export function parseTaskListQuery(raw: Record<string, unknown>): TaskListQuery {
  const parsed = TaskListQuerySchema.safeParse(raw);
  if (!parsed.success) throw new TaskListQueryError(parsed.error.issues);
  return parsed.data;
}

export function paginateTasks(tasks: Task[], query: TaskListQuery): TaskPage {
  const matching = tasks
    .filter((task) => (query.status ? task.status === query.status : true))
    .filter((task) => (query.category ? task.category === query.category : true))
    .sort(compareTasksForHistory);

  const cursor = query.cursor ? decodeTaskCursor(query.cursor) : null;
  const start = cursor
    ? matching.findIndex((task) => isAfterCursor(task, cursor))
    : 0;
  const offset = start === -1 ? matching.length : start;

  const window = matching.slice(offset, offset + query.limit + 1);
  const hasMore = window.length > query.limit;
  const pageTasks = hasMore ? window.slice(0, query.limit) : window;
  const last = pageTasks[pageTasks.length - 1];

  return {
    tasks: pageTasks,
    page: {
      limit: query.limit,
      hasMore,
      nextCursor:
        hasMore && last
          ? encodeTaskCursor({ createdAt: last.createdAt, id: last.id })
          : null,
      total: matching.length,
    },
  };
}
