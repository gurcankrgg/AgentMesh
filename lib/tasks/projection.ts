import { receiptFromEvent } from "@/lib/execution-receipt";
/**
 * The one place that turns coordination events into task state. The backend,
 * the file store and the detail page all use it, so a refresh shows the same
 * task as the live stream.
 *
 * State comes from each event's `type` and `data`. `payloadPreview` is display
 * text and is never read here.
 */
import type { CoordinationEvent, ExecutionResult, Task } from "@/lib/types";
import {
  readOutcome,
  readStages,
  readUsageSummary,
  taskStatusForOutcome,
} from "@/lib/tasks/lifecycle";


export type TaskSnapshot = {
  task: Task;
  events: CoordinationEvent[];
  execution: ExecutionResult | null;
};

const TERMINAL: ReadonlySet<Task["status"]> = new Set<Task["status"]>(["execution-complete", "failed", "cancelled"]);

export function isTerminal(status: Task["status"]): boolean {
  return TERMINAL.has(status);
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const num = (value: unknown) => (typeof value === "number" ? value : undefined);

const isResolved = (execution: ExecutionResult | null) =>
  execution?.status === "succeeded" || execution?.status === "failed";

/** The receipt fields an event carries, keeping the start time and artifact already known. */
function readReceipt(event: CoordinationEvent, previous: ExecutionResult | null): ExecutionResult {
  const data: Record<string, unknown> = event.data ?? {};
  const known = previous?.txHash === text(data.txHash) ? previous : null;
  return {
    ...(known?.auditArtifact ? { auditArtifact: known.auditArtifact } : {}),
    ...receiptFromEvent(event),
    operationId: text(data.operationId) ?? "stellar-payment",
    txHash: text(data.txHash),
    ledger: num(data.ledger),
    feeCharged: text(data.feeCharged),
    auditKey: text(data.auditKey),
    sourceAccount: text(data.sourceAccount),
    destinationAccount: text(data.destinationAccount),
    amountXlm: text(data.amountXlm),
    participants: Array.isArray(data.participants) ? data.participants.map(String) : undefined,
    logs: Array.isArray(data.logs) ? data.logs.map(String) : [],
    startedAt: known?.startedAt ?? event.timestamp,
  };
}

/** Returns a new snapshot. A repeated event id, or another task's event, changes nothing. */
export function applyEvent(snapshot: TaskSnapshot, event: CoordinationEvent): TaskSnapshot {
  if (event.taskId !== snapshot.task.id || snapshot.events.some((seen) => seen.id === event.id)) {
    return snapshot;
  }

  const task: Task = { ...snapshot.task, updatedAt: event.timestamp };
  if (task.revision !== undefined) task.revision += 1;
  let execution = snapshot.execution;
  const data: Record<string, unknown> = event.data ?? {};
  // Once a task has ended, late progress no longer changes it. Receipts still do.
  const ended = isTerminal(task.status);

  switch (event.type) {
    case "discovery.completed":
      if (task.status === "submitted") task.status = "discovering";
      break;
    case "skill.invoked":
      if (task.status === "submitted" || task.status === "discovering") task.status = "coordinating";
      break;
    case "skill.responded":
      if (!ended && event.skill === "score_risk") {
        if (num(data.risk_score) !== undefined) task.riskScore = num(data.risk_score);
        if (data.decision === "approved" || data.decision === "rejected") task.riskDecision = data.decision;
        if (text(data.rationale)) task.finalSummary = text(data.rationale);
      }
      break;
    case "execution.requested":
      if (!ended) task.status = "execution-pending";
      break;
    case "execution.signed":
    case "execution.unresolved": {
      const txHash = text(data.txHash);
      // A settled receipt is final, and the first signed hash identifies the payment.
      if (!txHash || isResolved(execution) || (execution?.txHash && execution.txHash !== txHash)) break;
      const pending = event.type === "execution.unresolved";
      if (pending && !ended) task.status = "confirmation-pending";
      task.executionTxHash = txHash;
      execution = {
        ...readReceipt(event, execution),
        status: pending ? "confirmation-pending" : "running",
      };
      delete execution.completedAt;
      break;
    }
    case "execution.confirmed": {
      const txHash = text(data.txHash);
      // A transaction hash is proof of settlement, so it also outranks an earlier
      // failure, for example a timeout while waiting for the executor.
      if (txHash || !ended) {
        task.status = "execution-complete";
        delete task.failureReason;
      }
      if (txHash) {
        task.executionTxHash = txHash;
        task.executionLedger = num(data.ledger);
        execution = readReceipt(event, execution);
      }
      break;
    }
    case "execution.failed": {
      const txHash = text(data.txHash);
      const provesRejection = Boolean(txHash) && execution?.txHash === txHash;
      if (execution && provesRejection && !isResolved(execution)) {
        execution = {
          ...execution,
          status: "failed",
          completedAt: event.timestamp,
          errorMessage: text(data.reason),
        };
      }
      // Without the hash, a failure says nothing about a payment awaiting confirmation.
      if (!ended && (task.status !== "confirmation-pending" || provesRejection)) {
        task.status = "failed";
        if (text(data.reason)) task.failureReason = text(data.reason);
      }
      break;
    }
    case "task.cancelled":
      if (!ended) task.status = "cancelled";
      break;
    case "audit.recorded":
      if (text(data.auditKey)) task.auditKey = text(data.auditKey);
      break;
    case "policy.applied": {
      const stages = readStages(data.stages);
      if (stages) task.stages = stages;
      break;
    }
    case "usage.recorded":
    case "usage.exhausted": {
      const usage = readUsageSummary(data);
      if (usage) task.usage = usage;
      break;
    }
    case "task.completed": {
      const outcome = readOutcome(data.outcome);
      if (outcome) {
        task.outcome = outcome;
        task.status = taskStatusForOutcome(outcome);
      } else if (!ended) {
        task.status = "execution-complete";
      }
      if (text(data.summary)) task.finalSummary = text(data.summary);
      if (text(data.auditKey)) task.auditKey = text(data.auditKey);
      if (text(data.txHash)) task.executionTxHash = text(data.txHash);
      if (num(data.ledger) !== undefined) task.executionLedger = num(data.ledger);
      break;
    }
  }

  if (event.fromAgent && !task.participants.includes(event.fromAgent)) {
    task.participants = [...task.participants, event.fromAgent];
  }

  return { task, events: [...snapshot.events, event], execution };
}

export function projectTask(snapshot: TaskSnapshot, events: readonly CoordinationEvent[]): TaskSnapshot {
  return events.reduce(applyEvent, snapshot);
}
