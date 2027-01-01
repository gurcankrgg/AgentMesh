import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test, { after, before, beforeEach } from "node:test";
import express from "express";
import type { Task } from "@/lib/types";
import { PaymentIntentError } from "@/lib/payments/intent";
import { createTaskHandler } from "./create-task";

const input = {
  title: "Evaluate a one-stroop transfer",
  prompt: "Evaluate the configured Stellar Testnet payment.",
  category: "execution-request",
  intentId: "intent-default",
  intentDigest: "digest-default",
};

let launched: Task[] = [];
let configured = true;
let keyCount = 0;
let backendUrl: string;
let proxyPost: (request: Request) => Promise<Response>;

const app = express();
app.use(express.json());
app.post(
  "/tasks",
  createTaskHandler({
    store: new Map(),
    isConfigured: () => configured,
    launch: (task) => {
      launched.push(task);
    },
  })
);
const server = app.listen(0, "127.0.0.1");

before(async () => {
  if (!server.listening) await once(server, "listening");
  backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The route reads BACKEND_URL on import, so load it once the stub is up.
  process.env.BACKEND_URL = backendUrl;
  ({ POST: proxyPost } = await import("@/app/api/tasks/route"));
});

after(() => {
  server.close();
  server.closeAllConnections();
});

beforeEach(() => {
  launched = [];
  configured = true;
});

const newKey = () => `key-${++keyCount}`;

function request(url: string, body: unknown, key?: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key !== undefined) headers["Idempotency-Key"] = key;
  return new Request(url, { method: "POST", headers, body: JSON.stringify(body) });
}

async function read(response: Response) {
  const data = await response.json();
  return { status: response.status, code: data.code, task: data.task as Task };
}

const submit = async (body: unknown, key?: string) =>
  read(await fetch(request(`${backendUrl}/tasks`, body, key)));

const submitViaProxy = async (body: unknown, key?: string) =>
  read(await proxyPost(request("http://localhost/api/tasks", body, key)));

for (const [name, send] of [
  ["Express", submit],
  ["Next.js proxy", submitViaProxy],
] as const) {
  test(`${name}: concurrent retries create one task and launch once`, async () => {
    const key = newKey();
    const results = await Promise.all(Array.from({ length: 20 }, () => send(input, key)));

    assert.equal(launched.length, 1);
    assert.deepEqual(new Set(results.map((r) => r.task.id)), new Set([launched[0].id]));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(results.filter((r) => r.status === 200).length, 19);
  });

  test(`${name}: a changed payload conflicts without launching`, async () => {
    const key = newKey();
    const original = await send(input, key);

    for (const change of [
      { title: "A different title" },
      { prompt: "A different prompt" },
      { category: "research" },
      { intentId: "intent-other" },
      { intentDigest: "digest-other" },
    ]) {
      const conflict = await send({ ...input, ...change }, key);
      assert.equal(conflict.status, 409);
      assert.equal(conflict.code, "idempotency_conflict");
    }
    assert.equal(launched.length, 1);

    // The conflict leaves the original reservation usable.
    assert.equal((await send(input, key)).task.id, original.task.id);
    assert.equal(launched.length, 1);
  });

  test(`${name}: identical tasks with different keys both launch`, async () => {
    const [a, b] = await Promise.all([send(input, newKey()), send(input, newKey())]);
    assert.deepEqual([a.status, b.status], [201, 201]);
    assert.notEqual(a.task.id, b.task.id);
    assert.equal(launched.length, 2);
  });

  test(`${name}: requests without a key are never deduplicated`, async () => {
    const [a, b] = await Promise.all([send(input), send(input)]);
    assert.deepEqual([a.status, b.status], [201, 201]);
    assert.notEqual(a.task.id, b.task.id);
    assert.equal(launched.length, 2);
  });
}

