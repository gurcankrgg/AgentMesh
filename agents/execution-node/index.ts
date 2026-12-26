#!/usr/bin/env tsx
import { exitOnBadConfig } from "@/lib/config/load-env";
import { AgentRunner } from "@/agents/shared/runner";
import { isAuthorizedEvaluator } from "@/agents/shared/auth-stellar";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { settleWithEvents } from "@/lib/stellar/settlement";
import { env } from "@/agents/shared/env";
import { executionConfig } from "@/lib/config/runtime";
import { meetsRiskThreshold } from "@/lib/risk/policy";
import { allowsSettlement, planTaskStages } from "@/lib/policy/categories";

const AGENT_NAME = "execution-node";
const AXL_PORT = 9005;
const A2A_PORT = 8005;

exitOnBadConfig(AGENT_NAME, ["discovery", "execution", "endpoints"]);
const runner = new AgentRunner(AGENT_NAME, AXL_PORT, A2A_PORT, "executor");

runner.skill("execute_intent", async (params, fromPeerId) => {
  const taskId = String(params.task_id ?? "unknown");
  const category = typeof params.category === "string" ? params.category : undefined;
  const decision = params.approved === true ? "approved" : "rejected";
  const authPeer = String(params.requesting_peer ?? fromPeerId ?? "");

  /* Only an approved execution request may reach settlement. */
  if (!allowsSettlement(category, decision)) {
    const plan = planTaskStages(
      category,
      decision === "approved" ? "approved" : "rejected"
    );
    await runner["emit"]({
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
    return { status: "skipped", reason: "category policy forbids settlement" };
  }

  if (authPeer && !(await isAuthorizedEvaluator(authPeer))) {
    await runner["emit"]({
      taskId,
      type: "stellar.authorized",
      fromAgent: AGENT_NAME,
      layer: "stellar",
      payloadPreview: `Stellar role check FAILED for peer ${authPeer.slice(0, 12)}…`,
    });
    throw new Error("Unauthorized: calling peer is not a Stellar-registered evaluator");
  }

  await runner["emit"]({
    taskId,
    type: "stellar.authorized",
    fromAgent: AGENT_NAME,
    layer: "stellar",
    payloadPreview: "Stellar registry role check PASSED: evaluator",
  });

  if (params.approved !== true || !meetsRiskThreshold(params.risk_score)) {
    await runner["emit"]({
      taskId,
      type: "execution.failed",
      fromAgent: AGENT_NAME,
      layer: "stellar",
      payloadPreview: "Settlement refused: no approved risk evaluation",
    });
    return { status: "skipped", reason: "risk rejected" };
  }

  runSettlement(taskId, params).catch((error) => {
    console.error("[execution-node] Stellar background execution failed:", error);
  });
  return { status: "accepted", taskId, network: "stellar-testnet" };
});

async function runSettlement(taskId: string, params: Record<string, unknown>) {
  const settings = executionConfig(process.env);
  const client = new StellarTestnetClient(
    settings.secret,
    settings.horizonUrl
  );

  await runner["emit"]({
    taskId,
    type: "execution.requested",
    fromAgent: AGENT_NAME,
    layer: "stellar",
    payloadPreview: "Submitting XLM payment and audit digest to Stellar Testnet",
  });

  await settleWithEvents(
    client,
    {
      taskId,
      destination: settings.destination,
      amountXlm: settings.amountXlm,
      participants: ["research-alpha", "risk-sentinel", AGENT_NAME],
      riskScore: params.risk_score as number | undefined,
      riskDecision: "approved",
      outcome: "Agent risk policy approved Stellar Testnet settlement",
    },
    AGENT_NAME,
    (event) => runner["emit"](event)
  );
      outcome: "Approved execution request settled on Stellar Testnet",
    });

    await runner["emit"]({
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
        auditArtifact: result.auditArtifact,
        auditKey: result.auditKey,
        sourceAccount: result.sourceAccount,
        destinationAccount: result.destinationAccount,
        amountXlm: result.amountXlm,
        participants: ["research-alpha", "risk-sentinel", AGENT_NAME],
        status: "succeeded",
        logs: [
          `payment ${result.amountXlm} XLM`,
          `audit key ${result.auditKey}`,
          `ledger ${result.ledger}`,
        ],
      },
    });

    await runner["emit"]({
      taskId,
      type: "audit.recorded",
      fromAgent: AGENT_NAME,
      layer: "stellar",
      payloadPreview: `${result.auditKey} recorded with SHA-256 digest`,
      data: { auditKey: result.auditKey, txHash: result.txHash },
    });

    await runner["emit"]({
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
  } catch (error) {
    await runner["emit"]({
      taskId,
      type: "execution.failed",
      fromAgent: AGENT_NAME,
      layer: "stellar",
      payloadPreview: error instanceof Error ? error.message : "Stellar execution failed",
    });
  }
}

runner.start();
console.log(`[execution-node] Stellar Testnet executor running — AXL :${AXL_PORT}`);
