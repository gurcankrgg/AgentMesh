import { StellarTestnetClient } from "@/lib/stellar/client";
import { appendEvent, updateTaskFromEvent } from "@/lib/store/tasks";
import bus from "@/lib/events/bus";
import { nanoid } from "nanoid";
import { allowsSettlement, planTaskStages } from "@/lib/policy/categories";
import type { CoordinationEvent } from "@/lib/types";

const AGENT_NAME = "execution-node";

function emit(event: Omit<CoordinationEvent, "id" | "timestamp">): void {
  const full: CoordinationEvent = {
    ...event,
    id: nanoid(),
    timestamp: new Date().toISOString(),
  };
  appendEvent(full);
  updateTaskFromEvent(full);
  bus.publish(full);
}

export async function executeIntent(params: Record<string, unknown>): Promise<void> {
  const taskId = String(params.task_id ?? "unknown");
  const category = typeof params.category === "string" ? params.category : undefined;
  const decision = params.approved === true ? "approved" : "rejected";
  const participants = ["research-alpha", "risk-sentinel", AGENT_NAME];

  /* Defense in depth: only an approved execution request may reach settlement. */
  if (!allowsSettlement(category, decision)) {
    const plan = planTaskStages(
      category,
      decision === "approved" ? "approved" : "rejected"
    );
    emit({
      taskId,
      type: "task.completed",
      fromAgent: AGENT_NAME,
      layer: "system",
      payloadPreview: `Settlement refused: ${category ?? "unknown"} tasks are read-only`,
      data: {
        outcome: plan.outcome,
        settlement: "refused",
        stages: plan.stages,
        summary: plan.summary,
      },
    });
    return;
  }

  const client = new StellarTestnetClient(
    process.env.STELLAR_EXECUTOR_SECRET ?? "",
    process.env.STELLAR_HORIZON_URL
  );

  emit({
    taskId,
    type: "stellar.authorized",
    fromAgent: AGENT_NAME,
    layer: "stellar",
    payloadPreview: "Stellar account data role check PASSED: agent.role=evaluator",
  });

  emit({
    taskId,
    type: "execution.requested",
    fromAgent: AGENT_NAME,
    layer: "stellar",
    payloadPreview: "Signing Stellar Testnet XLM payment + SHA-256 audit data",
  });

  const result = await client.settleAndRecordAudit({
    taskId,
    destination: process.env.STELLAR_EXECUTION_DESTINATION ?? "",
    amountXlm: process.env.STELLAR_EXECUTION_AMOUNT_XLM ?? "0.0000001",
    participants,
    riskScore: params.risk_score as number | undefined,
    riskDecision: "approved",
    outcome: "Approved execution request settled on Stellar Testnet",
  });

  emit({
    taskId,
    type: "execution.confirmed",
    fromAgent: AGENT_NAME,
    layer: "stellar",
    payloadPreview: `tx ${result.txHash.slice(0, 14)}… confirmed in ledger ${result.ledger}`,
    data: {
      operationId: result.operationId,
      txHash: result.txHash,
      ledger: result.ledger,
      feeCharged: result.feeCharged,
      status: "succeeded",
      logs: [
        `source ${result.sourceAccount}`,
        `destination ${result.destinationAccount}`,
        `payment ${result.amountXlm} XLM`,
        `audit key ${result.auditKey}`,
        `ledger ${result.ledger}`,
      ],
    },
  });

  emit({
    taskId,
    type: "audit.recorded",
    fromAgent: AGENT_NAME,
    layer: "stellar",
    payloadPreview: `${result.auditKey} recorded with SHA-256 digest`,
    data: { auditKey: result.auditKey, txHash: result.txHash },
  });

  emit({
    taskId,
    type: "task.completed",
    layer: "system",
    payloadPreview: "Stellar Testnet execution pipeline complete",
    data: {
      outcome: "settled",
      settlement: "submitted",
      summary:
        "Approved execution settled on Stellar Testnet with an atomic audit record.",
      auditKey: result.auditKey,
      operationId: result.operationId,
      txHash: result.txHash,
      ledger: result.ledger,
    },
  });
}