test("equivalent payloads match after normalization", async () => {
  const key = newKey();
  const original = await submit(input, key);
  const replay = await submit(
    {
      ignored: true,
      category: input.category,
      prompt: `${input.prompt}\n`,
      title: ` ${input.title} `,
      intentId: input.intentId,
      intentDigest: input.intentDigest,
    },
    key
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.task.id, original.task.id);
  assert.equal(launched.length, 1);
});

test("malformed keys are rejected without launching", async () => {
  for (const key of ["", "two keys", "first, second", "k".repeat(256)]) {
    const result = await submit(input, key);
    assert.equal(result.status, 400);
    assert.equal(result.code, "invalid_idempotency_key");
  }
  assert.equal(launched.length, 0);
});

test("rejected requests do not reserve the key", async () => {
  const key = newKey();
  assert.equal((await submit({ ...input, title: "x" }, key)).status, 400);
  configured = false;
  assert.equal((await submit(input, key)).status, 503);
  assert.equal(launched.length, 0);

  configured = true;
  assert.equal((await submit(input, key)).status, 201);
  assert.equal(launched.length, 1);
});

test("reviewed payment intents are bound to the idempotency key and consumed once", async () => {
  const source = `G${"A".repeat(55)}`;
  const destination = `G${"B".repeat(55)}`;
  const consumed = new Map<string, number>();
  const launchedTasks: Task[] = [];
  const reviewedApp = express();
  reviewedApp.use(express.json());
  reviewedApp.post(
    "/tasks",
    createTaskHandler({
      store: new Map(),
      isConfigured: () => true,
      launch: (task) => {
        launchedTasks.push(task);
      },
      cancelTokenFor: (taskId) => `cancel-${taskId}`,
      bindPaymentIntent: (body) => {
        if (body.category !== "execution-request") return undefined;
        const id = body.intentId ?? "";
        if (id === "stale-intent") {
          throw new PaymentIntentError("payment_intent_stale", "Preview changed.", 409);
        }
        if (consumed.has(id)) {
          throw new PaymentIntentError("payment_intent_consumed", "Already confirmed.", 409);
        }
        consumed.set(id, 1);
        return {
          id,
          network: "stellar-testnet",
          sourcePublicKey: source,
          destination,
          amountXlm: "0.0000001",
          configDigest: body.intentDigest ?? "",
        };
      },
    })
  );
  const server = reviewedApp.listen(0, "127.0.0.1");
  if (!server.listening) await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tasks`;
  try {
    const body = {
      title: "Confirm once",
      prompt: "Confirm this reviewed payment once.",
      category: "execution-request",
      intentId: "intent-a",
      intentDigest: "digest-a",
    };
    const post = async (payload: unknown, key: string) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(payload),
      });
      return { status: res.status, data: await res.json() };
    };

    const first = await post(body, "payment-key");
    assert.equal(first.status, 201);

    const retry = await post(body, "payment-key");
    assert.equal(retry.status, 200);
    assert.equal(retry.data.task.id, first.data.task.id);
    assert.equal(retry.data.cancelToken, first.data.cancelToken);
    assert.equal(consumed.get("intent-a"), 1);
    assert.equal(launchedTasks.length, 1);

    const changedId = await post(
      { ...body, intentId: "intent-b", intentDigest: "digest-b" },
      "payment-key"
    );
    assert.equal(changedId.status, 409);
    assert.equal(changedId.data.code, "idempotency_conflict");
    assert.equal(consumed.has("intent-b"), false);

    const changedDigest = await post(
      { ...body, intentDigest: "digest-b" },
      "payment-key"
    );
    assert.equal(changedDigest.status, 409);
    assert.equal(changedDigest.data.code, "idempotency_conflict");

    const stale = await post(
      { ...body, intentId: "stale-intent", intentDigest: "digest-stale" },
      "fresh-key"
    );
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error, "payment_intent_stale");
    assert.equal(consumed.has("stale-intent"), false);
    assert.equal(launchedTasks.length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
