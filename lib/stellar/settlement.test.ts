import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { Horizon, Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { StellarTestnetClient } from "./client";
import type { LookupBudget } from "./reconcile";
import { refreshExecution, settleWithEvents } from "./settlement";
import { applyEvent, type TaskSnapshot } from "@/lib/tasks/projection";
import type { CoordinationEvent } from "@/lib/types";

/*
 * The real Stellar SDK runs against a scripted Horizon on localhost, so its own
 * error types and record parsing are exercised. Nothing reaches a real network.
 */
type Reply =
  | "drop"
  | "hang"
  | { status: number; body?: Record<string, unknown> }
  | ((txHash: string) => { status: number; body: Record<string, unknown> });

const BUDGET: LookupBudget = { attempts: 4, intervalMs: 1, requestTimeoutMs: 150 };
const SUBMIT_DEADLINE_MS = 200;
const DESTINATION = Keypair.random().publicKey();
const NOT_FOUND: Reply = { status: 404, body: { title: "Resource Missing" } };
const TIMEOUT: Reply = { status: 504, body: { title: "Timeout" } };

const included =
  (successful: boolean): Reply =>
  (hash) => ({
    status: 200,
    body: {
      _links: { ledger: { href: "http://127.0.0.1/ledgers/77" } },
      id: hash,
      hash,
      successful,
      ledger: 77,
      fee_charged: "400",
    },
  });

async function scenario(t: TestContext, submit: Reply, lookups: Reply[]) {
  // A new account each time, so scenarios never share a queue.
  const signer = Keypair.random();
  const submitted: string[] = [];
  const lookedUp: string[] = [];

  const respond = (res: ServerResponse, reply: Reply, hash: string) => {
    if (reply === "hang") return;
    if (reply === "drop") return void res.destroy();
    const { status, body } = typeof reply === "function" ? reply(hash) : reply;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body ?? {}));
  };

  const http = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "POST" && path === "/transactions") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const envelope = new URLSearchParams(body).get("tx") ?? "";
      const hash = Buffer.from(
        TransactionBuilder.fromXDR(envelope, Networks.TESTNET).hash()
      ).toString("hex");
      submitted.push(hash);
      return respond(res, submit, hash);
    }
    if (path.startsWith("/transactions/")) {
      const hash = path.split("/")[2];
      lookedUp.push(hash);
      return respond(res, lookups.shift() ?? NOT_FOUND, hash);
    }
    if (path === "/ledgers") {
      return respond(res, {
        status: 200,
        body: { _links: {}, _embedded: { records: [{ base_reserve_in_stroops: 5_000_000 }] } },
      }, "");
    }
    // Everything else is a preflight read.
    const account = path.startsWith("/accounts/") ? path.split("/")[2] : undefined;
    return respond(res, {
      status: 200,
      body: account
        ? {
            id: account,
            account_id: account,
            sequence: "1",
            balances: [{ asset_type: "native", balance: "100.0000000", selling_liabilities: "0.0000000" }],
            subentry_count: 0,
            num_sponsoring: 0,
            num_sponsored: 0,
            data_attr: {},
            data: {},
          }
        : {
            network_passphrase: Networks.TESTNET,
            last_ledger_base_fee: "100",
          },
    }, "");
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    http.closeAllConnections();
    http.close();
  });

  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const server = new Horizon.Server(url, { allowHttp: true });
  const client = new StellarTestnetClient(signer.secret(), undefined, {
    server,
    deadlineMs: SUBMIT_DEADLINE_MS,
    lookupBudget: BUDGET,
  });

  const events: CoordinationEvent[] = [];
  const state: TaskSnapshot = {
    execution: null,
    events: [],
    task: {
      id: "task-35",
      title: "Settle",
      prompt: "Settle the approved request",
      category: "execution-request",
      status: "execution-pending",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      participants: [],
    },
  };
  const emit = (event: Omit<CoordinationEvent, "id" | "timestamp">) => {
    if (event.type === "execution.signed") {
      assert.equal(submitted.length, 0, "the hash is published before submission");
    }
    const full = { ...event, id: String(events.length), timestamp: new Date().toISOString() };
    events.push(full);
    Object.assign(state, applyEvent(state, full));
  };

  const request = {
    taskId: "task-35",
    destination: DESTINATION,
    amountXlm: "0.0000001",
    participants: ["research-alpha"],
    riskScore: 8,
    riskDecision: "approved" as const,
    outcome: "approved",
  };
  return {
    client,
    server,
    emit,
    request,
    state,
    submitted,
    lookedUp,
    lookups,
    types: () => events.map((event) => event.type),
    settle: () => settleWithEvents(client, request, "execution-node", emit),
    refresh: () => refreshExecution(server, state.execution!, "execution-node", emit, { budget: BUDGET }),
  };
}

