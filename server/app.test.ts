import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { createBackendApp, type BackendOverrides } from "./index";
import {
  PaymentIntentStore,
  type PaymentConfig,
} from "@/lib/payments/intent";
import type {
  SettlementRequest,
  SettlementResult,
} from "@/lib/stellar/client";
import type { Agent, PaymentIntentPreview } from "@/lib/types";

function makeAgents(): Agent[] {
  return [
    {
      name: "research-alpha",
      stellarAccount: Keypair.random().publicKey(),
      description: "Research",
      role: "researcher",
      capabilities: ["research"],
      skills: ["analyze_token"],
      axlPeerId: "",
      axlEndpoint: "http://localhost:9003",
      pricePerTaskUsdc: 0,
      model: "test",
      online: true,
    },
    {
      name: "risk-sentinel",
      stellarAccount: Keypair.random().publicKey(),
      description: "Risk",
      role: "evaluator",
      capabilities: ["risk"],
      skills: ["score_risk"],
      axlPeerId: "",
      axlEndpoint: "http://localhost:9004",
      pricePerTaskUsdc: 0,
      model: "test",
      online: true,
    },
    {
      name: "execution-node",
      stellarAccount: Keypair.random().publicKey(),
      description: "Execution",
      role: "executor",
      capabilities: ["execution"],
      skills: ["execute_intent"],
      axlPeerId: "",
      axlEndpoint: "http://localhost:9005",
      pricePerTaskUsdc: 0,
      model: "test",
      online: true,
    },
  ];
}

function makeConfig(overrides: Partial<PaymentConfig> = {}): PaymentConfig {
  return {
    network: "stellar-testnet",
    horizonUrl: "https://horizon-testnet.stellar.org",
    sourcePublicKey: Keypair.random().publicKey(),
    destination: Keypair.random().publicKey(),
    amountXlm: "0.0000001",
    ...overrides,
  };
}

type HarnessOptions = {
  riskDecision?: "approved" | "rejected";
  now?: () => number;
  ttlMs?: number;
};

type TaskResponse = {
  id: string;
  status: string;
  paymentIntent?: unknown;
};

const DEFAULT_RISK_FACTORS = ["test factor"];

async function startHarness(options: HarnessOptions = {}) {
  let config = makeConfig();
  const riskDecision = options.riskDecision ?? "approved";
  const settlements: SettlementRequest[] = [];
  const riskCalls: Record<string, unknown>[] = [];
  const intentStore = new PaymentIntentStore(options.now, options.ttlMs);
  const agents = makeAgents();

  const deps: BackendOverrides = {
    discoverAgents: async () => agents,
    analyzeToken: async () => ({
      sentiment: "bullish",
      summary: "test",
      findings: ["test"],
    }),
    scoreRisk: async (params) => {
      riskCalls.push(params);
      return {
        risk_score: riskDecision === "approved" ? 8 : 3,
        decision: riskDecision,
        rationale: "Test risk decision",
        factors: DEFAULT_RISK_FACTORS,
      };
    },
    createExecutor: () => ({
      async settleAndRecordAudit(request): Promise<SettlementResult> {
        settlements.push(request);
        return {
          operationId: `audit.${request.taskId}`,
          txHash: "a".repeat(64),
          ledger: 12345,
          feeCharged: "100",
          auditArtifact: {
            version: 1,
            algorithm: "sha256",
            encoding: "base64",
            payload: "e30=",
            digest: "b".repeat(64),
          },
          auditKey: `audit.${request.taskId}`,
          sourceAccount: config.sourcePublicKey,
          destinationAccount: request.destination,
          amountXlm: request.amountXlm,
        };
      },
    }),
    readPaymentConfig: () => config,
    intentStore,
    readSettlementPause: () => ({
      paused: false,
      reason: "Test settlement pause disabled",
      source: "default",
      checkedAt: new Date().toISOString(),
    }),
    hasLlmCredentials: () => true,
    logError: () => {},
  };

  const app = createBackendApp(deps).app;
  const server = app.listen(0);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    settlements,
    riskCalls,
    intentStore,
    getConfig: () => config,
    setConfig: (next: PaymentConfig) => {
      config = next;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    },
  };
}

async function postJson(url: string, body: unknown, key?: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key !== undefined) headers["Idempotency-Key"] = key;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

async function getPreview(url: string): Promise<PaymentIntentPreview> {
  const res = await fetch(`${url}/payment-intents/preview`, { method: "POST" });
  assert.equal(res.status, 201);
  const data = await res.json();
  return data.preview as PaymentIntentPreview;
}

async function waitForTask(
  url: string,
  taskId: string,
  predicate: (task: TaskResponse) => boolean
) {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${url}/tasks/${taskId}`);
    if (res.ok) {
      const data = await res.json();
      if (predicate(data.task as TaskResponse)) {
        return data as { task: TaskResponse; events: { type: string; skill?: string; payloadPreview?: string }[] };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for task ${taskId}`);
}

