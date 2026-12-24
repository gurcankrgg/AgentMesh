import assert from "node:assert/strict";
import test from "node:test";
import type { SettlementResult } from "@/lib/stellar/client";
import type { Agent, CoordinationEvent, Task } from "@/lib/types";
import { cancelTask, createRun, runPipeline, type Emit, type PipelineDeps } from "./pipeline";
import { applyEvent, type TaskSnapshot } from "./projection";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const agents = ["researcher", "evaluator", "executor"].map((role) => ({ role, name: role }) as Agent);
const receipt: SettlementResult = {
  operationId: "op",
  txHash: "abc",
  ledger: 7,
  feeCharged: "400",
  auditKey: "audit.t1",
  sourceAccount: "G",
  destinationAccount: "G",
  amountXlm: "1",
};

function harness() {
  const task: Task = {
    id: "t1",
    title: "Title",
    prompt: "A prompt long enough",
    category: "research",
    status: "submitted",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    participants: [],
  };
  let snapshot: TaskSnapshot = { task, events: [], execution: null };
  let n = 0;
  const emit: Emit = (event) => {
    snapshot = applyEvent(snapshot, { ...event, id: `e${(n += 1)}`, timestamp: new Date().toISOString() } as CoordinationEvent);
  };

  const research = deferred<object>();
  const risk = deferred<object>();
  const settlement = deferred<SettlementResult>();
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  // Behaves like the real model call: aborting rejects it.
  const held = (name: string, call: ReturnType<typeof deferred<object>>) => (_params: unknown, signal: AbortSignal) => {
    calls.push(name);
    signals.push(signal);
    signal.addEventListener("abort", () => call.reject(new Error("aborted")));
    return call.promise;
  };
  const deps: PipelineDeps = {
    discoverAgents: async () => agents,
    analyzeToken: held("research", research),
    scoreRisk: held("risk", risk),
    settle: () => {
      calls.push("settle");
      return settlement.promise;
    },
  };
  const run = createRun();
  const done = runPipeline(task, deps, emit, run);
  return {
    research,
    risk,
    settlement,
    calls,
    signals,
    done,
    cancel: () => cancelTask(snapshot.task, run, emit),
    get snapshot() {
      return snapshot;
    },
    types: () => snapshot.events.map((event) => event.type),
  };
}

test("cancel during research aborts it and runs nothing further", async () => {
  const h = harness();
  await tick();
  assert.deepEqual(h.cancel(), { ok: true });
  await h.done;

  assert.equal(h.signals[0].aborted, true);
  assert.deepEqual(h.calls, ["research"]);
  assert.equal(h.snapshot.task.status, "cancelled");
  assert.equal(h.types().at(-1), "task.cancelled");
});

test("cancel during evaluation signs nothing, even if the decision arrives anyway", async () => {
  const h = harness();
  await tick();
  h.research.resolve({ sentiment: "neutral" });
  await tick();
  // The answer is already on its way when the cancel lands.
  h.risk.resolve({ decision: "approved", risk_score: 9 });
  assert.deepEqual(h.cancel(), { ok: true });
  await h.done;

  assert.deepEqual(h.calls, ["research", "risk"]);
  assert.equal(h.snapshot.task.status, "cancelled");
  assert.equal(h.snapshot.task.riskDecision, undefined);
  assert.equal(h.types().at(-1), "task.cancelled");
});

test("cancel after submission is a conflict and the outcome is still tracked", async () => {
  const h = harness();
  await tick();
  h.research.resolve({});
  await tick();
  h.risk.resolve({ decision: "approved", risk_score: 9 });
  await tick();

  const refused = h.cancel();
  assert.equal(refused.ok, false);
  assert.match(!refused.ok ? refused.error : "", /already started/);

  h.settlement.resolve(receipt);
  await h.done;
  assert.equal(h.snapshot.task.status, "execution-complete");
  assert.equal(h.snapshot.execution?.txHash, "abc");
  assert.equal(h.types().includes("task.cancelled"), false);
  assert.equal(h.cancel().ok, false);
});

test("cancelling twice succeeds and records one event", async () => {
  const h = harness();
  await tick();
  assert.deepEqual(h.cancel(), { ok: true });
  assert.deepEqual(h.cancel(), { ok: true });
  await h.done;
  assert.equal(h.types().filter((type) => type === "task.cancelled").length, 1);
});

test("a settlement error is reported with its reason", async () => {
  const h = harness();
  await tick();
  h.research.resolve({});
  await tick();
  h.risk.resolve({ decision: "approved", risk_score: 9 });
  await tick();
  h.settlement.reject(new Error("tx_bad_seq"));
  await h.done;
  assert.equal(h.snapshot.task.status, "failed");
  assert.equal(h.snapshot.task.failureReason, "tx_bad_seq");
});
