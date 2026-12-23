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
import {
  DEFAULT_LOOKUP_BUDGET,
  definitiveRejection,
  lookupTransaction,
  SettlementRejectedError,
  type LookupBudget,
} from "./reconcile";

export type SettlementRequest = {
  taskId: string;
  destination: string;
  amountXlm: string;
  participants: string[];
  riskScore?: number;
  riskDecision: "approved" | "rejected";
  outcome: string;
};

/** Known as soon as the transaction is signed, before it is submitted. */
export type SignedSettlement = {
  operationId: string;
  txHash: string;
  auditKey: string;
  sourceAccount: string;
  destinationAccount: string;
  amountXlm: string;
};

export type SettlementResult = SignedSettlement &
  (
    | { status: "confirmed"; ledger: number; feeCharged: string }
    | { status: "unresolved"; reason: string }
  );

export class StellarTestnetClient {
  private readonly server: Horizon.Server;
  private readonly signer: Keypair;

  constructor(
    secret: string,
    horizonUrl = STELLAR_TESTNET.horizonUrl,
    private readonly lookupBudget: LookupBudget = DEFAULT_LOOKUP_BUDGET,
    server?: Horizon.Server
  ) {
    if (!secret) {
      throw new Error("STELLAR_EXECUTOR_SECRET is required for testnet execution");
    }
    this.signer = Keypair.fromSecret(secret);
    this.server = server ?? new Horizon.Server(horizonUrl);
  }

  get publicKey(): string {
    return this.signer.publicKey();
  }

  /**
   * Signs and submits exactly one transaction. `onSigned` runs before submission
   * so the caller can retain the hash. An ambiguous response is followed only by
   * read-only lookups of that hash. Throws SettlementRejectedError when Horizon
   * proves the transaction failed.
   */
  async settleAndRecordAudit(
    request: SettlementRequest,
    onSigned?: (signed: SignedSettlement) => void | Promise<void>
  ): Promise<SettlementResult> {
    if (!StrKey.isValidEd25519PublicKey(request.destination)) {
      throw new Error("STELLAR_EXECUTION_DESTINATION must be a valid G... account");
    }

    const source = await this.server.loadAccount(this.publicKey);
    const baseFee = await this.server.fetchBaseFee();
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
    const signed: SignedSettlement = {
      operationId: auditKey,
      txHash: Buffer.from(transaction.hash()).toString("hex"),
      auditKey,
      sourceAccount: this.publicKey,
      destinationAccount: request.destination,
      amountXlm: request.amountXlm,
    };
    await onSigned?.(signed);

    try {
      const result = await this.server.submitTransaction(transaction);
      if (result.hash === signed.txHash && result.successful === true) {
        return {
          ...signed,
          status: "confirmed",
          ledger: result.ledger,
          feeCharged: transaction.fee,
        };
      }
      // Anything else is not proof of the outcome; ask the ledger instead.
    } catch (error) {
      const reason = definitiveRejection(error);
      if (reason) throw new SettlementRejectedError(signed.txHash, reason);
    }

    const outcome = await lookupTransaction(
      this.server,
      signed.txHash,
      this.lookupBudget
    );
    if (outcome.status === "rejected") {
      throw new SettlementRejectedError(signed.txHash, outcome.reason);
    }
    return { ...signed, ...outcome };
  }
}

export function sanitizeTaskId(taskId: string): string {
  return taskId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "task";
}
