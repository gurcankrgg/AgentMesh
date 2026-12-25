import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createApp } from "./app";
import type { Agent } from "@/lib/types";
import type { SettlementResult } from "@/lib/stellar/client";

const agents: Agent[] = (["researcher", "evaluator", "executor"] as const).map(
  (role) => ({
    name: role,
    stellarAccount: `G${"A".repeat(55)}`,
    description: role,
    role,
    capabilities:
      role === "researcher"
        ? ["research", "analysis"]
        : role === "evaluator"
          ? ["risk", "analysis"]
          : ["execution", "analysis"],
    skills: [role],
    axlPeerId: role,
    axlEndpoint: "http://127.0.0.1:8000",
    pricePerTaskUsdc: 0,
    model: "fixture",
    online: true,
  })
);

const receipt: SettlementResult = {
  operationId: "audit.fixture",
  txHash: "fixture-transaction-hash",
  ledger: 123,
  feeCharged: "100",
  auditArtifact: {
    version: 1,
    algorithm: "sha256",
    encoding: "base64",
    payload: "eyJmaXh0dXJlIjp0cnVlfQ==",
    digest: "a".repeat(64),
  },
  auditKey: "audit.fixture",
  sourceAccount: "fixture-source",
  destinationAccount: "fixture-destination",
  amountXlm: "0.0000001",
};

function validInput(title: string) {
  return {
    title,
    prompt: "Run the deterministic task lifecycle fixture",
    category: "execution-request",
  };
}

async function startServer(t: TestContext, app: ReturnType<typeof createApp>) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function waitForTask(baseUrl: string, taskId: string, cookie: string) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/tasks/${taskId}`, {
      headers: { Cookie: cookie },
    });
    const body = await response.json();
    if (body.task?.status === "execution-complete" || body.task?.status === "failed") {
      return body as {
        task: { status: string; riskDecision?: string };
        events: Array<{ type: string; payloadPreview?: string; data?: Record<string, unknown> }>;
        execution: SettlementResult | null;
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Task ${taskId} did not reach a terminal state`);
}

async function readStreamEvents(baseUrl: string, taskId: string, cookie: string) {
  const response = await fetch(`${baseUrl}/stream/${taskId}`, {
    headers: { Cookie: cookie },
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 3000;
  try {
    while (!text.includes('"type":"task.completed"') && !text.includes('"type":"execution.failed"')) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("Timed out reading task events")),
              Math.max(1, deadline - Date.now())
            );
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
      if (result.done) break;
      text += decoder.decode(result.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  return [...text.matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1]));
}

