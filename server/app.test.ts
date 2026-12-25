import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { createApp, type AppDependencies } from "./app";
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

async function startHarness(options: HarnessOptions = {}) {
  let config = makeConfig();
  const riskDecision = options.riskDecision ?? "approved";
  const settlements: SettlementRequest[] = [];
  const riskCalls: Record<string, unknown>[] = [];
  const intentStore = new PaymentIntentStore(options.now, options.ttlMs);
  const agents = makeAgents();

  const deps: AppDependencies = {
    discoverAgents: async () => agents,
    analyzeToken: async () => ({ sentiment: "bullish", summary: "test" }),
    scoreRisk: async (params) => {
      riskCalls.push(params);
      return {
        risk_score: riskDecision === "approved" ? 8 : 3,
        decision: riskDecision,
        rationale: "Test risk decision",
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
    hasLlmCredentials: () => true,
    logError: () => {},
  };

  const app = createApp(deps);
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

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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

    const tasksRes = await fetch(`${harness.url}/tasks`);
    const tasks = await tasksRes.json();
    assert.equal(tasks.tasks.length, 0);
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

    const tasksRes = await fetch(`${harness.url}/tasks`);
    const tasks = await tasksRes.json();
    assert.equal(tasks.tasks.length, 0);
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
            event.payloadPreview?.includes("read-only category") === true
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
          event.payloadPreview?.includes("risk policy rejected") === true
      )
    );
  } finally {
    await harness.close();
  }
});
