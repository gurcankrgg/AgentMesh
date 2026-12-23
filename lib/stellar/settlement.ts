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

type Receipt = { operationId: string; txHash: string; logs: string[] };

/**
 * Settles once and reports the result as events. The hash is published before
 * submission, so it survives whatever happens to the response.
 */
export async function settleWithEvents(
  client: Pick<StellarTestnetClient, "settleAndRecordAudit">,
  request: SettlementRequest,
  fromAgent: string,
  emit: EmitEvent
): Promise<void> {
  const { taskId } = request;
  let receipt: Receipt | undefined;
  let result: SettlementResult;
  try {
    result = await client.settleAndRecordAudit(request, async (signed) => {
      receipt = toReceipt(signed);
      await emit({
        taskId,
        type: "execution.signed",
        fromAgent,
        layer: "stellar",
        payloadPreview: `tx ${signed.txHash.slice(0, 14)}… signed; submitting once`,
        data: receipt,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Stellar execution failed";
    await emitFailed(taskId, receipt, message, fromAgent, emit);
    return;
  }

  // Outside the try block: an error while publishing is not a payment failure.
  if (result.status === "confirmed") {
    await emitConfirmed(taskId, toReceipt(result), result, fromAgent, emit);
    return;
  }
  await emit({
    taskId,
    type: "execution.unresolved",
    fromAgent,
    layer: "stellar",
    payloadPreview: `tx ${result.txHash.slice(0, 14)}… is awaiting confirmation: ${result.reason}`,
    data: toReceipt(result),
  });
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
  budget: LookupBudget = REFRESH_LOOKUP_BUDGET
): Promise<LookupOutcome | null> {
  if (execution.status !== "confirmation-pending" || !execution.txHash) return null;

  const { taskId, operationId, txHash, logs } = execution;
  const receipt = { operationId, txHash, logs };
  const outcome = await lookupTransaction(server, txHash, budget);
  if (outcome.status === "confirmed") {
    await emitConfirmed(taskId, receipt, outcome, fromAgent, emit);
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

function toReceipt(signed: SignedSettlement): Receipt {
  return {
    operationId: signed.operationId,
    txHash: signed.txHash,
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
  emit: EmitEvent
): Promise<void> {
  const { operationId, txHash } = receipt;
  await emit({
    taskId,
    type: "execution.confirmed",
    fromAgent,
    layer: "stellar",
    payloadPreview: `tx ${txHash.slice(0, 14)}… confirmed in ledger ${ledger}`,
    data: {
      operationId,
      txHash,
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
    payloadPreview: `${operationId} recorded with SHA-256 digest`,
    data: { auditKey: operationId, txHash },
  });
  await emit({
    taskId,
    type: "task.completed",
    layer: "system",
    payloadPreview: "Stellar Testnet execution pipeline complete",
    data: { auditKey: operationId, operationId, txHash, ledger },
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
    data: receipt,
  });
}
