import assert from "node:assert/strict";
import test from "node:test";
import {
  TASK_PAGE_SIZE_DEFAULT,
  TASK_PAGE_SIZE_MAX,
  InvalidTaskCursorError,
  TaskListQueryError,
  decodeTaskCursor,
  encodeTaskCursor,
  paginateTasks,
  parseTaskListQuery,
} from "./query";
import type { Task, TaskCategory, TaskStatus } from "@/lib/types";

function task(
  overrides: Partial<Task> & Pick<Task, "id"> = { id: "" }
): Task {
  return {
    title: `Task ${overrides.id}`,
    prompt: "A prompt long enough for the schema",
    category: (overrides.category ?? "research") as TaskCategory,
    status: (overrides.status ?? "completed") as TaskStatus,
    createdAt: overrides.createdAt ?? "2026-12-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-01T00:00:00.000Z",
    participants: [],
    ...overrides,
  };
}

test("an unfiltered call keeps the tasks field and a bounded default page", () => {
  const tasks = Array.from({ length: 30 }, (_, index) =>
    task({ id: `t${index}`, createdAt: `2026-12-01T00:00:${String(index).padStart(2, "0")}.000Z` })
  );

  const page = paginateTasks(tasks, parseTaskListQuery({}));

  assert.equal(page.tasks.length, TASK_PAGE_SIZE_DEFAULT);
  assert.equal(page.page.limit, TASK_PAGE_SIZE_DEFAULT);
  assert.equal(page.page.hasMore, true);
  assert.equal(page.page.total, 30);
  assert.ok(page.page.nextCursor);
  assert.ok(Array.isArray(page.tasks));
});

test("page size is bounded by the maximum", () => {
  assert.throws(() =>
    parseTaskListQuery({ limit: String(TASK_PAGE_SIZE_MAX + 1) })
  );
  assert.throws(() => parseTaskListQuery({ limit: "0" }));
  assert.throws(() => parseTaskListQuery({ limit: "abc" }));

  const page = paginateTasks(
    [task({ id: "a" })],
    parseTaskListQuery({ limit: String(TASK_PAGE_SIZE_MAX) })
  );
  assert.equal(page.page.limit, TASK_PAGE_SIZE_MAX);
});

test("equal timestamps order by id so cursors stay stable", () => {
  const createdAt = "2026-12-02T10:00:00.000Z";
  const tasks = [
    task({ id: "aaa", createdAt }),
    task({ id: "ccc", createdAt }),
    task({ id: "bbb", createdAt }),
  ];

  const first = paginateTasks(tasks, parseTaskListQuery({ limit: "2" }));
  assert.deepEqual(first.tasks.map((entry) => entry.id), ["ccc", "bbb"]);

  const second = paginateTasks(
    tasks,
    parseTaskListQuery({ limit: "2", cursor: first.page.nextCursor! })
  );
  assert.deepEqual(second.tasks.map((entry) => entry.id), ["aaa"]);
  assert.equal(second.page.hasMore, false);
});

test("a new insert between pages is not repeated on the next page", () => {
  const tasks = [
    task({ id: "t1", createdAt: "2026-12-01T00:00:01.000Z" }),
    task({ id: "t2", createdAt: "2026-12-01T00:00:02.000Z" }),
    task({ id: "t3", createdAt: "2026-12-01T00:00:03.000Z" }),
  ];

  const first = paginateTasks(tasks, parseTaskListQuery({ limit: "2" }));
  assert.deepEqual(first.tasks.map((entry) => entry.id), ["t3", "t2"]);

  tasks.push(task({ id: "t4", createdAt: "2026-12-01T00:00:04.000Z" }));

  const second = paginateTasks(
    tasks,
    parseTaskListQuery({ limit: "2", cursor: first.page.nextCursor! })
  );
  assert.deepEqual(second.tasks.map((entry) => entry.id), ["t1"]);
});

test("invalid cursors are rejected instead of silently restarting", () => {
  const tasks = [task({ id: "t1" })];

  for (const cursor of ["not-a-cursor", "eyJpZCI6MX0", Buffer.from('{"id":"t1"}').toString("base64url")]) {
    assert.throws(
      () => paginateTasks(tasks, parseTaskListQuery({ cursor })),
      InvalidTaskCursorError
    );
  }

  assert.throws(() => decodeTaskCursor(""), InvalidTaskCursorError);
});

test("cursor round-trips the createdAt and id pair", () => {
  const cursor = { createdAt: "2026-12-01T00:00:00.000Z", id: "abc123" };
  assert.deepEqual(decodeTaskCursor(encodeTaskCursor(cursor)), cursor);
});

test("an empty result set returns an empty page", () => {
  const page = paginateTasks([], parseTaskListQuery({}));
  assert.deepEqual(page.tasks, []);
  assert.equal(page.page.total, 0);
  assert.equal(page.page.hasMore, false);
  assert.equal(page.page.nextCursor, null);
});

test("status and category filters apply before pagination", () => {
  const tasks = [
    task({ id: "r1", category: "research", status: "completed" }),
    task({ id: "r2", category: "research", status: "failed" }),
    task({ id: "x1", category: "execution-request", status: "execution-complete" }),
    task({ id: "x2", category: "execution-request", status: "failed" }),
  ];

  const research = paginateTasks(tasks, parseTaskListQuery({ category: "research" }));
  assert.deepEqual(research.tasks.map((entry) => entry.id).sort(), ["r1", "r2"]);
  assert.equal(research.page.total, 2);

  const failed = paginateTasks(tasks, parseTaskListQuery({ status: "failed" }));
  assert.deepEqual(failed.tasks.map((entry) => entry.id).sort(), ["r2", "x2"]);

  const both = paginateTasks(
    tasks,
    parseTaskListQuery({ status: "failed", category: "execution-request" })
  );
  assert.deepEqual(both.tasks.map((entry) => entry.id), ["x2"]);

  const unknownStatus = paginateTasks(
    tasks,
    parseTaskListQuery({ status: "completed" })
  );
  assert.deepEqual(unknownStatus.tasks.map((entry) => entry.id), ["r1"]);
});

test("a filter change while paging starts a fresh, complete result set", () => {
  const tasks = Array.from({ length: 5 }, (_, index) =>
    task({
      id: `f${index}`,
      status: index % 2 === 0 ? "failed" : "completed",
      createdAt: `2026-12-01T00:00:0${index}.000Z`,
    })
  );

  const firstPage = paginateTasks(tasks, parseTaskListQuery({ limit: "2" }));
  assert.equal(firstPage.page.total, 5);

  const filtered = paginateTasks(
    tasks,
    parseTaskListQuery({ limit: "2", status: "failed" })
  );
  assert.equal(filtered.page.total, 3);
  assert.ok(filtered.tasks.every((entry) => entry.status === "failed"));

  const continued = paginateTasks(
    tasks,
    parseTaskListQuery({
      limit: "2",
      status: "failed",
      cursor: filtered.page.nextCursor!,
    })
  );
  assert.ok(continued.tasks.every((entry) => entry.status === "failed"));
  const ids = [...filtered.tasks, ...continued.tasks].map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 3);
});

test("an unknown query parameter is rejected with the parsed issues", () => {
  assert.throws(
    () => parseTaskListQuery({ status: "archived" }),
    (error: unknown) => error instanceof TaskListQueryError
  );
});
