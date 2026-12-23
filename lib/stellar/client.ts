import { createHash } from "node:crypto";
import {
  Asset,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
  type TransactionSource,
} from "@stellar/stellar-sdk";
import { STELLAR_TESTNET } from "./config";

export type SettlementRequest = {
  taskId: string;
  destination: string;
  amountXlm: string;
  participants: string[];
  riskScore?: number;
  riskDecision: "approved" | "rejected";
  outcome: string;
};

export type SettlementResult = {
  operationId: string;
  txHash: string;
  ledger: number;
  feeSubmitted: string;
  feeCharged?: string;
  feeChargedUnavailable: boolean;
  feeLookupError?: string;
  auditKey: string;
  sourceAccount: string;
  destinationAccount: string;
  amountXlm: string;
};

export type StellarSubmitResponse = {
  hash: string;
  ledger: number;
  successful: boolean;
  fee_charged?: string | number;
  max_fee?: string | number;
};

export type StellarConfirmedTransaction = {
  hash?: string;
  ledger?: number;
  successful?: boolean;
  fee_charged?: string | number;
  max_fee?: string | number;
};

export type StellarHorizonAdapter = {
  loadAccount(accountId: string): Promise<TransactionSource>;
  fetchBaseFee(): Promise<number>;
  submitTransaction(transaction: Transaction): Promise<StellarSubmitResponse>;
  fetchTransaction(hash: string): Promise<StellarConfirmedTransaction>;
};

export type StellarTestnetClientOptions = {
  horizon?: StellarHorizonAdapter;
  feeLookupTimeoutMs?: number;
};

class SdkHorizonAdapter implements StellarHorizonAdapter {
  private readonly server: Horizon.Server;

  constructor(horizonUrl: string) {
    this.server = new Horizon.Server(horizonUrl);
  }

  loadAccount(accountId: string): Promise<TransactionSource> {
    return this.server.loadAccount(accountId);
  }

  fetchBaseFee(): Promise<number> {
    return this.server.fetchBaseFee();
  }

  submitTransaction(transaction: Transaction): Promise<StellarSubmitResponse> {
    return this.server.submitTransaction(transaction) as Promise<StellarSubmitResponse>;
  }

  async fetchTransaction(hash: string): Promise<StellarConfirmedTransaction> {
    const record = await this.server
      .transactions()
      .transaction(hash)
      .call();
    return record as unknown as StellarConfirmedTransaction;
  }
}

export class StellarTestnetClient {
  private readonly horizon: StellarHorizonAdapter;
  private readonly signer: Keypair;
  private readonly feeLookupTimeoutMs: number;

  constructor(
    secret: string,
    horizonUrl = STELLAR_TESTNET.horizonUrl,
    options: StellarTestnetClientOptions = {}
  ) {
    if (!secret) {
      throw new Error("STELLAR_EXECUTOR_SECRET is required for testnet execution");
    }
    this.signer = Keypair.fromSecret(secret);
    this.horizon =
      options.horizon ?? new SdkHorizonAdapter(horizonUrl);
    this.feeLookupTimeoutMs = Math.max(0, options.feeLookupTimeoutMs ?? 10_000);
  }

  get publicKey(): string {
    return this.signer.publicKey();
  }

  async settleAndRecordAudit(request: SettlementRequest): Promise<SettlementResult> {
    if (!StrKey.isValidEd25519PublicKey(request.destination)) {
      throw new Error("STELLAR_EXECUTION_DESTINATION must be a valid G... account");
    }

    const source = await this.horizon.loadAccount(this.publicKey);
    const baseFee = await this.horizon.fetchBaseFee();
    const auditKey = `audit.${sanitizeTaskId(request.taskId)}`;
    const auditPayload = JSON.stringify({
      taskId: request.taskId,
      participants: request.participants,
      riskScore: request.riskScore,
      riskDecision: request.riskDecision,
      outcome: request.outcome,
      completedAt: new Date().toISOString(),
    });
    const auditDigest = createHash("sha256").update(auditPayload).digest();
    const participantDigest = createHash("sha256")
      .update(request.participants.join(","))
      .digest("hex");

    const transaction = new TransactionBuilder(source, {
      fee: String(baseFee),
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: request.destination,
          asset: Asset.native(),
          amount: request.amountXlm,
        })
      )
      .addOperation(Operation.manageData({ name: `${auditKey}.sha256`, value: auditDigest }))
      .addOperation(
        Operation.manageData({
          name: `${auditKey}.risk`,
          value: `${request.riskDecision}:${request.riskScore ?? "n/a"}`,
        })
      )
      .addOperation(
        Operation.manageData({
          name: `${auditKey}.agents`,
          value: participantDigest,
        })
      )
      .addMemo(Memo.text(`agentmesh:${sanitizeTaskId(request.taskId)}`.slice(0, 28)))
      .setTimeout(60)
      .build();

    transaction.sign(this.signer);
    const feeSubmitted = String(transaction.fee);
    const result = await this.horizon.submitTransaction(transaction);
    if (!result.successful) {
      throw new Error(`Stellar transaction ${result.hash} was not successful`);
    }

    const fee = await this.lookupConfirmedFee(result.hash);

    return {
      operationId: auditKey,
      txHash: result.hash,
      ledger: result.ledger,
      feeSubmitted,
      feeCharged: fee.feeCharged,
      feeChargedUnavailable: fee.feeCharged === undefined,
      feeLookupError: fee.error,
      auditKey,
      sourceAccount: this.publicKey,
      destinationAccount: request.destination,
      amountXlm: request.amountXlm,
    };
  }

  private async lookupConfirmedFee(txHash: string): Promise<{
    feeCharged?: string;
    error?: string;
  }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const lookup = this.horizon.fetchTransaction(txHash).then((record) => {
        if (record.hash && record.hash !== txHash) {
          throw new Error(
            `Confirmed transaction hash mismatch: expected ${txHash}, received ${record.hash}`
          );
        }
        return record;
      });
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Timed out after ${this.feeLookupTimeoutMs}ms waiting for confirmed transaction fee`
              )
            ),
          this.feeLookupTimeoutMs
        );
      });
      const confirmed = await Promise.race([lookup, timeout]);
      const feeCharged = normalizeStroops(confirmed.fee_charged);
      if (feeCharged === undefined) {
        return {
          error: "Confirmed transaction did not include fee_charged",
        };
      }
      return { feeCharged };
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : "Fee lookup failed",
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

function normalizeStroops(value: string | number | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

export function sanitizeTaskId(taskId: string): string {
  return taskId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "task";
}
