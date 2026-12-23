import assert from "node:assert/strict";
import test from "node:test";
import { Account, Keypair, type Transaction } from "@stellar/stellar-sdk";
import { ExecutionResultSchema } from "@/lib/types";
import {
  StellarTestnetClient,
  sanitizeTaskId,
  type StellarHorizonAdapter,
  type StellarTestnetClientOptions,
} from "./client";

function makeAdapter(overrides: {
  baseFee?: number;
  feeResult?: () => Promise<{ hash?: string; ledger?: number; fee_charged?: string | number }>;
  submitResult?: (transaction: Transaction) => Promise<{
    hash: string;
    ledger: number;
    successful: boolean;
  }>;
}) {
  const signer = Keypair.random();
  const destination = Keypair.random();
  const state = {
    submitCount: 0,
    feeLookupCount: 0,
    submittedFee: undefined as string | undefined,
  };
  const adapter: StellarHorizonAdapter = {
    async loadAccount(accountId: string) {
      return new Account(accountId, "1");
    },
    async fetchBaseFee() {
      return overrides.baseFee ?? 100;
    },
    async submitTransaction(transaction: Transaction) {
      state.submitCount += 1;
      state.submittedFee = String(transaction.fee);
      if (overrides.submitResult) return overrides.submitResult(transaction);
      return { hash: "abc123", ledger: 42, successful: true };
    },
    async fetchTransaction() {
      state.feeLookupCount += 1;
      if (overrides.feeResult) return overrides.feeResult();
      return { hash: "abc123", ledger: 42, fee_charged: "170" };
    },
  };
  return { signer, destination, adapter, state };
}

function makeClient(
  fixture: ReturnType<typeof makeAdapter>,
  options: StellarTestnetClientOptions = {}
) {
  return new StellarTestnetClient(fixture.signer.secret(), undefined, {
    horizon: fixture.adapter,
    ...options,
  });
}

function request(fixture: ReturnType<typeof makeAdapter>, taskId = "task-1") {
  return {
    taskId,
    destination: fixture.destination.publicKey(),
    amountXlm: "0.0000001",
    participants: ["research-alpha", "risk-sentinel", "execution-node"],
    riskScore: 7,
    riskDecision: "approved" as const,
    outcome: "approved",
  };
}

test("sanitizeTaskId normalizes task identifiers for Stellar data keys", () => {
  assert.equal(sanitizeTaskId("Meridian-Smoke_01"), "meridiansmok");
});

test("sanitizeTaskId enforces the twelve-character audit-key budget", () => {
  assert.equal(sanitizeTaskId("abcdefghijklmnop"), "abcdefghijkl");
});

test("sanitizeTaskId falls back when no safe characters remain", () => {
  assert.equal(sanitizeTaskId("---___!!!"), "task");
});

test("records submitted bid and actual charged fee from the confirmed Horizon transaction", async () => {
  const fixture = makeAdapter({
    baseFee: 250,
    feeResult: async () => ({ hash: "abc123", ledger: 42, fee_charged: "170" }),
  });
  const result = await makeClient(fixture).settleAndRecordAudit(request(fixture));

  assert.equal(result.txHash, "abc123");
  assert.equal(result.ledger, 42);
  assert.equal(result.feeSubmitted, fixture.state.submittedFee);
  assert.notEqual(result.feeSubmitted, "170");
  assert.equal(result.feeCharged, "170");
  assert.equal(result.feeChargedUnavailable, false);
  assert.equal(fixture.state.submitCount, 1);
  assert.equal(fixture.state.feeLookupCount, 1);
});

