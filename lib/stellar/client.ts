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
} from "@stellar/stellar-sdk";
import { STELLAR_TESTNET } from "./config";
import { withAccountLock, withDeadline } from "./account-lock";

export type SettlementRequest = {
  taskId: string;
  destination: string;
  amountXlm: string;
  participants: string[];
  riskScore?: number;
  riskDecision: "approved" | "rejected";
  outcome: string;
  shouldSubmit?: () => boolean;
  onSubmissionStarted?: (txHash: string) => void;
};

export type SettlementResult = {
  operationId: string;
  txHash: string;
  ledger: number;
  feeCharged: string;
  auditKey: string;
  sourceAccount: string;
  destinationAccount: string;
  amountXlm: string;
};

/** The Horizon calls a settlement makes. */
export type SettlementServer = Pick<Horizon.Server, "loadAccount" | "fetchBaseFee" | "submitTransaction">;

/** A transaction is invalid after this long, so an unanswered one can no longer apply. */
const TRANSACTION_TIMEOUT_SECONDS = 60;
/** Longest one Horizon call may hold the account queue. */
export const HORIZON_DEADLINE_MS = 90_000;

export class StellarTestnetClient {
  private readonly server: SettlementServer;
  private readonly deadlineMs: number;
  private readonly signer: Keypair;

  constructor(
    secret: string,
    horizonUrl = STELLAR_TESTNET.horizonUrl,
    { server, deadlineMs = HORIZON_DEADLINE_MS }: { server?: SettlementServer; deadlineMs?: number } = {}
  ) {
    if (!secret) {
      throw new Error("STELLAR_EXECUTOR_SECRET is required for testnet execution");
    }
    this.signer = Keypair.fromSecret(secret);
    this.server = server ?? new Horizon.Server(horizonUrl);
    this.deadlineMs = deadlineMs;
  }

  get publicKey(): string {
    return this.signer.publicKey();
  }

  async settleAndRecordAudit(request: SettlementRequest): Promise<SettlementResult> {
    if (!StrKey.isValidEd25519PublicKey(request.destination)) {
      throw new Error("STELLAR_EXECUTION_DESTINATION must be a valid G... account");
    }

    // Held from reading the sequence until Horizon answers, so two tasks never
    // build on the same sequence number. Other source accounts do not wait.
    return withAccountLock(this.publicKey, () => this.submitSettlement(request));
  }

  private async submitSettlement(request: SettlementRequest): Promise<SettlementResult> {
    // Read on every call: a failed attempt leaves nothing cached behind.
    const source = await withDeadline(this.server.loadAccount(this.publicKey), this.deadlineMs, "loading the account");
    const baseFee = await withDeadline(this.server.fetchBaseFee(), this.deadlineMs, "reading the base fee");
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
      .setTimeout(TRANSACTION_TIMEOUT_SECONDS)
      .build();

    transaction.sign(this.signer);
    if (request.shouldSubmit && !request.shouldSubmit()) {
      throw new Error("Stellar submission cancelled before submission");
    }
    const txHash = Buffer.from(transaction.hash()).toString("hex");
    request.onSubmissionStarted?.(txHash);
    // Submitted once. If the answer is lost the outcome is unknown, so it is
    // reported with its hash and never sent again from here.
    const result = await withDeadline(
      this.server.submitTransaction(transaction),
      this.deadlineMs,
      `submitting transaction ${Buffer.from(transaction.hash()).toString("hex")}; check it before retrying`
    );
    if (!result.successful) {
      throw new Error(`Stellar transaction ${result.hash} was not successful`);
    }

    return {
      operationId: auditKey,
      txHash: result.hash,
      ledger: result.ledger,
      feeCharged: transaction.fee,
      auditKey,
      sourceAccount: this.publicKey,
      destinationAccount: request.destination,
      amountXlm: request.amountXlm,
    };
  }
}

export function sanitizeTaskId(taskId: string): string {
  return taskId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "task";
}
