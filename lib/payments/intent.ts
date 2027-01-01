import { createHash } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { nanoid } from "nanoid";
import type {
  PaymentIntentBinding,
  PaymentIntentPreview,
} from "@/lib/types";

export const PAYMENT_PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_STROOPS = BigInt("9223372036854775807");
const STROOPS_PER_XLM = BigInt(10_000_000);

export type PaymentConfig = {
  network: "stellar-testnet";
  horizonUrl: string;
  sourcePublicKey: string;
  destination: string;
  amountXlm: string;
};

export type PaymentIntentErrorCode =
  | "payment_configuration_invalid"
  | "payment_intent_not_found"
  | "payment_intent_consumed"
  | "payment_intent_expired"
  | "payment_intent_stale"
  | "risk_not_approved";

export class PaymentIntentError extends Error {
  constructor(
    readonly code: PaymentIntentErrorCode,
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "PaymentIntentError";
  }
}

export function readPaymentConfig(
  env: Record<string, string | undefined> = process.env
): PaymentConfig {
  const secret = (env.STELLAR_EXECUTOR_SECRET ?? "").trim();
  if (!secret) {
    throw new PaymentIntentError(
      "payment_configuration_invalid",
      "STELLAR_EXECUTOR_SECRET is required to construct a payment preview.",
      503
    );
  }

  let sourcePublicKey: string;
  try {
    sourcePublicKey = Keypair.fromSecret(secret).publicKey();
  } catch {
    throw new PaymentIntentError(
      "payment_configuration_invalid",
      "STELLAR_EXECUTOR_SECRET is not a valid Stellar secret seed.",
      503
    );
  }

  const destination = (env.STELLAR_EXECUTION_DESTINATION ?? "").trim();
  if (!StrKey.isValidEd25519PublicKey(destination)) {
    throw new PaymentIntentError(
      "payment_configuration_invalid",
      "STELLAR_EXECUTION_DESTINATION must be a valid Stellar public key.",
      503
    );
  }

  const amountXlm = (env.STELLAR_EXECUTION_AMOUNT_XLM ?? "0.0000001").trim();
  if (!isValidStellarAmount(amountXlm)) {
    throw new PaymentIntentError(
      "payment_configuration_invalid",
      "STELLAR_EXECUTION_AMOUNT_XLM must be a positive XLM amount with at most seven decimal places.",
      503
    );
  }

  const horizonUrl = (
    env.STELLAR_HORIZON_URL ?? "https://horizon-testnet.stellar.org"
  ).trim();
  if (!/^https?:\/\//.test(horizonUrl)) {
    throw new PaymentIntentError(
      "payment_configuration_invalid",
      "STELLAR_HORIZON_URL must be an http(s) URL.",
      503
    );
  }

  return {
    network: "stellar-testnet",
    horizonUrl,
    sourcePublicKey,
    destination,
    amountXlm,
  };
}

export function paymentConfigFingerprint(config: PaymentConfig): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        network: config.network,
        horizonUrl: config.horizonUrl,
        sourcePublicKey: config.sourcePublicKey,
        destination: config.destination,
        amountXlm: config.amountXlm,
      })
    )
    .digest("hex");
}

export function assertPaymentConfigMatches(
  intent: Pick<PaymentIntentBinding, "configDigest">,
  currentConfig: PaymentConfig,
  message = "Payment settings changed since this preview was generated. Request a new preview."
): void {
  if (paymentConfigFingerprint(currentConfig) !== intent.configDigest) {
    throw new PaymentIntentError("payment_intent_stale", message, 409);
  }
}

type StoredIntent = {
  preview: PaymentIntentPreview;
  expiresAtMs: number;
  consumed: boolean;
};

export type ConsumePreviewOptions = {
  configDigest?: string;
  currentConfig?: PaymentConfig;
};

/**
 * Process-local preview store. A process restart or a second backend replica
 * invalidates outstanding previews; callers must request a new preview.
 */
export class PaymentIntentStore {
  private readonly intents = new Map<string, StoredIntent>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ttlMs: number = PAYMENT_PREVIEW_TTL_MS,
    private readonly createId: () => string = () => nanoid(16)
  ) {
    if (ttlMs <= 0) {
      throw new Error("Payment preview TTL must be positive");
    }
  }

  createPreview(config: PaymentConfig): PaymentIntentPreview {
    const createdAtMs = this.now();
    this.pruneExpired(createdAtMs);
    const expiresAtMs = createdAtMs + this.ttlMs;
    const preview: PaymentIntentPreview = {
      id: this.createId(),
      network: config.network,
      sourcePublicKey: config.sourcePublicKey,
      destination: config.destination,
      amountXlm: config.amountXlm,
      configDigest: paymentConfigFingerprint(config),
      createdAt: new Date(createdAtMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    this.intents.set(preview.id, {
      preview,
      expiresAtMs,
      consumed: false,
    });
    return preview;
  }

  cancelPreview(id: string): boolean {
    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const record = this.intents.get(id);
    if (!record || record.consumed) return false;
    return this.intents.delete(id);
  }

  consumePreview(
    id: string,
    options: ConsumePreviewOptions = {}
  ): PaymentIntentBinding {
    const nowMs = this.now();
    const record = this.intents.get(id);
    if (!record) {
      this.pruneExpired(nowMs);
      throw new PaymentIntentError(
        "payment_intent_not_found",
        "Payment preview was not found. Request a new preview before confirming.",
        404
      );
    }
    if (record.consumed) {
      throw new PaymentIntentError(
        "payment_intent_consumed",
        "Payment preview was already confirmed. Request a new preview for another execution.",
        409
      );
    }
    if (nowMs >= record.expiresAtMs) {
      this.intents.delete(id);
      this.pruneExpired(nowMs);
      throw new PaymentIntentError(
        "payment_intent_expired",
        "Payment preview expired. Review the current payment settings again.",
        410
      );
    }
    if (
      options.configDigest &&
      options.configDigest !== record.preview.configDigest
    ) {
      throw new PaymentIntentError(
        "payment_intent_stale",
        "The reviewed payment digest does not match the previewed values. Request a new preview.",
        409
      );
    }
    if (options.currentConfig) {
      assertPaymentConfigMatches(record.preview, options.currentConfig);
    }

    this.pruneExpired(nowMs);
    record.consumed = true;
    return {
      id: record.preview.id,
      network: record.preview.network,
      sourcePublicKey: record.preview.sourcePublicKey,
      destination: record.preview.destination,
      amountXlm: record.preview.amountXlm,
      configDigest: record.preview.configDigest,
    };
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, record] of this.intents) {
      if (nowMs >= record.expiresAtMs) {
        this.intents.delete(id);
      }
    }
  }
}

export function isValidStellarAmount(amount: string): boolean {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount);
  if (!match) return false;
  const whole = match[1];
  const fraction = (match[2] ?? "").padEnd(7, "0");
  try {
    const stroops = BigInt(whole) * STROOPS_PER_XLM + BigInt(fraction);
    return stroops > BigInt(0) && stroops <= MAX_STROOPS;
  } catch {
    return false;
  }
}
