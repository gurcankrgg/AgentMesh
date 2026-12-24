/**
 * The backend's task pipeline and its cancellation rule. The steps are passed
 * in so tests can hold any of them open.
 */
import type { SettlementRequest, SettlementResult } from "@/lib/stellar/client";
import type { Agent, CoordinationEvent, Task } from "@/lib/types";
import { isTerminal } from "./projection";

const ORCHESTRATOR = "orchestrator";
const EXECUTOR = "execution-node";

export type Emit = (event: Omit<CoordinationEvent, "id" | "timestamp">) => void;

export type Run = {
  controller: AbortController;
  /** Set before the settlement is signed. From then on the task cannot be cancelled. */
  signing: boolean;
};

export function createRun(): Run {
  return { controller: new AbortController(), signing: false };
}

export type PipelineDeps = {
  discoverAgents: () => Promise<Agent[]>;
  analyzeToken: (params: Record<string, unknown>, signal: AbortSignal) => Promise<object>;
  scoreRisk: (params: Record<string, unknown>, signal: AbortSignal) => Promise<object>;
  settle: (request: Pick<SettlementRequest, "taskId" | "participants" | "riskScore" | "riskDecision" | "outcome">) => Promise<SettlementResult>;
};

export type CancelResult = { ok: true } | { ok: false; error: string };

/** Cancel is allowed until signing starts. Asking again is not an error. */
export function cancelTask(task: Task, run: Run | undefined, emit: Emit): CancelResult {
  if (task.status === "cancelled") return { ok: true };
  if (isTerminal(task.status)) return { ok: false, error: "The task has already ended." };
  if (run?.signing || task.status === "execution-pending") {
    return { ok: false, error: "Settlement has already started. The task will report its outcome." };
  }
  run?.controller.abort();
  emit({
    taskId: task.id,
    type: "task.cancelled",
    fromAgent: ORCHESTRATOR,
    layer: "system",
    payloadPreview: "Task cancelled by the requester. No payment was signed.",
  });
  return { ok: true };
}

export async function runPipeline(task: Task, deps: PipelineDeps, emit: Emit, run: Run): Promise<void> {
  const taskId = task.id;
  const { signal } = run.controller;
  const fail = (reason: string, fromAgent: string, layer: CoordinationEvent["layer"]) =>
    emit({ taskId, type: "execution.failed", fromAgent, layer, payloadPreview: reason, data: { reason } });

  try {
    emit({
      taskId,
      type: "discovery.completed",
      fromAgent: ORCHESTRATOR,
      layer: "stellar",
      payloadPreview: "Reading agent identities from Stellar Testnet account data",
    });

    const agents = await deps.discoverAgents();
    if (signal.aborted) return;
    const researcher = agents.find((agent) => agent.role === "researcher");
    const evaluator = agents.find((agent) => agent.role === "evaluator");
    const executor = agents.find((agent) => agent.role === "executor");
    if (!researcher || !evaluator || !executor) {
      fail("Stellar registry is missing a required agent role", ORCHESTRATOR, "stellar");
      return;
    }

    emit({
      taskId,
      type: "skill.invoked",
      fromAgent: ORCHESTRATOR,
      toAgent: researcher.name,
      skill: "analyze_token",
      layer: "gensyn",
      payloadPreview: `Invoking analyze_token on ${researcher.name}`,
    });
    const research = (await deps.analyzeToken(
      { task_id: taskId, prompt: task.prompt, category: task.category },
      signal
    )) as Record<string, unknown>;
    if (signal.aborted) return;
    emit({
      taskId,
      type: "skill.responded",
      fromAgent: researcher.name,
      skill: "analyze_token",
      layer: "gensyn",
      payloadPreview: `Research complete: sentiment=${research.sentiment ?? "?"}`,
      data: research,
    });

    emit({
      taskId,
      type: "skill.invoked",
      fromAgent: ORCHESTRATOR,
      toAgent: evaluator.name,
      skill: "score_risk",
      layer: "gensyn",
      payloadPreview: "Forwarding findings for risk scoring",
    });
    const risk = (await deps.scoreRisk(
      { task_id: taskId, findings: research, threshold: 6 },
      signal
    )) as Record<string, unknown>;
    if (signal.aborted) return;
    emit({
      taskId,
      type: "skill.responded",
      fromAgent: evaluator.name,
      skill: "score_risk",
      layer: "gensyn",
      payloadPreview: `Risk score ${risk.risk_score ?? "?"}/10 — ${risk.decision ?? "?"}`,
      data: risk,
    });

    if (risk.decision !== "approved") {
      emit({
        taskId,
        type: "task.completed",
        fromAgent: evaluator.name,
        layer: "system",
        payloadPreview: "Task completed without settlement: risk policy rejected it",
      });
      return;
    }

    // No await between the last abort check and this line, so a cancel either
    // happened before it or is refused after it.
    run.signing = true;
    emit({
      taskId,
      type: "stellar.authorized",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: `Stellar registry confirms ${evaluator.name} is an evaluator`,
    });
    emit({
      taskId,
      type: "execution.requested",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: "Signing XLM payment and audit digest for Stellar Testnet",
    });

    let result: SettlementResult;
    try {
      result = await deps.settle({
        taskId,
        participants: [researcher.name, evaluator.name, executor.name],
        riskScore: risk.risk_score as number | undefined,
        riskDecision: "approved",
        outcome: "Agent risk policy approved Stellar Testnet settlement",
      });
    } catch (error) {
      fail(error instanceof Error ? error.message : "Stellar execution failed", EXECUTOR, "stellar");
      return;
    }

    emit({
      taskId,
      type: "execution.confirmed",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: `tx ${result.txHash.slice(0, 14)}… confirmed in ledger ${result.ledger}`,
      data: {
        operationId: result.operationId,
        txHash: result.txHash,
        ledger: result.ledger,
        feeCharged: result.feeCharged,
        logs: [
          `payment ${result.amountXlm} XLM`,
          `audit key ${result.auditKey}`,
          `ledger ${result.ledger}`,
        ],
      },
    });
    emit({
      taskId,
      type: "audit.recorded",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: `${result.auditKey} recorded with SHA-256 digest`,
      data: { auditKey: result.auditKey, txHash: result.txHash },
    });
    emit({
      taskId,
      type: "task.completed",
      layer: "system",
      payloadPreview: "Stellar Testnet execution pipeline complete",
      data: { auditKey: result.auditKey, txHash: result.txHash, ledger: result.ledger },
    });
  } catch (error) {
    // An aborted model call rejects; the cancel event already says what happened.
    if (signal.aborted) return;
    console.error("[pipeline]", error);
    fail("Agent discovery or evaluation failed. Check the backend logs.", ORCHESTRATOR, "system");
  }
}
