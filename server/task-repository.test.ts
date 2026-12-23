import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Server } from "node:http";
import { createApp, type RunPipeline } from "./index";
import {
  FileTaskRepository,
  TaskStorageError,
  createTaskRepository,
  type TaskRepository,
} from "./task-repository";

function tempDir(prefix = "agentmesh-store-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startApp(options: Parameters<typeof createApp>[0]) {
  const server = await new Promise<Server>((resolve) => {
    const instance = createApp(options).listen(0, "127.0.0.1", () =>
      resolve(instance)
    );
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("unexpected server address");
  }
  let closed = false;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function requestJson(
  baseUrl: string,
  route: string,
  init?: RequestInit
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${route}`, init);
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body };
}

async function postTask(baseUrl: string, title: string) {
  return requestJson(baseUrl, "/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title,
      prompt: "Evaluate a Testnet payment with an explicit risk decision.",
      category: "execution-request",
    }),
  });
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs = 2_000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function makePipeline(calls?: string[]): RunPipeline {
  return async (taskId, task, emit) => {
    calls?.push(taskId);
    emit({
      taskId,
      type: "discovery.completed",
      fromAgent: "orchestrator",
      layer: "stellar",
      payloadPreview: "Resolved agents",
    });
    emit({
      taskId,
      type: "skill.invoked",
      fromAgent: "orchestrator",
      toAgent: "risk-sentinel",
      skill: "score_risk",
      layer: "gensyn",
      payloadPreview: "Scoring",
    });
    emit({
      taskId,
      type: "skill.responded",
      fromAgent: "risk-sentinel",
      skill: "score_risk",
      layer: "gensyn",
      payloadPreview: "Approved",
      data: { risk_score: 7.2, decision: "approved", rationale: "ok" },
    });
    if (task.title.startsWith("hang")) {
      emit({
        taskId,
        type: "execution.requested",
        fromAgent: "execution-node",
        layer: "stellar",
        payloadPreview: "Signing",
      });
      await new Promise<never>(() => {});
      return;
    }
    if (task.title.startsWith("fail")) {
      emit({
        taskId,
        type: "execution.requested",
        fromAgent: "execution-node",
        layer: "stellar",
        payloadPreview: "Signing",
      });
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: "execution-node",
        layer: "stellar",
        payloadPreview: "Horizon rejected the transaction",
      });
      return;
    }
    emit({
      taskId,
      type: "execution.requested",
      fromAgent: "execution-node",
      layer: "stellar",
      payloadPreview: "Signing",
    });
    emit({
      taskId,
      type: "execution.confirmed",
      fromAgent: "execution-node",
      layer: "stellar",
      payloadPreview: "Confirmed",
      data: {
        operationId: "audit.test",
        txHash: "confirmed-hash",
        ledger: 123,
        feeSubmitted: "100",
        feeCharged: "80",
        feeChargedUnavailable: false,
        status: "succeeded",
        logs: ["payment", "audit"],
      },
    });
    emit({
      taskId,
      type: "audit.recorded",
      fromAgent: "execution-node",
      layer: "stellar",
      payloadPreview: "audit.test recorded",
      data: { auditKey: "audit.test", txHash: "confirmed-hash" },
    });
    emit({
      taskId,
      type: "task.completed",
      layer: "system",
      payloadPreview: "Complete",
      data: { auditKey: "audit.test", txHash: "confirmed-hash", ledger: 123 },
    });
  };
}

test("persists successful and failed tasks across two server instances and marks interrupted work", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const repo1 = createTaskRepository({ dir });
  repo1.initialize();
  const app1 = await startApp({
    repository: repo1,
    runPipeline: makePipeline(),
    checkLlmCredentials: () => true,
  });
  t.after(() => app1.close());

  const successPost = await postTask(app1.baseUrl, "success run");
  assert.equal(successPost.status, 201);
  const successId = (successPost.body.task as { id: string }).id;
  const successRecord = await waitFor(async () => {
    const { body } = await requestJson(app1.baseUrl, `/tasks/${successId}`);
    const task = body.task as { status: string };
    return task.status === "execution-complete" ? body : undefined;
  });
  assert.equal(
    (successRecord.execution as { feeSubmitted: string }).feeSubmitted,
    "100"
  );
  assert.equal(
    (successRecord.execution as { feeCharged: string }).feeCharged,
    "80"
  );

  const failPost = await postTask(app1.baseUrl, "fail run");
  const failId = (failPost.body.task as { id: string }).id;
  const failRecord = await waitFor(async () => {
    const { body } = await requestJson(app1.baseUrl, `/tasks/${failId}`);
    return (body.task as { status: string }).status === "failed"
      ? body
      : undefined;
  });
  assert.equal(
    (failRecord.execution as { status: string }).status,
    "failed"
  );
  assert.match(
    (failRecord.execution as { errorMessage: string }).errorMessage,
    /Horizon rejected/
  );

  const hangPost = await postTask(app1.baseUrl, "hang run");
  const hangId = (hangPost.body.task as { id: string }).id;
  await waitFor(async () => {
    const { body } = await requestJson(app1.baseUrl, `/tasks/${hangId}`);
    return (body.task as { status: string }).status === "execution-pending"
      ? body
      : undefined;
  });

  await app1.close();

  const repo2 = createTaskRepository({ dir });
  repo2.initialize();
  const replayedTasks: string[] = [];
  const app2 = await startApp({
    repository: repo2,
    runPipeline: makePipeline(replayedTasks),
    checkLlmCredentials: () => true,
  });
  t.after(() => app2.close());

  const all = await requestJson(app2.baseUrl, "/tasks");
  assert.equal(all.status, 200);
  assert.equal((all.body.tasks as unknown[]).length, 3);

  const recoveredSuccess = await requestJson(
    app2.baseUrl,
    `/tasks/${successId}`
  );
  assert.equal(
    (recoveredSuccess.body.task as { status: string }).status,
    "execution-complete"
  );
  const recoveredFail = await requestJson(app2.baseUrl, `/tasks/${failId}`);
  assert.equal((recoveredFail.body.task as { status: string }).status, "failed");

  const recoveredHang = await requestJson(app2.baseUrl, `/tasks/${hangId}`);
  const recoveredTask = recoveredHang.body.task as {
    status: string;
    interruptedAt?: string;
  };
  assert.equal(recoveredTask.status, "interrupted");
  assert.ok(recoveredTask.interruptedAt);
  const recoveredEvents = recoveredHang.body.events as { type: string }[];
  assert.equal(recoveredEvents.at(-1)?.type, "task.interrupted");
  const recoveredExecution = recoveredHang.body.execution as {
    status: string;
    errorMessage: string;
  };
  assert.equal(recoveredExecution.status, "failed");
  assert.match(recoveredExecution.errorMessage, /replayed automatically/);
  assert.equal(replayedTasks.length, 0);
});

test("simultaneous updates to separate tasks across two server instances do not clobber each other", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const repoA = new FileTaskRepository({ dir });
  const repoB = new FileTaskRepository({ dir });
  repoA.initialize();
  repoB.initialize();

  const slowPipeline: RunPipeline = async (taskId, task, emit) => {
    emit({
      taskId,
      type: "discovery.completed",
      fromAgent: "orchestrator",
      layer: "stellar",
      payloadPreview: "Resolved",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    emit({
      taskId,
      type: "execution.requested",
      fromAgent: "execution-node",
      layer: "stellar",
      payloadPreview: "Signing",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    emit({
      taskId,
      type: "execution.confirmed",
      fromAgent: "execution-node",
      layer: "stellar",
      payloadPreview: "Confirmed",
      data: {
        operationId: `audit.${taskId}`,
        txHash: `hash-${taskId}`,
        ledger: 1,
        feeSubmitted: "100",
        feeCharged: "0",
        status: "succeeded",
        logs: [],
      },
    });
    emit({
      taskId,
      type: "task.completed",
      layer: "system",
      payloadPreview: `Completed ${task.title}`,
      data: { auditKey: `audit.${taskId}`, txHash: `hash-${taskId}`, ledger: 1 },
    });
  };

  const appA = await startApp({
    repository: repoA,
    runPipeline: slowPipeline,
    checkLlmCredentials: () => true,
  });
  const appB = await startApp({
    repository: repoB,
    runPipeline: slowPipeline,
    checkLlmCredentials: () => true,
  });
  t.after(() => appA.close());
  t.after(() => appB.close());

  const [postA, postB] = await Promise.all([
    postTask(appA.baseUrl, "concurrent A"),
    postTask(appB.baseUrl, "concurrent B"),
  ]);
  const idA = (postA.body.task as { id: string }).id;
  const idB = (postB.body.task as { id: string }).id;

  await Promise.all([
    waitFor(async () => {
      const { body } = await requestJson(appA.baseUrl, `/tasks/${idA}`);
      return (body.task as { status: string }).status === "execution-complete"
        ? body
        : undefined;
    }),
    waitFor(async () => {
      const { body } = await requestJson(appB.baseUrl, `/tasks/${idB}`);
      return (body.task as { status: string }).status === "execution-complete"
        ? body
        : undefined;
    }),
  ]);

  const listFromB = await requestJson(appB.baseUrl, "/tasks");
  assert.equal((listFromB.body.tasks as unknown[]).length, 2);
  for (const id of [idA, idB]) {
    const { body } = await requestJson(appA.baseUrl, `/tasks/${id}`);
    const task = body.task as { status: string };
    assert.equal(task.status, "execution-complete");
    const events = body.events as { type: string }[];
    assert.equal(events.at(-1)?.type, "task.completed");
    const execution = body.execution as { feeCharged: string };
    assert.equal(execution.feeCharged, "0");
  }
});

test("surfaces storage failures from repository initialization, reads, and server endpoints", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const repo = createTaskRepository({ dir });
  repo.initialize();

  fs.writeFileSync(path.join(dir, "broken.json"), "{not-json");
  assert.throws(
    () => repo.list(),
    (error: unknown) => error instanceof TaskStorageError
  );

  const app = await startApp({
    repository: repo,
    runPipeline: makePipeline(),
    checkLlmCredentials: () => true,
  });
  t.after(() => app.close());

  const response = await requestJson(app.baseUrl, "/tasks");
  assert.equal(response.status, 500);
  assert.equal(response.body.error, "storage_error");

  const filePath = path.join(dir, "not-a-directory");
  fs.writeFileSync(filePath, "file");
  const invalidRepo = createTaskRepository({ dir: filePath });
  assert.throws(
    () => invalidRepo.initialize(),
    (error: unknown) => error instanceof TaskStorageError
  );

  const failingRepository: TaskRepository = {
    directory: dir,
    initialize() {},
    recoverInterrupted() {
      return 0;
    },
    list() {
      return [];
    },
    get() {
      return undefined;
    },
    create() {
      throw new TaskStorageError("disk full", "write", dir);
    },
    update() {
      return undefined;
    },
  };
  const failingApp = await startApp({
    repository: failingRepository,
    runPipeline: makePipeline(),
    checkLlmCredentials: () => true,
  });
  t.after(() => failingApp.close());
  const createResponse = await postTask(failingApp.baseUrl, "cannot persist");
  assert.equal(createResponse.status, 500);
  assert.equal(createResponse.body.error, "storage_error");
});

test("reads legacy task records that only contain the older fee field", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const legacyRecord = {
    task: {
      id: "legacy1",
      title: "Legacy task",
      prompt: "A legacy task prompt for reading older records.",
      category: "research",
      status: "execution-complete",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:05.000Z",
      participants: ["research-alpha"],
      executionTxHash: "legacy-tx",
      executionLedger: 10,
    },
    events: [
      {
        id: "evt-legacy",
        taskId: "legacy1",
        type: "task.completed",
        timestamp: "2026-01-01T00:00:05.000Z",
        layer: "system",
        payloadPreview: "Complete",
      },
    ],
    execution: {
      taskId: "legacy1",
      operationId: "audit.legacy1",
      status: "succeeded",
      txHash: "legacy-tx",
      ledger: 10,
      feeCharged: "400 stroops",
      chain: "stellar-testnet",
      startedAt: "2026-01-01T00:00:04.000Z",
      completedAt: "2026-01-01T00:00:05.000Z",
      logs: [],
    },
  };
  fs.writeFileSync(
    path.join(dir, "legacy1.json"),
    `${JSON.stringify(legacyRecord, null, 2)}\n`
  );

  const repo = createTaskRepository({ dir });
  repo.initialize();
  const record = repo.get("legacy1");
  assert.ok(record);
  assert.equal(record.execution?.feeCharged, "400 stroops");
  assert.equal(record.execution?.feeSubmitted, undefined);
  assert.equal(record.task.status, "execution-complete");
});
