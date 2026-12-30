import { assertSettlementAllowed } from "./settlement-pause";
import { createHash } from "node:crypto";
import {
  Asset,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { AuditArtifact } from "@/lib/types";
import { createAuditArtifact, encodeAuditPayload } from "./audit";
import { auditEntryNames, sanitizeTaskId, taskAuditNamespace } from "./audit";
import { STELLAR_TESTNET } from "./config";
import {
  createHorizonServer,
  PreflightError,
  preflightSettlement,
} from "./preflight";
import {
  DEFAULT_LOOKUP_BUDGET,
  definitiveRejection,
  lookupTransaction,
  SettlementRejectedError,
  type LookupBudget,
} from "./reconcile";

export { sanitizeTaskId, taskAuditNamespace };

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
  /** Awaited before the single submission. If it throws, nothing is submitted. */
  onSubmissionStarted?: (signed: SignedSettlement) => void | Promise<void>;
};

/** Known as soon as the transaction is signed, before it is submitted. */
export type SignedSettlement = {
  operationId: string;
  txHash: string;
  auditArtifact: AuditArtifact;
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

/** The Horizon calls a settlement makes. */
export type SettlementServer = Horizon.Server;

/** A transaction is invalid after this long, so an unanswered one can no longer apply. */
const TRANSACTION_TIMEOUT_SECONDS = 60;
/** Longest the submission may hold the account queue before its hash is looked up. */
export const HORIZON_DEADLINE_MS = 90_000;

export class StellarTestnetClient {
  private readonly server: SettlementServer;
  private readonly deadlineMs: number;
  private readonly lookupBudget: LookupBudget;
  private readonly signer: Keypair;

  constructor(
    secret: string,
    horizonUrl: string | Horizon.Server = STELLAR_TESTNET.horizonUrl,
    {
      server,
      deadlineMs = HORIZON_DEADLINE_MS,
      lookupBudget = DEFAULT_LOOKUP_BUDGET,
    }: { server?: SettlementServer; deadlineMs?: number; lookupBudget?: LookupBudget } = {}
  ) {
    if (!secret) {
      throw new Error("STELLAR_EXECUTOR_SECRET is required for testnet execution");
    }
    this.signer = Keypair.fromSecret(secret);
    this.server = server ?? (typeof horizonUrl === "string" ? createHorizonServer(horizonUrl) : horizonUrl);
    this.deadlineMs = deadlineMs;
    this.lookupBudget = lookupBudget;
  }

  get publicKey(): string {
    return this.signer.publicKey();
  }

  /**
   * Signs and submits exactly one transaction. If the answer is lost or unclear,
   * only its original hash is looked up; an outcome that stays unknown is returned
   * as `unresolved`. Throws SettlementRejectedError when Horizon proves failure.
   */
  async settleAndRecordAudit(request: SettlementRequest): Promise<SettlementResult> {
    assertSettlementAllowed();
    // Held from reading the sequence until the outcome is known or the lookup
    // budget is spent, so two tasks never build on the same sequence number. Other source accounts do not wait.
    return withAccountLock(this.publicKey, () => this.submitSettlement(request));
  }

  private async submitSettlement(request: SettlementRequest): Promise<SettlementResult> {
    const { report, sourceAccount } = await preflightSettlement(this.server, {
      source: this.publicKey,
      destination: request.destination,
      amountXlm: request.amountXlm,
      taskId: request.taskId,
    });
    if (!report.ok || !report.estimate || !sourceAccount) {
      throw new PreflightError(report);
    }

    const { auditKey, ...entryNames } = auditEntryNames(request.taskId);
    if (Object.values(entryNames).some((name) => Object.hasOwn(sourceAccount.data_attr, name))) {
      throw new Error("Audit entries already exist for this task. Check the previous transaction before retrying.");
    }
    const auditArtifact = createAuditArtifact(encodeAuditPayload(request, new Date()));
    const auditDigest = Buffer.from(auditArtifact.digest, "hex");
    const participantDigest = createHash("sha256")
      .update(request.participants.join(","))
      .digest("hex");

    const transaction = new TransactionBuilder(sourceAccount, {
      fee: String(report.estimate.baseFee),
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: request.destination,
          asset: Asset.native(),
          amount: request.amountXlm,
        })
      )
      .addOperation(Operation.manageData({ name: entryNames.digest, value: auditDigest }))
      .addOperation(
        Operation.manageData({
          name: entryNames.risk,
          value: `${request.riskDecision}:${request.riskScore ?? "n/a"}`,
        })
      )
      .addOperation(
        Operation.manageData({
          name: entryNames.agents,
          value: participantDigest,
        })
      )
      .addMemo(Memo.text(`agentmesh:${sanitizeTaskId(request.taskId)}`.slice(0, 28)))
      .setTimeout(TRANSACTION_TIMEOUT_SECONDS)
      .build();

    assertSettlementAllowed();
    transaction.sign(this.signer);
    if (request.shouldSubmit && !request.shouldSubmit()) {
      throw new Error("Stellar submission cancelled before submission");
    }
    const signed: SignedSettlement = {
      operationId: auditKey,
      txHash: Buffer.from(transaction.hash()).toString("hex"),
      auditArtifact,
      auditKey,
      sourceAccount: this.publicKey,
      destinationAccount: request.destination,
      amountXlm: request.amountXlm,
    };
    await request.onSubmissionStarted?.(signed);

    // Submitted once and never sent again from here.
    try {
      const result = await withDeadline(
        this.server.submitTransaction(transaction),
        this.deadlineMs,
        `submitting transaction ${signed.txHash}`
      );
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

    const outcome = await lookupTransaction(this.server, signed.txHash, this.lookupBudget);
    if (outcome.status === "rejected") {
      throw new SettlementRejectedError(signed.txHash, outcome.reason);
    }
    return { ...signed, ...outcome };
  }

  /**
   * Looks up audit data for a task from Stellar account data.
   *
   * Checks the v1 namespace first.  If no v1 entry is found, falls back to the
   * legacy sanitized key so that receipts written before the fix remain readable.
   * Unrelated account data entries are left untouched in both cases.
   */
  async lookupAuditReceipt(
    accountId: string,
    taskId: string,
  ): Promise<{ namespace: string; legacy: boolean; data: Record<string, string> } | null> {
    const account = await this.server.loadAccount(accountId);
    const raw = account.data_attr as Record<string, string>;
    const decode = (v: string) => Buffer.from(v, "base64").toString("utf8");

    // Try v1 namespace first.
    const v1Prefix = taskAuditNamespace(taskId);
    const v1Entries = Object.entries(raw).filter(([k]) => k.startsWith(`${v1Prefix}.`));
    if (v1Entries.length > 0) {
      return {
        namespace: v1Prefix,
        legacy: false,
        data: Object.fromEntries(v1Entries.map(([k, v]) => [k, decode(v)])),
      };
    }

    // Fall back to the legacy sanitized namespace.
    const legacyPrefix = `audit.${sanitizeTaskId(taskId)}`;
    const legacyEntries = Object.entries(raw).filter(([k]) => k.startsWith(`${legacyPrefix}.`));
    if (legacyEntries.length > 0) {
      return {
        namespace: legacyPrefix,
        legacy: true,
        data: Object.fromEntries(legacyEntries.map(([k, v]) => [k, decode(v)])),
      };
    }

    return null;
  }
}
