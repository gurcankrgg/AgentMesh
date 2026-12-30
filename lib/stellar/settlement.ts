import type {
  SettlementRequest,
  SettlementResult,
  SignedSettlement,
  StellarTestnetClient,
} from "./client";
import {
  lookupTransaction,
  REFRESH_LOOKUP_BUDGET,
  type LookupBudget,
  type LookupOutcome,
  type TransactionReader,
} from "./reconcile";
import type { CoordinationEvent, ExecutionResult } from "@/lib/types";

type NewEvent = Omit<CoordinationEvent, "id" | "timestamp">;
export type EmitEvent = (event: NewEvent) => void | Promise<void>;

/** What every execution event carries, so a receipt survives a late confirmation. */
type Receipt = Pick<
  ExecutionResult,
  | "operationId"
  | "auditArtifact"
  | "auditKey"
  | "sourceAccount"
  | "destinationAccount"
  | "amountXlm"
  | "participants"
  | "logs"
> & { txHash: string };

/** Extra `task.completed` data, such as the stages and summary of the task's policy. */
export type CompletionData = Record<string, unknown>;

const DEFAULT_COMPLETION: CompletionData = {
  summary: "Approved execution settled on Stellar Testnet with an atomic audit record.",
};

/**
 * Settles once and reports the result as events. The hash is published before
 * submission, so it survives whatever happens to the response.
 */
export async function settleWithEvents(
  client: Pick<StellarTestnetClient, "settleAndRecordAudit">,
  request: SettlementRequest,
  fromAgent: string,
  emit: EmitEvent,
  completion: CompletionData = DEFAULT_COMPLETION
): Promise<"confirmed" | "unresolved" | "failed"> {
  const { taskId, participants } = request;
  let receipt: Receipt | undefined;
  let result: SettlementResult;
  try {
    result = await client.settleAndRecordAudit({
      ...request,
      onSubmissionStarted: async (signed) => {
        await request.onSubmissionStarted?.(signed);
        receipt = toReceipt(signed, participants);
        await emit({
          taskId,
          type: "execution.signed",
          fromAgent,
          layer: "stellar",
          payloadPreview: `tx ${signed.txHash.slice(0, 14)}… signed; submitting once`,
          data: receipt,
        });
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Stellar execution failed";
    await emitFailed(taskId, receipt, message, fromAgent, emit);
    return "failed";
  }

  // Outside the try block: an error while publishing is not a payment failure.
  receipt = toReceipt(result, participants);
  if (result.status === "confirmed") {
    await emitConfirmed(taskId, receipt, result, fromAgent, emit, completion);
    return "confirmed";
  }
  await emit({
    taskId,
    type: "execution.unresolved",
    fromAgent,
    layer: "stellar",
    payloadPreview: `tx ${result.txHash.slice(0, 14)}… is awaiting confirmation: ${result.reason}`,
    data: receipt,
  });
  return "unresolved";
}

/**
 * Manual status refresh. It needs no signer and can only read the original
 * hash, so it cannot rebuild or resubmit the payment.
 */
export async function refreshExecution(
  server: TransactionReader,
  execution: ExecutionResult,
  fromAgent: string,
  emit: EmitEvent,
  {
    budget = REFRESH_LOOKUP_BUDGET,
    completion = DEFAULT_COMPLETION,
  }: { budget?: LookupBudget; completion?: CompletionData } = {}
): Promise<LookupOutcome | null> {
  const { taskId, txHash } = execution;
  if (execution.status !== "confirmation-pending" || !txHash) return null;

  const receipt: Receipt = {
    operationId: execution.operationId,
    txHash,
    auditArtifact: execution.auditArtifact,
    auditKey: execution.auditKey,
    sourceAccount: execution.sourceAccount,
    destinationAccount: execution.destinationAccount,
    amountXlm: execution.amountXlm,
    participants: execution.participants,
    logs: execution.logs,
  };
  const outcome = await lookupTransaction(server, txHash, budget);
  if (outcome.status === "confirmed") {
    await emitConfirmed(taskId, receipt, outcome, fromAgent, emit, completion);
  } else if (outcome.status === "rejected") {
    await emitFailed(
      taskId,
      receipt,
      `Stellar Testnet rejected transaction ${txHash}: ${outcome.reason}`,
      fromAgent,
      emit
    );
  }
  return outcome;
}

function toReceipt(signed: SignedSettlement, participants: string[]): Receipt {
  return {
    operationId: signed.operationId,
    txHash: signed.txHash,
    auditArtifact: signed.auditArtifact,
    auditKey: signed.auditKey,
    sourceAccount: signed.sourceAccount,
    destinationAccount: signed.destinationAccount,
    amountXlm: signed.amountXlm,
    participants,
    logs: [
      `source ${signed.sourceAccount}`,
      `destination ${signed.destinationAccount}`,
      `payment ${signed.amountXlm} XLM`,
      `audit key ${signed.auditKey}`,
    ],
  };
}

async function emitConfirmed(
  taskId: string,
  receipt: Receipt,
  { ledger, feeCharged }: { ledger: number; feeCharged: string },
  fromAgent: string,
  emit: EmitEvent,
  completion: CompletionData
): Promise<void> {
  const { operationId, txHash } = receipt;
  const auditKey = receipt.auditKey ?? operationId;
  await emit({
    taskId,
    type: "execution.confirmed",
    fromAgent,
    layer: "stellar",
    payloadPreview: `tx ${txHash.slice(0, 14)}… confirmed in ledger ${ledger}`,
    data: {
      ...receipt,
      ledger,
      feeCharged,
      status: "succeeded",
      logs: [...receipt.logs, `ledger ${ledger}`],
    },
  });
  await emit({
    taskId,
    type: "audit.recorded",
    fromAgent,
    layer: "stellar",
    payloadPreview: `${auditKey} recorded with SHA-256 digest`,
    data: { auditKey, txHash },
  });
  await emit({
    taskId,
    type: "task.completed",
    layer: "system",
    payloadPreview: "Stellar Testnet execution pipeline complete",
    data: {
      ...completion,
      outcome: "settled",
      settlement: "submitted",
      auditKey,
      operationId,
      txHash,
      ledger,
    },
  });
}

async function emitFailed(
  taskId: string,
  receipt: Receipt | undefined,
  message: string,
  fromAgent: string,
  emit: EmitEvent
): Promise<void> {
  await emit({
    taskId,
    type: "execution.failed",
    fromAgent,
    layer: "stellar",
    payloadPreview: message,
    data: { ...receipt, reason: message },
  });
}