async function listTasks(url: string) {
  const res = await fetch(`${url}/tasks`);
  assert.equal(res.status, 200);
  const data = await res.json();
  return data.tasks as TaskResponse[];
}

test("execution requests require a reviewed preview and settle the previewed values", async () => {
  const harness = await startHarness();
  try {
    const missingPreview = await postJson(`${harness.url}/tasks`, {
      title: "Unreviewed payment",
      prompt: "Send a payment without review",
      category: "execution-request",
    });
    assert.equal(missingPreview.res.status, 400);
    assert.equal(missingPreview.data.error, "invalid_input");

    const preview = await getPreview(harness.url);
    const config = harness.getConfig();
    assert.equal(preview.network, "stellar-testnet");
    assert.equal(preview.sourcePublicKey, config.sourcePublicKey);
    assert.equal(preview.destination, config.destination);
    assert.equal(preview.amountXlm, config.amountXlm);
    assert.ok(Date.parse(preview.expiresAt) > Date.parse(preview.createdAt));

    const { res, data } = await postJson(`${harness.url}/tasks`, {
      title: "Run an approved payment",
      prompt: "Send 999 XLM to a different address",
      category: "execution-request",
      intentId: preview.id,
      intentDigest: preview.configDigest,
    });
    assert.equal(res.status, 201);
    assert.equal(typeof data.cancelToken, "string");
    assert.deepEqual(data.task.paymentIntent, {
      id: preview.id,
      network: preview.network,
      sourcePublicKey: preview.sourcePublicKey,
      destination: preview.destination,
      amountXlm: preview.amountXlm,
      configDigest: preview.configDigest,
    });

    const completed = await waitForTask(
      harness.url,
      data.task.id,
      (task) => task.status === "execution-complete"
    );
    assert.equal(harness.riskCalls.length, 1);
    assert.equal(harness.settlements.length, 1);
    assert.equal(harness.settlements[0].destination, preview.destination);
    assert.equal(harness.settlements[0].amountXlm, preview.amountXlm);
    assert.ok(
      completed.events.some(
        (event) => event.type === "skill.responded" && event.skill === "score_risk"
      )
    );
    assert.ok(
      completed.events.some((event) => event.type === "execution.confirmed")
    );
  } finally {
    await harness.close();
  }
});

test("idempotent retry after a lost response returns the initial task and settles once", async () => {
  const harness = await startHarness();
  try {
    const preview = await getPreview(harness.url);
    const body = {
      title: "Retry a confirmed payment",
      prompt: "Confirm this reviewed payment more than once.",
      category: "execution-request",
      intentId: preview.id,
      intentDigest: preview.configDigest,
    };
    const key = "lost-response-key";

    const first = await postJson(`${harness.url}/tasks`, body, key);
    assert.equal(first.res.status, 201);
    assert.equal(typeof first.data.cancelToken, "string");

    const retry = await postJson(`${harness.url}/tasks`, body, key);
    assert.equal(retry.res.status, 200);
    assert.equal(retry.data.task.id, first.data.task.id);
    assert.equal(retry.data.cancelToken, first.data.cancelToken);
    assert.equal(harness.settlements.length <= 1, true);

    await waitForTask(
      harness.url,
      first.data.task.id,
      (task) => task.status === "execution-complete"
    );
    assert.equal(harness.settlements.length, 1);
    assert.equal(harness.riskCalls.length, 1);
    assert.equal((await listTasks(harness.url)).length, 1);

    const consumed = await postJson(`${harness.url}/tasks`, body, "new-key");
    assert.equal(consumed.res.status, 409);
    assert.equal(consumed.data.error, "payment_intent_consumed");
    assert.equal(harness.settlements.length, 1);
  } finally {
    await harness.close();
  }
});

test("a changed preview under the same key neither launches nor consumes another payment", async () => {
  const harness = await startHarness();
  try {
    const previewA = await getPreview(harness.url);
    const previewB = await getPreview(harness.url);
    const bodyA = {
      title: "Reviewed payment A",
      prompt: "Confirm the first reviewed payment.",
      category: "execution-request",
      intentId: previewA.id,
      intentDigest: previewA.configDigest,
    };
    const key = "changed-preview-key";

    const first = await postJson(`${harness.url}/tasks`, bodyA, key);
    assert.equal(first.res.status, 201);

    const changed = await postJson(
      `${harness.url}/tasks`,
      {
        ...bodyA,
        intentId: previewB.id,
        intentDigest: previewB.configDigest,
      },
      key
    );
    assert.equal(changed.res.status, 409);
    assert.equal(changed.data.code, "idempotency_conflict");

    const replay = await postJson(`${harness.url}/tasks`, bodyA, key);
    assert.equal(replay.res.status, 200);
    assert.equal(replay.data.task.id, first.data.task.id);

    // The second preview was never consumed by the conflicting request.
    const cancel = await fetch(`${harness.url}/payment-intents/${previewB.id}`, {
      method: "DELETE",
    });
    assert.equal(cancel.status, 200);
    assert.deepEqual(await cancel.json(), { cancelled: true });

    await waitForTask(
      harness.url,
      first.data.task.id,
      (task) => task.status === "execution-complete"
    );
    assert.equal(harness.settlements.length, 1);
    assert.equal((await listTasks(harness.url)).length, 1);
  } finally {
    await harness.close();
  }
});

