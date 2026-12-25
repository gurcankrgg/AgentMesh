import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  executeReviewedPayment,
  type PaymentExecutor,
} from "./execution";
import {
  PaymentIntentError,
  PaymentIntentStore,
  isValidStellarAmount,
  paymentConfigFingerprint,
  readPaymentConfig,
  type PaymentConfig,
} from "./intent";

function testConfig(overrides: Partial<PaymentConfig> = {}): PaymentConfig {
  const source = Keypair.random();
  const destination = Keypair.random();
  return {
    network: "stellar-testnet",
    horizonUrl: "https://horizon-testnet.stellar.org",
    sourcePublicKey: source.publicKey(),
    destination: destination.publicKey(),
    amountXlm: "0.0000001",
    ...overrides,
  };
}

test("readPaymentConfig derives the public source key without exposing the secret", () => {
  const source = Keypair.random();
  const destination = Keypair.random();
  const env = {
    STELLAR_EXECUTOR_SECRET: source.secret(),
    STELLAR_EXECUTION_DESTINATION: destination.publicKey(),
    STELLAR_EXECUTION_AMOUNT_XLM: "0.0000002",
  };

  const config = readPaymentConfig(env);
  assert.equal(config.network, "stellar-testnet");
  assert.equal(config.sourcePublicKey, source.publicKey());
  assert.equal(config.destination, destination.publicKey());
  assert.equal(config.amountXlm, "0.0000002");
  assert.equal(JSON.stringify(config).includes(source.secret()), false);
});

test("readPaymentConfig rejects invalid payment configuration", () => {
  const source = Keypair.random();
  const destination = Keypair.random();
  const base = {
    STELLAR_EXECUTOR_SECRET: source.secret(),
    STELLAR_EXECUTION_DESTINATION: destination.publicKey(),
    STELLAR_EXECUTION_AMOUNT_XLM: "0.0000001",
  };

  assert.throws(
    () => readPaymentConfig({ ...base, STELLAR_EXECUTION_DESTINATION: "not-a-key" }),
    (error: unknown) =>
      error instanceof PaymentIntentError &&
      error.code === "payment_configuration_invalid"
  );
  assert.throws(
    () => readPaymentConfig({ ...base, STELLAR_EXECUTION_AMOUNT_XLM: "0" }),
    (error: unknown) =>
      error instanceof PaymentIntentError &&
      error.code === "payment_configuration_invalid"
  );
  assert.throws(
    () => readPaymentConfig({ ...base, STELLAR_EXECUTION_AMOUNT_XLM: "0.00000001" }),
    (error: unknown) =>
      error instanceof PaymentIntentError &&
      error.code === "payment_configuration_invalid"
  );
});

test("isValidStellarAmount enforces positive stroop precision", () => {
  assert.equal(isValidStellarAmount("0.0000001"), true);
  assert.equal(isValidStellarAmount("10"), true);
  assert.equal(isValidStellarAmount("0"), false);
  assert.equal(isValidStellarAmount("-1"), false);
  assert.equal(isValidStellarAmount("1.00000001"), false);
  assert.equal(isValidStellarAmount("1e3"), false);
});

test("paymentConfigFingerprint changes when payment settings drift", () => {
  const config = testConfig();
  assert.notEqual(
    paymentConfigFingerprint(config),
    paymentConfigFingerprint({ ...config, amountXlm: "0.0000002" })
  );
  assert.notEqual(
    paymentConfigFingerprint(config),
    paymentConfigFingerprint({
      ...config,
      destination: Keypair.random().publicKey(),
    })
  );
});

test("PaymentIntentStore rejects expired and consumed previews", () => {
  let now = Date.parse("2026-12-23T12:00:00.000Z");
  const store = new PaymentIntentStore(() => now, 1_000, () => "preview-1");
  const config = testConfig();
  const preview = store.createPreview(config);

  const binding = store.consumePreview(preview.id, { currentConfig: config });
  assert.equal(binding.destination, config.destination);
  assert.throws(
    () => store.consumePreview(preview.id, { currentConfig: config }),
    (error: unknown) =>
      error instanceof PaymentIntentError &&
      error.code === "payment_intent_consumed"
  );

  now += 1_001;
  const secondPreview = store.createPreview(config);
  now += 1_001;
  assert.throws(
    () => store.consumePreview(secondPreview.id, { currentConfig: config }),
    (error: unknown) =>
      error instanceof PaymentIntentError &&
      error.code === "payment_intent_expired"
  );
});

test("executeReviewedPayment binds settlement to previewed values and checks risk and drift", async () => {
  const config = testConfig();
  const store = new PaymentIntentStore(
    () => Date.parse("2026-12-23T12:00:00.000Z"),
    60_000,
    () => "preview-2"
  );
  const intent = store.consumePreview(store.createPreview(config).id, {
    currentConfig: config,
  });
  const requests: Parameters<PaymentExecutor["settleAndRecordAudit"]>[0][] = [];
  const executor: PaymentExecutor = {
    async settleAndRecordAudit(request) {
      requests.push(request);
      return {
        operationId: "audit.test",
        txHash: "a".repeat(64),
        ledger: 1,
        feeCharged: "100",
        auditArtifact: {
          version: 1,
          algorithm: "sha256",
          encoding: "base64",
          payload: "e30=",
          digest: "b".repeat(64),
        },
        auditKey: "audit.test",
        sourceAccount: config.sourcePublicKey,
        destinationAccount: request.destination,
        amountXlm: request.amountXlm,
      };
    },
  };

  await assert.rejects(
    executeReviewedPayment(
      {
        taskId: "task-rejected",
        intent,
        participants: ["research-alpha", "risk-sentinel", "execution-node"],
        riskDecision: "rejected",
        outcome: "rejected",
      },
      executor
    ),
    (error: unknown) =>
      error instanceof PaymentIntentError && error.code === "risk_not_approved"
  );
  assert.equal(requests.length, 0);

  await assert.rejects(
    executeReviewedPayment(
      {
        taskId: "task-drifted",
        intent,
        participants: ["research-alpha", "risk-sentinel", "execution-node"],
        riskDecision: "approved",
        outcome: "approved",
        currentConfig: { ...config, destination: Keypair.random().publicKey() },
      },
      executor
    ),
    (error: unknown) =>
      error instanceof PaymentIntentError && error.code === "payment_intent_stale"
  );
  assert.equal(requests.length, 0);

  const result = await executeReviewedPayment(
    {
      taskId: "task-approved",
      intent,
      participants: ["research-alpha", "risk-sentinel", "execution-node"],
      riskDecision: "approved",
      outcome: "approved",
      currentConfig: config,
    },
    executor
  );
  assert.equal(result.txHash, "a".repeat(64));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].destination, intent.destination);
  assert.equal(requests[0].amountXlm, intent.amountXlm);
  assert.equal(requests[0].riskDecision, "approved");
});
