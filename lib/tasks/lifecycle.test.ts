import assert from "node:assert/strict";
import test from "node:test";
import {
  readOutcome,
  readStages,
  readUsageSummary,
  taskStatusForOutcome,
} from "./lifecycle";

test("only a settled outcome reports execution-complete", () => {
  assert.equal(taskStatusForOutcome("settled"), "execution-complete");
  assert.equal(taskStatusForOutcome("read-only"), "completed");
  assert.equal(taskStatusForOutcome("rejected"), "failed");
  assert.equal(taskStatusForOutcome("failed"), "failed");
});

test("unknown stages and outcomes are ignored", () => {
  assert.deepEqual(readStages(["research", "risk"]), ["research", "risk"]);
  assert.deepEqual(readStages(["research", "payment"]), ["research"]);
  assert.equal(readStages("research"), undefined);
  assert.equal(readStages([]), undefined);

  assert.equal(readOutcome("settled"), "settled");
  assert.equal(readOutcome("read-only"), "read-only");
  assert.equal(readOutcome("mystery"), undefined);
  assert.equal(readOutcome(null), undefined);
});

test("malformed usage payloads are dropped instead of trusted", () => {
  const summary = {
    taskId: "task-1",
    requests: 2,
    attempts: 2,
    failedRequests: 0,
    unknownUsageRequests: 1,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    limits: { maxRequests: 8, maxTokens: 20_000 },
    exhausted: false,
    exhaustionReason: null,
  };

  assert.deepEqual(readUsageSummary(summary), summary);
  assert.equal(readUsageSummary({ ...summary, requests: -1 }), undefined);
  assert.equal(readUsageSummary({ ...summary, limits: {} }), undefined);
  assert.equal(readUsageSummary(null), undefined);
});

test("task events project stages, usage, and a read-only outcome", async () => {
  process.env.VERCEL = "1";
  const store = await import("@/lib/store/tasks");
  const task = store.createTask({
    title: "Read-only projection",
    prompt: "Collect wallet signals without settling",
    category: "wallet-monitoring",
  });

  const usage = {
    taskId: task.id,
    requests: 2,
    attempts: 2,
    failedRequests: 0,
    unknownUsageRequests: 0,
    inputTokens: 120,
    outputTokens: 30,
    totalTokens: 150,
    limits: { maxRequests: 8, maxTokens: 20_000 },
    exhausted: false,
    exhaustionReason: null,
  };

  store.updateTaskFromEvent({
    id: "e1",
    taskId: task.id,
    type: "policy.applied",
    timestamp: "2026-12-01T00:00:01.000Z",
    layer: "system",
    data: { stages: ["research", "risk"], outcome: "read-only" },
  });
  store.updateTaskFromEvent({
    id: "e2",
    taskId: task.id,
    type: "usage.recorded",
    timestamp: "2026-12-01T00:00:02.000Z",
    layer: "system",
    data: usage,
  });
  store.updateTaskFromEvent({
    id: "e3",
    taskId: task.id,
    type: "task.completed",
    timestamp: "2026-12-01T00:00:03.000Z",
    layer: "system",
    data: { outcome: "read-only", settlement: "not-required", summary: "No payment was submitted." },
  });

  const record = store.getTask(task.id);
  assert.equal(record?.task.status, "completed");
  assert.equal(record?.task.outcome, "read-only");
  assert.deepEqual(record?.task.stages, ["research", "risk"]);
  assert.deepEqual(record?.task.usage, usage);
  assert.equal(record?.task.finalSummary, "No payment was submitted.");
});

test("a settled event still reports execution-complete", async () => {
  process.env.VERCEL = "1";
  const store = await import("@/lib/store/tasks");
  const task = store.createTask({
    title: "Settled projection",
    prompt: "Run the configured Testnet payment",
    category: "execution-request",
  });

  store.updateTaskFromEvent({
    id: "e1",
    taskId: task.id,
    type: "task.completed",
    timestamp: "2026-12-01T00:00:01.000Z",
    layer: "system",
    data: { outcome: "settled", txHash: "abc", ledger: 42, summary: "Settled." },
  });

  const record = store.getTask(task.id);
  assert.equal(record?.task.status, "execution-complete");
  assert.equal(record?.task.outcome, "settled");
  assert.equal(record?.task.executionTxHash, "abc");
  assert.equal(record?.task.executionLedger, 42);
});