test("the HTTP lifecycle streams approval and returns its deterministic receipt", async (t) => {
  let settlements = 0;
  const app = createApp({
    requireProviderCredentials: false,
    providers: {
      discoverAgents: async () => agents,
      analyzeToken: async () => ({ sentiment: "neutral" }),
      scoreRisk: async () => ({
        risk_score: 8,
        decision: "approved",
        rationale: "Approved fixture",
        factors: ["fixture"],
        threshold: 6,
      }),
    },
    settle: async () => {
      settlements++;
      return receipt;
    },
    pingIntervalMs: 100,
  });
  const { baseUrl } = await startServer(t, app);

  const created = await fetch(`${baseUrl}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(validInput("Approved lifecycle fixture")),
  });
  assert.equal(created.status, 201);
  const setCookie = created.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(";")[0];
  const { task } = await created.json();
  const finalTask = await waitForTask(baseUrl, task.id, cookie);

  assert.equal(finalTask.task.status, "execution-complete");
  assert.equal(settlements, 1);
  assert.equal(finalTask.execution?.txHash, receipt.txHash);
  assert.equal(JSON.stringify(finalTask.events).includes(cookie.split("=")[1]), false);

  const events = await readStreamEvents(baseUrl, task.id, cookie);
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "task.submitted",
      "policy.applied",
      "discovery.completed",
      "skill.invoked",
      "skill.responded",
      "usage.recorded",
      "skill.invoked",
      "skill.responded",
      "usage.recorded",
      "stellar.authorized",
      "execution.requested",
      "execution.confirmed",
      "audit.recorded",
      "task.completed",
    ]
  );
  assert.equal(events.at(-1).data.auditKey, receipt.auditKey);

  const retrievedReceipt = await fetch(`${baseUrl}/tasks/${task.id}/receipt`, {
    headers: { Cookie: cookie },
  });
  assert.deepEqual(await retrievedReceipt.json(), { execution: finalTask.execution });
});

test("dropped first response without its cookie rejects the keyed retry and launches once", async (t) => {
  let settlements = 0;
  const app = createApp({
    requireProviderCredentials: false,
    providers: {
      discoverAgents: async () => agents,
      analyzeToken: async () => ({ sentiment: "neutral" }),
      scoreRisk: async () => ({
        risk_score: 8,
        decision: "approved",
        rationale: "Approved fixture",
        factors: ["fixture"],
        threshold: 6,
      }),
    },
    settle: async () => {
      settlements++;
      return receipt;
    },
  });
  const { baseUrl } = await startServer(t, app);
  const key = "dropped-first-response";
  const send = (headers: Record<string, string>) =>
    fetch(`${baseUrl}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key, ...headers },
      body: JSON.stringify(validInput("Dropped first response fixture")),
    });

  const first = await send({});
  assert.equal(first.status, 201);
  // The test saves the cookie to observe the task, but the retry below omits it,
  // as if Set-Cookie never reached the client.
  const cookie = first.headers.get("set-cookie")!.split(";")[0];
  const { task } = await first.json();

  const retry = await send({});
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).code, "idempotency_conflict");

  const finalTask = await waitForTask(baseUrl, task.id, cookie);
  assert.equal(finalTask.task.status, "execution-complete");
  assert.equal(settlements, 1);
});

