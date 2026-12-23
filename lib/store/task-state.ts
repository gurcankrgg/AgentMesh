import type {
  CoordinationEvent,
  ExecutionResult,
  Task,
  TaskRecord,
  TaskStatus,
} from "@/lib/types";

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "execution-complete",
  "failed",
  "interrupted",
]);

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

function optionalString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry));
}

function buildFailedExecution(
  record: TaskRecord,
  event: CoordinationEvent,
  errorMessage: string,
  operationId = "failed"
): ExecutionResult {
  const existing = record.execution;
  const data = (event.data ?? {}) as Record<string, unknown>;
  return {
    taskId: record.task.id,
    operationId: existing?.operationId ?? operationId,
    status: "failed",
    txHash: existing?.txHash ?? optionalString(data.txHash),
    ledger: existing?.ledger ?? (typeof data.ledger === "number" ? data.ledger : undefined),
    feeSubmitted: existing?.feeSubmitted ?? optionalString(data.feeSubmitted),
    feeCharged: existing?.feeCharged ?? optionalString(data.feeCharged),
    feeChargedUnavailable:
      existing?.feeChargedUnavailable ?? optionalBoolean(data.feeChargedUnavailable),
    feeLookupError: existing?.feeLookupError ?? optionalString(data.feeLookupError),
    chain: "stellar-testnet",
    startedAt: existing?.startedAt ?? event.timestamp,
    completedAt: event.timestamp,
    logs: existing?.logs ?? stringArray(data.logs),
    errorMessage,
  };
}

export function applyEventToRecord(
  record: TaskRecord,
  event: CoordinationEvent
): void {
  if (!record.events.some((entry) => entry.id === event.id)) {
    record.events.push(event);
  }
  const task = record.task;
  task.updatedAt = event.timestamp;

  switch (event.type) {
    case "task.submitted":
      task.status = "submitted";
      break;
    case "discovery.completed":
      if (task.status === "submitted") task.status = "discovering";
      break;
    case "skill.invoked":
      if (task.status === "submitted" || task.status === "discovering") {
        task.status = "coordinating";
      }
      break;
    case "skill.responded":
      if (event.skill === "score_risk" && event.data) {
        const data = event.data as Record<string, unknown>;
        if (typeof data.risk_score === "number") {
          task.riskScore = data.risk_score;
        }
        task.riskDecision =
          data.decision === "approved" || data.decision === "rejected"
            ? data.decision
            : undefined;
        if (data.rationale) task.finalSummary = String(data.rationale);
      }
      break;
    case "stellar.authorized":
      break;
    case "execution.requested":
      if (task.status !== "interrupted") task.status = "execution-pending";
      break;
    case "execution.confirmed": {
      if (task.status === "interrupted") break;
      task.status = "execution-complete";
      const data = (event.data ?? {}) as Record<string, unknown>;
      task.executionTxHash = optionalString(data.txHash);
      task.executionLedger =
        typeof data.ledger === "number" ? data.ledger : undefined;
      record.execution = {
        taskId: event.taskId,
        operationId: optionalString(data.operationId) ?? "",
        status: data.status === "failed" ? "failed" : "succeeded",
        txHash: optionalString(data.txHash),
        ledger: typeof data.ledger === "number" ? data.ledger : undefined,
        feeSubmitted: optionalString(data.feeSubmitted),
        feeCharged: optionalString(data.feeCharged),
        feeChargedUnavailable: optionalBoolean(data.feeChargedUnavailable),
        feeLookupError: optionalString(data.feeLookupError),
        chain: "stellar-testnet",
        startedAt: event.timestamp,
        completedAt: event.timestamp,
        logs: stringArray(data.logs),
      };
      break;
    }
    case "execution.failed":
      if (task.status !== "interrupted") task.status = "failed";
      record.execution = buildFailedExecution(
        record,
        event,
        event.payloadPreview ?? "Stellar execution failed"
      );
      break;
    case "audit.recorded":
      task.auditKey =
        optionalString((event.data as Record<string, unknown> | undefined)?.auditKey) ??
        event.payloadPreview?.split(" ")[0];
      break;
    case "task.completed": {
      if (task.status === "interrupted") break;
      task.status = "execution-complete";
      const data = (event.data ?? {}) as Record<string, unknown>;
      if (data.auditKey) task.auditKey = String(data.auditKey);
      if (typeof data.ledger === "number") task.executionLedger = data.ledger;
      if (data.txHash) task.executionTxHash = String(data.txHash);
      break;
    }
    case "task.interrupted": {
      task.status = "interrupted";
      task.interruptedAt = event.timestamp;
      const data = (event.data ?? {}) as Record<string, unknown>;
      const previousStatus = optionalString(data.previousStatus) ?? "";
      const hasActiveExecution =
        record.execution?.status === "queued" ||
        record.execution?.status === "running";
      if (hasActiveExecution) {
        record.execution = buildFailedExecution(
          record,
          event,
          "Execution interrupted by backend restart; payment was not replayed automatically.",
          "interrupted"
        );
      } else if (!record.execution && previousStatus === "execution-pending") {
        record.execution = {
          taskId: event.taskId,
          operationId: "interrupted",
          status: "failed",
          chain: "stellar-testnet",
          startedAt: event.timestamp,
          completedAt: event.timestamp,
          logs: [],
          errorMessage:
            "Execution interrupted by backend restart; no payment was replayed automatically. Check the Stellar ledger before retrying.",
        };
      }
      break;
    }
  }

  if (event.fromAgent && !task.participants.includes(event.fromAgent)) {
    task.participants.push(event.fromAgent);
  }
}

export function updateTaskStatusFromEvent(task: Task, event: CoordinationEvent): void {
  const record: TaskRecord = { task, events: [], execution: null };
  applyEventToRecord(record, event);
}
