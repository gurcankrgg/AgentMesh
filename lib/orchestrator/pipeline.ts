/**
 * Task pipeline FSM.
 *
 * Primary: AXL mesh (real P2P, requires local AXL nodes)
 * Fallback: direct skill invocation (real LLM + Stellar Testnet, no AXL transport)
 *
 * Both transports follow the same category policy: research and evaluation for
 * every task, settlement only for an approved execution request.
 */
import { discoverAgents } from "@/lib/stellar/registry";
import { selectAgentForSkill, type SkillSelectionRejection } from "@/lib/skills/dispatch";
import { AXLClient } from "@/lib/axl/client";
import { appendEvent, getTask } from "@/lib/store/tasks";
import bus from "@/lib/events/bus";
import {
  describeRiskOutcome,
  failedEvaluation,
  readRiskEvaluation,
  settleIfApproved,
  type ApprovedEvaluation,
  type RiskEvaluation,
} from "@/lib/risk/policy";
import { nanoid } from "nanoid";
import type { Agent, CoordinationEvent } from "@/lib/types";
import { validateTokenResearch } from "@/lib/research/findings";

const ORCHESTRATOR_AGENT = "orchestrator";
const ORCHESTRATOR_AXL_PORT = 9002;
const RISK_THRESHOLD = 6.0;

import { createStageTracker } from "@/lib/tracing/trace";
const trackStage = createStageTracker();

function emit(event: Omit<CoordinationEvent, "id" | "timestamp">): void {
  const full: CoordinationEvent = {
    ...event,
    trace: trackStage(event),
    id: nanoid(),
    timestamp: new Date().toISOString(),
  };
  appendEvent(full);
  bus.publish(full);
}

/** Put the validated outcome on the timeline and settle only if approved. */
async function applyRiskDecision(
  taskId: string,
  sentinel: Agent,
  risk: RiskEvaluation,
  settle: (approved: ApprovedEvaluation) => Promise<void>,
): Promise<void> {
  emit({
    taskId,
    type: "skill.responded",
    fromAgent: sentinel.name,
    skill: "score_risk",
    layer: "gensyn",
    payloadPreview: describeRiskOutcome(risk),
    data: risk,
  });

  await settleIfApproved(risk, {
    settle,
    blocked: (blocked) => {
      emit({ taskId, type: "execution.failed", fromAgent: sentinel.name, layer: "stellar", payloadPreview: describeRiskOutcome(blocked) });
      // A failed evaluation leaves the task failed; a valid "no" completes it.
      if (blocked.status === "evaluated") {
        emit({ taskId, type: "task.completed", layer: "system", payloadPreview: "Task completed: no-go decision from risk-sentinel" });
      }
    },
  });
}