test("risk rejection completes without calling settlement or returning a receipt", async (t) => {
  let settlements = 0;
  const app = createApp({
    requireProviderCredentials: false,
    providers: {
      discoverAgents: async () => agents,
      analyzeToken: async () => ({ sentiment: "negative" }),
      scoreRisk: async () => ({
        risk_score: 2,
        decision: "rejected",
        rationale: "Rejected fixture",
        factors: ["fixture"],
        threshold: 6,
      }),
    },
    settle: async () => {
      settlements++;
      return receipt;
    },
  });
  const { baseUrl } = await startServer(t, app);
  const created = await fetch(`${baseUrl}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(validInput("Rejected lifecycle fixture")),
  });
  const cookie = created.headers.get("set-cookie")!.split(";")[0];
  const { task } = await created.json();
  const finalTask = await waitForTask(baseUrl, task.id, cookie);

  assert.equal(finalTask.task.status, "execution-complete");
  assert.equal(finalTask.task.riskDecision, "rejected");
  assert.equal(finalTask.execution, null);
  assert.equal(settlements, 0);
  assert.equal(
    (await fetch(`${baseUrl}/tasks/${task.id}/receipt`, { headers: { Cookie: cookie } })).status,
    404
  );
  const events = await readStreamEvents(baseUrl, task.id, cookie);
  assert.equal(events.some((event) => event.type === "execution.requested"), false);
  assert.equal(events.at(-1).type, "task.completed");
});

test("provider and settlement failures expose no adapter error details", async (t) => {
  const secretError = "fixture-secret=never-stream-this";
  const providerApp = createApp({
    requireProviderCredentials: false,
    providers: {
      discoverAgents: async () => agents,
      analyzeToken: async () => {
        throw new Error(secretError);
      },
      scoreRisk: async () => ({
        risk_score: 8,
        decision: "approved",
        rationale: "Approved fixture",
        factors: ["fixture"],
        threshold: 6,
      }),
    },
    settle: async () => receipt,
  });
  const { baseUrl: providerUrl } = await startServer(t, providerApp);
  const providerCreated = await fetch(`${providerUrl}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(validInput("Provider failure fixture")),
  });
  const providerCookie = providerCreated.headers.get("set-cookie")!.split(";")[0];
  const { task: providerTask } = await providerCreated.json();
  const failedProvider = await waitForTask(providerUrl, providerTask.id, providerCookie);
  assert.equal(failedProvider.task.status, "failed");
  assert.equal(JSON.stringify(failedProvider.events).includes(secretError), false);

  const settlementApp = createApp({
    requireProviderCredentials: false,
    providers: {
      discoverAgents: async () => agents,
      analyzeToken: async () => ({ sentiment: "neutral" }),
      scoreRisk: async () => ({
        risk_score: 8,
        decision: "approved",
        rationale: "Approved fixture",
        factors: ["fixture"],
        threshold: 6,
      }),
    },
    settle: async () => {
      throw new Error(secretError);
    },
  });
  const { baseUrl: settlementUrl } = await startServer(t, settlementApp);
  const settlementCreated = await fetch(`${settlementUrl}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(validInput("Settlement failure fixture")),
  });
  const settlementCookie = settlementCreated.headers.get("set-cookie")!.split(";")[0];
  const { task: settlementTask } = await settlementCreated.json();
  const failedSettlement = await waitForTask(settlementUrl, settlementTask.id, settlementCookie);
  assert.equal(failedSettlement.task.status, "failed");
  assert.equal(JSON.stringify(failedSettlement.events).includes(secretError), false);
});

test("task ownership isolates list, detail, stream and receipt; expiry and revocation remove access", async (t) => {
  let timestamp = Date.now();
  const app = createApp({
    requireProviderCredentials: false,
    sessionTtlMs: 1000,
    now: () => new Date(timestamp),
    providers: {
      discoverAgents: async () => agents,
      analyzeToken: async () => ({ sentiment: "neutral" }),
      scoreRisk: async () => ({
        risk_score: 8,
        decision: "approved",
        rationale: "Approved fixture",
        factors: ["fixture"],
        threshold: 6,
      }),
    },
    settle: async () => receipt,
  });
  const { baseUrl } = await startServer(t, app);

  async function createOwnedTask(title: string) {
    const response = await fetch(`${baseUrl}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validInput(title)),
    });
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const { task } = await response.json();
    return { task, cookie };
  }

  const ownerA = await createOwnedTask("Owner A lifecycle task");
  const ownerB = await createOwnedTask("Owner B lifecycle task");
  assert.equal(
    await fetch(`${baseUrl}/session/revoke`, {
      method: "POST",
      headers: { Cookie: ownerB.cookie, Origin: "https://attacker.example" },
    }).then((response) => response.status),
    403
  );
  assert.equal(
    await fetch(`${baseUrl}/tasks/${ownerB.task.id}`, {
      headers: { Cookie: ownerB.cookie },
    }).then((response) => response.status),
    200
  );
  const tasksA = await fetch(`${baseUrl}/tasks`, { headers: { Cookie: ownerA.cookie } }).then((r) => r.json());
  const tasksB = await fetch(`${baseUrl}/tasks`, { headers: { Cookie: ownerB.cookie } }).then((r) => r.json());
  assert.deepEqual(tasksA.tasks.map((task: { id: string }) => task.id), [ownerA.task.id]);
  assert.deepEqual(tasksB.tasks.map((task: { id: string }) => task.id), [ownerB.task.id]);
  assert.equal(await fetch(`${baseUrl}/tasks`).then((r) => r.status), 200);

  for (const path of [
    `/tasks/${ownerA.task.id}`,
    `/stream/${ownerA.task.id}`,
    `/tasks/${ownerA.task.id}/receipt`,
  ]) {
    assert.equal(
      (await fetch(`${baseUrl}${path}`, { headers: { Cookie: ownerB.cookie } })).status,
      404,
      `${path} must not cross browser sessions`
    );
  }
  assert.equal(
    (await fetch(`${baseUrl}/tasks/${ownerA.task.id}`, { headers: { Cookie: ownerB.cookie } })).status,
    404
  );

  const revoke = await fetch(`${baseUrl}/session/revoke`, {
    method: "POST",
    headers: { Cookie: ownerB.cookie },
  });
  assert.equal(revoke.status, 204);
  assert.match(revoke.headers.get("set-cookie") ?? "", /Max-Age=0/);
  assert.equal(
    (await fetch(`${baseUrl}/tasks/${ownerB.task.id}`, { headers: { Cookie: ownerB.cookie } })).status,
    404
  );

  timestamp += 1001;
  assert.equal(
    (await fetch(`${baseUrl}/tasks/${ownerA.task.id}`, { headers: { Cookie: ownerA.cookie } })).status,
    404
  );
  assert.deepEqual(
    await fetch(`${baseUrl}/tasks`, { headers: { Cookie: ownerA.cookie } }).then((r) => r.json()),
    {
      tasks: [],
      page: { limit: 20, hasMore: false, nextCursor: null, total: 0 },
      queue: { active: 0, waiting: 0 },
    }
  );
});