type Scenario = Awaited<ReturnType<typeof scenario>>;

function assertOneSubmission({ submitted, lookedUp, state }: Scenario) {
  assert.equal(submitted.length, 1, "exactly one submission");
  assert.equal(state.execution?.txHash, submitted[0]);
  assert.equal(state.task.executionTxHash, submitted[0]);
  assert.ok(lookedUp.every((hash) => hash === submitted[0]), "only the original hash is read");
}

const CONFIRMED = ["execution.signed", "execution.confirmed", "audit.recorded", "task.completed"];

test("a direct confirmation needs no lookup", async (t) => {
  const s = await scenario(t, included(true), []);
  await s.settle();
  assertOneSubmission(s);
  assert.equal(s.lookedUp.length, 0);
  assert.deepEqual(s.types(), CONFIRMED);
  assert.equal(s.state.execution?.ledger, 77);
});

test("a timeout followed by confirmation succeeds", async (t) => {
  const s = await scenario(t, TIMEOUT, [NOT_FOUND, included(true)]);
  await s.settle();
  assertOneSubmission(s);
  assert.equal(s.lookedUp.length, 2);
  assert.deepEqual(s.types(), CONFIRMED);
  assert.equal(s.state.execution?.status, "succeeded");
  assert.equal(s.state.execution?.ledger, 77);
  assert.equal(s.state.execution?.feeCharged, "400");
  assert.equal(s.state.task.status, "execution-complete");
});

test("a definitive rejection fails without a lookup", async (t) => {
  const s = await scenario(
    t,
    {
      status: 400,
      body: {
        extras: {
          result_codes: { transaction: "tx_failed", operations: ["op_underfunded"] },
        },
      },
    },
    [included(true)]
  );
  await s.settle();
  assertOneSubmission(s);
  assert.equal(s.lookedUp.length, 0);
  assert.deepEqual(s.types(), ["execution.signed", "execution.failed"]);
  assert.equal(s.state.execution?.status, "failed");
  assert.match(s.state.execution?.errorMessage ?? "", /tx_failed, op_underfunded/);
  assert.equal(s.state.task.status, "failed");
});

test("an incomplete lookup record is not a confirmation", async (t) => {
  const s = await scenario(t, TIMEOUT, [
    (hash) => ({ status: 200, body: { hash, successful: true } }),
  ]);
  await s.settle();
  assertOneSubmission(s);
  assert.equal(s.state.execution?.status, "confirmation-pending");
});

test("a transaction included as failed is a rejection", async (t) => {
  const s = await scenario(t, "drop", [included(false)]);
  await s.settle();
  assertOneSubmission(s);
  assert.equal(s.state.execution?.status, "failed");
});

test("transient lookup errors do not end reconciliation", async (t) => {
  const s = await scenario(t, "drop", [{ status: 503 }, "drop", "hang", included(true)]);
  await s.settle();
  assertOneSubmission(s);
  assert.equal(s.lookedUp.length, 4);
  assert.equal(s.state.execution?.status, "succeeded");
});

for (const [name, reply] of [
  ["429", { status: 429 }],
  ["400 without result codes", { status: 400, body: { title: "Bad Request" } }],
  ["200 with an unusable body", { status: 200, body: {} }],
] as [string, Reply][]) {
  test(`a ${name} response is ambiguous, not a rejection`, async (t) => {
    const s = await scenario(t, reply, [included(true)]);
    await s.settle();
    assertOneSubmission(s);
    assert.equal(s.lookedUp.length, 1);
    assert.equal(s.state.execution?.status, "succeeded");
  });
}

