import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import express from "express";
import { applyEvent } from "@/lib/tasks/projection";
import { createStageTracker } from "@/lib/tracing/trace";
import { createCancelHandler, createCancellations } from "./cancel";
import { createTaskHandler, type TaskRecord } from "./create-task";
import { TaskScheduler } from "./scheduler";

const store = new Map<string, TaskRecord>();
const cancellations = createCancellations();
let events = 0;

const app = express();
app.use(express.json());
app.post(
  "/tasks",
  createTaskHandler({
    store,
    isConfigured: () => true,
    launch: () => {},
    cancelTokenFor: (id) => cancellations.tokenFor(id),
  })
);
app.get("/tasks/:id", (req, res) => void res.json(store.get(req.params.id)));
app.post(
  "/tasks/:id/cancel",
  createCancelHandler({
    store,
    cancellations,
    onCancelled: (taskId) => {
      const record = store.get(taskId)!;
      const next = applyEvent(record, {
        id: `e${++events}`,
        taskId,
        type: "task.cancelled",
        timestamp: new Date().toISOString(),
        layer: "system",
        payloadPreview: "cancelled",
      });
      Object.assign(record.task, next.task);
      record.events = next.events;
    },
  })
);
const server = app.listen(0, "127.0.0.1");
let url: string;
let proxy: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;

before(async () => {
  if (!server.listening) await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.BACKEND_URL = url;
  ({ POST: proxy } = await import("@/app/api/tasks/[id]/cancel/route"));
});

after(() => {
  server.close();
  server.closeAllConnections();
});

async function submit(key?: string) {
  const response = await fetch(`${url}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key && { "Idempotency-Key": key }) },
    body: JSON.stringify({
      title: "Evaluate a one-stroop transfer",
      prompt: "Evaluate the configured Stellar Testnet payment.",
      category: "execution-request",
    }),
  });
  return (await response.json()) as { task: { id: string }; cancelToken: string };
}

const cancel = async (id: string, token?: string) =>
  (await fetch(`${url}/tasks/${id}/cancel`, { method: "POST", headers: token ? { "X-Cancel-Token": token } : {} }))
    .status;

test("a second client cannot cancel; the requester can, twice", async () => {
  const mine = await submit();
  const other = await submit();

  for (const token of [undefined, "wrong", other.cancelToken]) {
    assert.equal(await cancel(mine.task.id, token), 403);
  }
  assert.equal(store.get(mine.task.id)!.task.status, "submitted");
  assert.equal(cancellations.signalFor(mine.task.id).aborted, false);

  assert.equal(await cancel(mine.task.id, mine.cancelToken), 200);
  assert.equal(await cancel(mine.task.id, mine.cancelToken), 200);
  assert.equal(store.get(mine.task.id)!.task.status, "cancelled");
  assert.equal(store.get(mine.task.id)!.events.filter((e) => e.type === "task.cancelled").length, 1);
  assert.equal(cancellations.beginSigning(mine.task.id), false);
});

test("the requester gets a conflict once signing starts", async () => {
  const { task, cancelToken } = await submit();
  assert.equal(cancellations.beginSigning(task.id), true);
  assert.equal(await cancel(task.id, cancelToken), 409);
  assert.equal(cancellations.signalFor(task.id).aborted, false);
  assert.equal(store.get(task.id)!.task.status, "submitted");
});

test("an ended task cannot be cancelled", async () => {
  const { task, cancelToken } = await submit();
  store.get(task.id)!.task.status = "failed";
  assert.equal(await cancel(task.id, cancelToken), 409);
});

test("the token is not readable with the task, and a retry gets the same one", async () => {
  const first = await submit("retry-key");
  const retry = await submit("retry-key");
  assert.equal(retry.task.id, first.task.id);
  assert.equal(retry.cancelToken, first.cancelToken);
  const visible = await (await fetch(`${url}/tasks/${first.task.id}`)).text();
  assert.ok(!visible.includes(first.cancelToken));
});

test("the dashboard proxy forwards the token", async () => {
  const { task, cancelToken } = await submit();
  const call = (headers: Record<string, string>) =>
    proxy(new Request("http://app.test/cancel", { method: "POST", headers }), {
      params: Promise.resolve({ id: task.id }),
    });
  assert.equal((await call({})).status, 403);
  assert.equal((await call({ "X-Cancel-Token": cancelToken })).status, 200);
});

test("cancelling a waiting task frees its place without running it", async () => {
  const scheduler = new TaskScheduler({ maxActive: 1, maxWaiting: 1 });
  let release!: () => void;
  const running = scheduler.schedule("a", () => new Promise<void>((resolve) => (release = resolve)));
  let ran = false;
  const waiting = scheduler.schedule("b", async () => void (ran = true));
  assert.equal(scheduler.canAccept(), false);

  assert.equal(scheduler.cancel("a"), false);
  assert.equal(scheduler.cancel("b"), true);
  assert.equal(scheduler.canAccept(), true);
  await waiting;
  release();
  await running;
  assert.equal(ran, false);
});

test("cancelling closes the stage that was in progress", () => {
  const track = createStageTracker();
  const started = track({ taskId: "t", type: "skill.invoked", skill: "analyze_token" });
  const closed = track({ taskId: "t", type: "task.cancelled" });
  assert.equal(closed?.traceId, started?.traceId);
  assert.equal(closed?.outcome, "incomplete");
});