test("preserves an exact zero charged fee instead of treating it as unavailable", async () => {
  const stringFixture = makeAdapter({
    feeResult: async () => ({ hash: "abc123", ledger: 42, fee_charged: "0" }),
  });
  const stringResult = await makeClient(stringFixture).settleAndRecordAudit(
    request(stringFixture)
  );
  assert.equal(stringResult.feeCharged, "0");
  assert.equal(stringResult.feeChargedUnavailable, false);

  const numberFixture = makeAdapter({
    feeResult: async () => ({ hash: "abc123", ledger: 42, fee_charged: 0 }),
  });
  const numberResult = await makeClient(numberFixture).settleAndRecordAudit(
    request(numberFixture)
  );
  assert.equal(numberResult.feeCharged, "0");
  assert.equal(numberResult.feeChargedUnavailable, false);
});

test("distinguishes a missing confirmed fee from a zero fee", async () => {
  const fixture = makeAdapter({
    feeResult: async () => ({ hash: "abc123", ledger: 42 }),
  });
  const result = await makeClient(fixture).settleAndRecordAudit(request(fixture));

  assert.equal(result.feeCharged, undefined);
  assert.equal(result.feeChargedUnavailable, true);
  assert.match(result.feeLookupError ?? "", /fee_charged/);
  assert.equal(result.feeSubmitted, fixture.state.submittedFee);
});

test("a failed fee lookup keeps the confirmed receipt and never submits another payment", async () => {
  const fixture = makeAdapter({
    feeResult: async () => {
      throw new Error("horizon unavailable");
    },
  });
  const result = await makeClient(fixture).settleAndRecordAudit(request(fixture));

  assert.equal(result.txHash, "abc123");
  assert.equal(result.ledger, 42);
  assert.equal(result.feeSubmitted, fixture.state.submittedFee);
  assert.equal(result.feeCharged, undefined);
  assert.equal(result.feeChargedUnavailable, true);
  assert.match(result.feeLookupError ?? "", /horizon unavailable/);
  assert.equal(fixture.state.submitCount, 1);
});

test("waits for a delayed confirmed fee lookup", async () => {
  const fixture = makeAdapter({
    feeResult: () =>
      new Promise((resolve) => {
        setTimeout(
          () => resolve({ hash: "abc123", ledger: 42, fee_charged: "900" }),
          30
        );
      }),
  });
  const result = await makeClient(fixture, { feeLookupTimeoutMs: 500 }).settleAndRecordAudit(
    request(fixture)
  );

  assert.equal(result.feeCharged, "900");
  assert.equal(result.feeChargedUnavailable, false);
  assert.equal(fixture.state.submitCount, 1);
});

test("times out a delayed fee lookup as unavailable without resubmitting", async () => {
  const fixture = makeAdapter({
    feeResult: () =>
      new Promise((resolve) => {
        setTimeout(
          () => resolve({ hash: "abc123", ledger: 42, fee_charged: "900" }),
          40
        );
      }),
  });
  const result = await makeClient(fixture, { feeLookupTimeoutMs: 5 }).settleAndRecordAudit(
    request(fixture)
  );

  assert.equal(result.txHash, "abc123");
  assert.equal(result.feeCharged, undefined);
  assert.equal(result.feeChargedUnavailable, true);
  assert.match(result.feeLookupError ?? "", /Timed out/);
  assert.equal(fixture.state.submitCount, 1);
});

test("failed submissions reject without looking up a fee", async () => {
  const fixture = makeAdapter({
    submitResult: async () => ({ hash: "failed-hash", ledger: 0, successful: false }),
  });
  await assert.rejects(
    makeClient(fixture).settleAndRecordAudit(request(fixture)),
    /was not successful/
  );
  assert.equal(fixture.state.submitCount, 1);
  assert.equal(fixture.state.feeLookupCount, 0);
});

test("legacy execution receipts remain readable without the new fee fields", () => {
  const legacy = ExecutionResultSchema.parse({
    taskId: "old-task",
    operationId: "audit.oldtask",
    status: "succeeded",
    txHash: "legacy-hash",
    ledger: 10,
    feeCharged: "400 stroops",
    chain: "stellar-testnet",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:05.000Z",
    logs: [],
  });
  assert.equal(legacy.feeCharged, "400 stroops");
  assert.equal(legacy.feeSubmitted, undefined);
});