test("an expired budget stays pending until a manual refresh confirms it", async (t) => {
  const s = await scenario(t, TIMEOUT, []);
  await s.settle();
  assertOneSubmission(s);
  assert.equal(s.lookedUp.length, BUDGET.attempts);
  assert.deepEqual(s.types(), ["execution.signed", "execution.unresolved"]);
  assert.equal(s.state.execution?.status, "confirmation-pending");
  assert.equal(s.state.task.status, "confirmation-pending");

  assert.equal((await s.refresh())?.status, "unresolved");
  assert.equal(s.types().length, 2, "an unresolved refresh adds no event");
  assert.equal(s.state.task.status, "confirmation-pending");

  s.lookups.push(included(true));
  assert.equal((await s.refresh())?.status, "confirmed");
  assertOneSubmission(s);
  assert.equal(s.state.execution?.status, "succeeded");
  assert.equal(s.state.task.status, "execution-complete");
  assert.deepEqual(s.types().slice(2), CONFIRMED.slice(1));

  const reads = s.lookedUp.length;
  assert.equal(await s.refresh(), null, "a resolved execution is not looked up again");
  assert.equal(s.lookedUp.length, reads);
});

test("a manual refresh can prove rejection", async (t) => {
  const s = await scenario(t, TIMEOUT, []);
  await s.settle();
  s.lookups.push(included(false));
  assert.equal((await s.refresh())?.status, "rejected");
  assertOneSubmission(s);
  assert.equal(s.state.task.status, "failed");
});

test("nothing is submitted when the hash cannot be retained", async (t) => {
  const s = await scenario(t, included(true), []);
  await assert.rejects(
    s.client.settleAndRecordAudit({
      ...s.request,
      onSubmissionStarted: () => {
        throw new Error("store unavailable");
      },
    }),
    /store unavailable/
  );
  assert.equal(s.submitted.length, 0);
});

test("a submission that never resolves stays pending and keeps its hash and artifact", async (t) => {
  const s = await scenario(t, included(true), []);
  // Not even a connection error: the promise is simply never settled.
  let submissions = 0;
  s.server.submitTransaction = (() => {
    submissions += 1;
    return new Promise(() => {});
  }) as typeof s.server.submitTransaction;

  await s.settle();
  assert.equal(submissions, 1);
  assert.equal(s.lookedUp.length, BUDGET.attempts, "the lookup starts after the deadline");
  assert.deepEqual(s.types(), ["execution.signed", "execution.unresolved"]);
  assert.equal(s.state.task.status, "confirmation-pending");
  const pending = s.state.execution;
  assert.equal(pending?.status, "confirmation-pending");
  assert.match(pending?.txHash ?? "", /^[0-9a-f]{64}$/);
  assert.ok(pending?.auditArtifact);

  s.lookups.push(included(true));
  assert.equal((await s.refresh())?.status, "confirmed");
  const settled = s.state.execution;
  assert.equal(settled?.status, "succeeded");
  assert.equal(s.state.task.status, "execution-complete");
  for (const field of [
    "txHash", "auditArtifact", "auditKey", "operationId", "sourceAccount",
    "destinationAccount", "amountXlm", "participants", "startedAt",
  ] as const) {
    assert.deepEqual(settled?.[field], pending?.[field], `${field} survives the refresh`);
  }
  assert.equal(submissions, 1, "a refresh never submits");
  assert.ok(s.lookedUp.every((hash) => hash === pending?.txHash), "only the original hash is read");
});

test("a late confirmation found after the deadline settles without a refresh", async (t) => {
  const s = await scenario(t, "hang", [NOT_FOUND, included(true)]);
  await s.settle();
  assertOneSubmission(s);
  assert.deepEqual(s.types(), CONFIRMED);
  assert.ok(s.state.execution?.auditArtifact);
});

test("a failure without the hash does not resolve a pending payment", async (t) => {
  const s = await scenario(t, TIMEOUT, []);
  await s.settle();
  s.emit({ taskId: "task-35", type: "execution.failed", layer: "system" });
  assert.equal(s.state.task.status, "confirmation-pending");
  assert.equal(s.state.execution?.status, "confirmation-pending");
});