async function axlAvailable(): Promise<boolean> {
  try {
    const res = await fetch(`http://localhost:${ORCHESTRATOR_AXL_PORT}/topology`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function runTaskPipeline(
  taskId: string,
  overrides: Partial<PipelineDependencies> = {}
): Promise<void> {
  const deps = { ...defaultPipelineDependencies(), ...overrides };
  const record = deps.loadTask(taskId);
  if (!record) return;
  const task = record.task;
  const usage = deps.usageFor(taskId);

  emitPolicy(deps, taskId, task);

  deps.emit({
    taskId,
    type: "discovery.completed",
    fromAgent: ORCHESTRATOR_AGENT,
    layer: "stellar",
    payloadPreview: "Discovering agents from Stellar Testnet account data…",
  });

  let agents: Agent[];
  try {
    agents = await deps.discoverAgents();
  } catch (err) {
    deps.emit({
      taskId,
      type: "execution.failed",
      fromAgent: ORCHESTRATOR_AGENT,
      layer: "stellar",
      payloadPreview: `Stellar discovery failed: ${err instanceof Error ? err.message : "unknown"}`,
    });
    return;
  }

  const researcherSelection = selectAgentForSkill(agents, "analyze_token");
  const sentinelSelection = selectAgentForSkill(agents, "score_risk");
  const executorSelection = selectAgentForSkill(agents, "execute_intent");

  if (
    !researcherSelection.ok ||
    !sentinelSelection.ok ||
    !executorSelection.ok
  ) {
    const failures: SkillSelectionRejection[] = [
      researcherSelection,
      sentinelSelection,
      executorSelection,
    ].filter((selection): selection is SkillSelectionRejection => !selection.ok);
    const missingCapabilities = [
      ...new Set(failures.flatMap((failure) => failure.missingCapabilities)),
    ];
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: ORCHESTRATOR_AGENT,
      layer: "stellar",
      payloadPreview: `Missing required capabilities: ${missingCapabilities.join(", ") || "none"}`,
      data: {
        reason: failures[0].reason,
        missingCapabilities,
        failures: failures.map((failure) => ({
          skill: failure.skill,
          reason: failure.reason,
          missingCapabilities: failure.missingCapabilities,
          diagnostics: failure.diagnostics,
        })),
      },
    });
    return;
  }

  const researcher = researcherSelection.agent;
  const sentinel = sentinelSelection.agent;
  const executor = executorSelection.agent;

  emit({
    taskId,
    type: "discovery.completed",
    fromAgent: ORCHESTRATOR_AGENT,
    layer: "stellar",
    payloadPreview: `Resolved ${agents.length} agents: ${agents.map((a) => a.name).join(", ")}`,
  });

  const context: PipelineContext = {
    taskId,
    task,
    deps,
    usage,
    researcher,
    sentinel,
    executor,
  };

  const useAXL =
    Boolean(researcher.axlPeerId && sentinel.axlPeerId && executor.axlPeerId) &&
    (await deps.axlAvailable());

  if (useAXL) {
    await executeStages(context, axlTransport(context));
    return;
  }

  deps.emit({
    taskId,
    type: "axl.send",
    fromAgent: ORCHESTRATOR_AGENT,
    layer: "gensyn",
    payloadPreview: "AXL mesh unavailable — running skills directly (real LLM + Stellar Testnet)",
  });
  await executeStages(context, directTransport(context));
}

async function executeStages(
  context: PipelineContext,
  transport: StageTransport
): Promise<void> {
  const { taskId, task, deps, usage, researcher, sentinel } = context;

  emitStageInvoked(context, transport, {
    toAgent: researcher.name,
    skill: "analyze_token",
    payloadPreview: `Invoking analyze_token on ${researcher.name}`,
  });

  let research: Record<string, unknown>;
  try {
    const response = await transport.research({
      task_id: taskId,
      prompt: task.prompt,
      category: task.category,
    }, 45_000);
    if (resp.error) throw new Error(resp.error.message);
    /* Delegated output is untrusted too: only validated findings may be
       presented on the timeline or forwarded to risk scoring. */
    researchResult = { ...validateTokenResearch(resp.result) };
    emit({
      taskId,
      type: "skill.responded",
      fromAgent: researcher.name,
      skill: "analyze_token",
      layer: "gensyn",
      payloadPreview: `Research complete: sentiment=${research.sentiment ?? "?"}, volatility=${research.volatility24h ?? "?"}`,
      data: research,
    });
  } catch (err) {
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: researcher.name,
      layer: "gensyn",
      payloadPreview: err instanceof Error ? err.message : "research-alpha AXL error: connection failed",
    });
    return;
  }
  emitUsage(context);

  emitStageInvoked(context, transport, {
    toAgent: sentinel.name,
    skill: "score_risk",
    payloadPreview: `Forwarding findings to ${sentinel.name} for risk scoring`,
  });

  let risk: RiskEvaluation;
  try {
    const response = await transport.risk({
      task_id: taskId,
      findings: researchResult,
    }, 45_000);
    if (resp.error) throw new Error(resp.error.message);
    risk = readRiskEvaluation(resp.result);
  } catch {
    // The peer's error text is untrusted and may carry provider output.
    risk = failedEvaluation("evaluator_unavailable");
  }

  await applyRiskDecision(taskId, sentinel, risk, async (approved) => {
    if (task.category !== "execution-request") {
      emit({ taskId, type: "task.completed", layer: "system", payloadPreview: "Read-only task completed without settlement" });
      return;
    }
    emit({
      taskId,
      type: "axl.send",
      fromAgent: ORCHESTRATOR_AGENT,
      toAgent: executor.name,
      toPeerId: executor.axlPeerId,
      skill: "execute_intent",
      layer: "gensyn",
      payloadPreview: `Risk approved — dispatching to ${executor.name}`,
    });

    try {
      const resp = await axl.sendA2A(executor.axlPeerId!, "execute_intent", {
        task_id: taskId,
        original_prompt: task.prompt,
        risk_score: approved.risk_score,
        risk_rationale: approved.rationale,
        approved: true,
        requesting_peer: sentinel.axlPeerId,
      }, 120_000);
      if (resp.error) throw new Error(resp.error.message);
    } catch (err) {
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: ORCHESTRATOR_AGENT,
        layer: "stellar",
        payloadPreview: err instanceof Error ? err.message : "Execution error",
      });
    }
  });
}

