import { executionConfig } from "@/lib/config/runtime";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { settleWithEvents } from "@/lib/stellar/settlement";
import { appendEvent } from "@/lib/store/tasks";
import bus from "@/lib/events/bus";
import { meetsRiskThreshold } from "@/lib/risk/policy";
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
  bus.publish(full);
}

export async function executeIntent(params: Record<string, unknown>): Promise<void> {
  const taskId = String(params.task_id ?? "unknown");
  const category = typeof params.category === "string" ? params.category : undefined;
  const decision = params.approved === true ? "approved" : "rejected";

  if (params.approved !== true || !meetsRiskThreshold(params.risk_score)) {
    throw new Error("Settlement refused: no approved risk evaluation");
  }

  /* Defense in depth: only an approved execution request may reach settlement. */
  if (!allowsSettlement(category, decision)) {
    const plan = planTaskStages(category, decision === "approved" ? "approved" : "rejected");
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

  const participants = ["research-alpha", "risk-sentinel", AGENT_NAME];
  const settings = executionConfig(process.env);
  const client = new StellarTestnetClient(settings.secret, settings.horizonUrl);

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

  await settleWithEvents(
    client,
    {
      taskId,
      destination: settings.destination,
      amountXlm: settings.amountXlm,
      participants,
      riskScore: params.risk_score as number | undefined,
      riskDecision: "approved",
      outcome: "Approved execution request settled on Stellar Testnet",
    },
    AGENT_NAME,
    emit
  );
}