async function openTaskStream(baseUrl: string, taskId: string, cookie: string) {
  const response = await fetch(`${baseUrl}/stream/${taskId}`, {
    headers: { Cookie: cookie },
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.match(decoder.decode(first.value, { stream: true }), /task\.submitted/);
  return reader;
}

async function expectStreamClosed(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const deadline = Date.now() + 2000;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    while (Date.now() < deadline) {
      const result = await Promise.race([
        reader.read().then((chunk) => (chunk.done ? "done" : "data")),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), Math.max(1, deadline - Date.now()));
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (result === "done") {
        closed = true;
        break;
      }
      if (result === "timeout") break;
    }
  } finally {
    if (timer) clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
  assert.equal(closed, true, "open event stream must close");
}

test("revoking a session closes its open event stream", async (t) => {
  const app = createApp({
    requireProviderCredentials: false,
    providers: {
      discoverAgents: async () => agents,
      analyzeToken: async () => ({ sentiment: "neutral" }),
      scoreRisk: async () => ({
        risk_score: 8,
        decision: "approved",
        rationale: "Approved fixture",
        factors: ["fixture"],
        threshold: 6,
      }),
    },
    settle: async () => receipt,
    pingIntervalMs: 100,
  });
  const { baseUrl } = await startServer(t, app);
  const created = await fetch(`${baseUrl}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(validInput("Stream revoke fixture")),
  });
  const cookie = created.headers.get("set-cookie")!.split(";")[0];
  const { task } = await created.json();
  const reader = await openTaskStream(baseUrl, task.id, cookie);

  const revoke = await fetch(`${baseUrl}/session/revoke`, {
    method: "POST",
    headers: { Cookie: `${cookie}; unrelated=keep-me` },
  });
  assert.equal(revoke.status, 204);
  await expectStreamClosed(reader);
});

test("session expiry closes its open event stream", async (t) => {
  const app = createApp({
    requireProviderCredentials: false,
    sessionTtlMs: 150,
    providers: {
      discoverAgents: async () => agents,
      analyzeToken: async () => ({ sentiment: "neutral" }),
      scoreRisk: async () => ({
        risk_score: 8,
        decision: "approved",
        rationale: "Approved fixture",
        factors: ["fixture"],
        threshold: 6,
      }),
    },
    settle: async () => receipt,
    pingIntervalMs: 100,
  });
  const { baseUrl } = await startServer(t, app);
  const created = await fetch(`${baseUrl}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(validInput("Stream expiry fixture")),
  });
  const cookie = created.headers.get("set-cookie")!.split(";")[0];
  const { task } = await created.json();
  const reader = await openTaskStream(baseUrl, task.id, cookie);
  await expectStreamClosed(reader);
});