function directTransport(context: PipelineContext): StageTransport {
  const { deps, usage } = context;
  return {
    kind: "direct",
    research: async (params) => ({ result: await deps.analyzeToken(params, usage) }),
    risk: async (params) => ({ result: await deps.scoreRisk(params, usage) }),
    settle: (params) => deps.executeIntent(params),
  };
}

function axlTransport(context: PipelineContext): StageTransport {
  const { deps, researcher, sentinel, executor } = context;
  return {
    kind: "axl",
    research: (params) =>
      deps.sendA2A(researcher.axlPeerId!, "analyze_token", params, 45_000),
    risk: (params) => deps.sendA2A(sentinel.axlPeerId!, "score_risk", params, 45_000),
    settle: async (params) => {
      await deps.sendA2A(executor.axlPeerId!, "execute_intent", params, 120_000);
    },
  };
}

function emitPolicy(
  deps: PipelineDependencies,
  taskId: string,
  task: Task
): TaskStagePlan {
  const plan = planTaskStages(task.category);
  const settlementNote =
    plan.policy.settlement === "allowed"
      ? "settlement permitted after approval"
      : "no settlement for this category";
  deps.emit({
    taskId,
    type: "policy.applied",
    fromAgent: ORCHESTRATOR_AGENT,
    layer: "system",
    payloadPreview: `${plan.policy.label}: ${plan.stages.join(" → ")} — ${settlementNote}`,
    data: {
      category: task.category,
      stages: plan.stages,
      plannedOutcome: plan.outcome,
      settlement: plan.settlement,
      summary: plan.policy.description,
    },
  });
  return plan;
}

function emitStageInvoked(
  context: PipelineContext,
  transport: StageTransport,
  stage: { toAgent: string; skill: string; payloadPreview: string }
): void {
  const { deps, taskId } = context;
  deps.emit({
    taskId,
    type: transport.kind === "axl" ? "axl.send" : "skill.invoked",
    fromAgent: ORCHESTRATOR_AGENT,
    toAgent: stage.toAgent,
    skill: stage.skill,
    layer: "gensyn",
    payloadPreview: stage.payloadPreview,
  });
}

  let researchResult: Record<string, unknown>;
  try {
    researchResult = await analyzeToken({ task_id: taskId, prompt: task.prompt, category: task.category }) as Record<string, unknown>;
    emit({
      taskId,
      type: "skill.responded",
      fromAgent: researcher.name,
      skill: "analyze_token",
      layer: "gensyn",
      payloadPreview: `Research complete: sentiment=${researchResult.sentiment ?? "?"}, volatility=${researchResult.volatility24h ?? "?"}`,
      data: researchResult,
    });
  } catch (err) {
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: researcher.name,
      layer: "gensyn",
      payloadPreview: err instanceof Error ? err.message : "research-alpha error: failed",
    });
    return;
  }

function emitUsage(context: PipelineContext): void {
  const summary = context.usage.summary();
  context.deps.emit({
    taskId: context.taskId,
    type: "usage.recorded",
    fromAgent: ORCHESTRATOR_AGENT,
    layer: "system",
    payloadPreview: `Model usage: ${summary.requests}/${summary.limits.maxRequests} requests, ${summary.totalTokens ?? "unknown"} tokens`,
    data: { ...summary },
  });
}

  // scoreRisk reports provider and parsing problems as a failed evaluation.
  const risk = await scoreRisk({ task_id: taskId, findings: researchResult });

  /* ── Execution ── */
  await applyRiskDecision(taskId, sentinel, risk, async (approved) => {
    if (task.category !== "execution-request") {
      emit({ taskId, type: "task.completed", layer: "system", payloadPreview: "Read-only task completed without settlement" });
      return;
    }
    emit({
      taskId,
      type: "skill.invoked",
      fromAgent: ORCHESTRATOR_AGENT,
      toAgent: executor.name,
      skill: "execute_intent",
      layer: "gensyn",
      payloadPreview: `Risk approved (${approved.risk_score}/10) — invoking execute_intent`,
    });

    try {
      await executeIntent({
        task_id: taskId,
        original_prompt: task.prompt,
        risk_score: approved.risk_score,
        risk_rationale: approved.rationale,
        approved: true,
        requesting_peer: sentinel.axlPeerId ?? "direct",
      });
    } catch (err) {
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: executor.name,
        layer: "stellar",
        payloadPreview: err instanceof Error ? err.message : "Execution error",
      });
    }
  });
}
