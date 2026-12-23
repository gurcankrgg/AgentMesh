import type { CoordinationEvent, ExecutionResult, Task } from "@/lib/types";

/**
 * Receipt and task state derived from `execution.*` events. Shared by the
 * Express store, the file store and the browser stream so that they agree.
 * Keep this module free of SDK imports; it is bundled for the browser.
 */
export function reduceExecution(
  current: ExecutionResult | null,
  event: CoordinationEvent
): ExecutionResult | null {
  const data = event.data ?? {};
  // The first signed hash is the identity of the payment and is never replaced.
  const base: ExecutionResult = {
    taskId: event.taskId,
    operationId: current?.operationId ?? String(data.operationId ?? "stellar-payment"),
    status: "running",
    txHash: current?.txHash ?? (data.txHash as string | undefined),
    chain: "stellar-testnet",
    startedAt: current?.startedAt ?? event.timestamp,
    logs: (data.logs as string[] | undefined) ?? current?.logs ?? [],
  };

  switch (event.type) {
    case "execution.signed":
      return base;
    case "execution.unresolved":
      return { ...base, status: "confirmation-pending" };
    case "execution.confirmed":
      return {
        ...base,
        status: "succeeded",
        ledger: data.ledger as number | undefined,
        feeCharged: data.feeCharged as string | undefined,
        completedAt: event.timestamp,
      };
    case "execution.failed":
      // Failures before signing have no receipt to show.
      if (!base.txHash) return current;
      return {
        ...base,
        status: "failed",
        completedAt: event.timestamp,
        errorMessage: event.payloadPreview,
      };
    default:
      return current;
  }
}

export function executionTaskPatch(task: Task, event: CoordinationEvent): Partial<Task> {
  const executionTxHash =
    task.executionTxHash ?? (event.data?.txHash as string | undefined);
  switch (event.type) {
    case "execution.requested":
      return { status: "execution-pending" };
    case "execution.signed":
      return { status: "execution-pending", executionTxHash };
    case "execution.unresolved":
      return { status: "confirmation-pending", executionTxHash };
    case "execution.confirmed":
      return {
        status: "execution-complete",
        executionTxHash,
        executionLedger: event.data?.ledger as number | undefined,
      };
    case "execution.failed":
      return { status: "failed", executionTxHash };
    default:
      return {};
  }
}
