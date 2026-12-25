import assert from "node:assert/strict";
import test from "node:test";
import { mergeTaskPages, reconcileFirstPage, taskFilterKey } from "./history";
import type { Task } from "@/lib/types";

function task(
  id: string,
  createdAt: string,
  status: Task["status"] = "completed",
  revision = 0
): Task {
  return {
    id,
    title: `Task ${id}`,
    prompt: "A prompt long enough for the schema",
    category: "research",
    status,
    createdAt,
    updatedAt: createdAt,
    participants: [],
    revision,
  };
}

test("loading a second page does not duplicate shared tasks", () => {
  const firstPage = [
    task("c", "2026-12-01T00:00:03.000Z"),
    task("b", "2026-12-01T00:00:02.000Z"),
  ];
  const secondPage = [
    task("b", "2026-12-01T00:00:02.000Z"),
    task("a", "2026-12-01T00:00:01.000Z"),
  ];

  const merged = mergeTaskPages(firstPage, secondPage);

  assert.deepEqual(merged.map((entry) => entry.id), ["c", "b", "a"]);
  assert.equal(merged.length, 3);
});

test("a fresh first page updates tasks without discarding older pages", () => {
  const loaded = [
    task("c", "2026-12-01T00:00:03.000Z"),
    task("b", "2026-12-01T00:00:02.000Z"),
    task("a", "2026-12-01T00:00:01.000Z"),
  ];
  const refreshed = [
    task("d", "2026-12-01T00:00:04.000Z"),
    task("c", "2026-12-01T00:00:03.000Z", "failed"),
  ];

  const merged = reconcileFirstPage(loaded, refreshed);

  assert.deepEqual(merged.map((entry) => entry.id), ["d", "c", "b", "a"]);
  assert.equal(merged.find((entry) => entry.id === "c")?.status, "failed");
  assert.ok(merged.some((entry) => entry.id === "a"));
});

test("a stale page does not roll a newer row back", () => {
  const createdAt = "2026-12-01T00:00:00.000Z";
  const loaded = [task("a", createdAt, "completed", 4)];
  const stale = [task("a", createdAt, "discovering", 3)];

  const merged = reconcileFirstPage(loaded, stale);

  assert.equal(merged.find((entry) => entry.id === "a")?.status, "completed");
  assert.equal(merged.find((entry) => entry.id === "a")?.revision, 4);
});

test("equal timestamps keep a stable id order after merging", () => {
  const createdAt = "2026-12-01T00:00:00.000Z";
  const merged = mergeTaskPages(
    [task("b", createdAt), task("a", createdAt)],
    [task("c", createdAt)]
  );

  assert.deepEqual(merged.map((entry) => entry.id), ["c", "b", "a"]);
});

test("filter keys change when either filter changes", () => {
  const base = taskFilterKey({ status: "", category: "" });
  assert.notEqual(base, taskFilterKey({ status: "failed", category: "" }));
  assert.notEqual(base, taskFilterKey({ status: "", category: "research" }));
  assert.equal(
    taskFilterKey({ status: "failed", category: "research" }),
    taskFilterKey({ status: "failed", category: "research" })
  );
});