test("dismissing a preview revokes it without creating a task or settlement", async () => {
  const harness = await startHarness();
  try {
    const preview = await getPreview(harness.url);
    const cancel = await fetch(
      `${harness.url}/payment-intents/${preview.id}`,
      { method: "DELETE" }
    );
    assert.equal(cancel.status, 200);
    assert.deepEqual(await cancel.json(), { cancelled: true });

    const { res } = await postJson(`${harness.url}/tasks`, {
      title: "Cancelled payment",
      prompt: "This preview was cancelled",
      category: "execution-request",
      intentId: preview.id,
      intentDigest: preview.configDigest,
    });
    assert.equal(res.status, 404);
    assert.equal(harness.settlements.length, 0);
    assert.equal((await listTasks(harness.url)).length, 0);
  } finally {
    await harness.close();
  }
});

test("configuration drift rejects a stale preview before task creation", async () => {
  const harness = await startHarness();
  try {
    const preview = await getPreview(harness.url);
    harness.setConfig({
      ...harness.getConfig(),
      amountXlm: "0.0000002",
    });

    const { res, data } = await postJson(`${harness.url}/tasks`, {
      title: "Drifted payment",
      prompt: "Confirm a preview after settings changed",
      category: "execution-request",
      intentId: preview.id,
      intentDigest: preview.configDigest,
    });
    assert.equal(res.status, 409);
    assert.equal(data.error, "payment_intent_stale");
    assert.equal(harness.settlements.length, 0);
    assert.equal((await listTasks(harness.url)).length, 0);
  } finally {
    await harness.close();
  }
});

test("expired previews are rejected before task creation", async () => {
  let now = Date.parse("2026-12-23T12:00:00.000Z");
  const harness = await startHarness({ now: () => now, ttlMs: 1_000 });
  try {
    const preview = await getPreview(harness.url);
    now += 1_001;

    const { res, data } = await postJson(`${harness.url}/tasks`, {
      title: "Expired payment",
      prompt: "Confirm an expired preview",
      category: "execution-request",
      intentId: preview.id,
      intentDigest: preview.configDigest,
    });
    assert.equal(res.status, 410);
    assert.equal(data.error, "payment_intent_expired");
    assert.equal(harness.settlements.length, 0);
  } finally {
    await harness.close();
  }
});

test("read-only categories stay simple and never call the executor", async () => {
  const harness = await startHarness();
  try {
    for (const category of [
      "research",
      "risk-analysis",
      "wallet-monitoring",
    ] as const) {
      const { res, data } = await postJson(`${harness.url}/tasks`, {
        title: `Read only ${category}`,
        prompt: "Explain the configured payment risks without sending funds.",
        category,
      });
      assert.equal(res.status, 201);
      assert.equal(data.task.paymentIntent, undefined);

      const completed = await waitForTask(
        harness.url,
        data.task.id,
        (task) => task.status === "execution-complete"
      );
      assert.ok(
        completed.events.some(
          (event) =>
            event.type === "task.completed" &&
            event.payloadPreview?.includes("Read-only task completed without settlement") === true
        )
      );
    }
    assert.equal(harness.settlements.length, 0);
  } finally {
    await harness.close();
  }
});

test("risk rejection preserves the no-payment decision gate", async () => {
  const harness = await startHarness({ riskDecision: "rejected" });
  try {
    const preview = await getPreview(harness.url);
    const { res, data } = await postJson(`${harness.url}/tasks`, {
      title: "Rejected payment",
      prompt: "Risk policy should reject this request",
      category: "execution-request",
      intentId: preview.id,
      intentDigest: preview.configDigest,
    });
    assert.equal(res.status, 201);

    const completed = await waitForTask(
      harness.url,
      data.task.id,
      (task) => task.status === "execution-complete"
    );
    assert.equal(harness.riskCalls.length, 1);
    assert.equal(harness.settlements.length, 0);
    assert.equal(
      completed.events.some(
        (event) => event.type === "execution.confirmed"
      ),
      false
    );
    assert.ok(
      completed.events.some(
        (event) =>
          event.type === "task.completed" &&
          event.payloadPreview?.includes("Risk rejected") === true
      )
    );
  } finally {
    await harness.close();
  }
});
