/**
 * Task pipeline FSM.
 *
 * Primary: AXL mesh (real P2P, requires local AXL nodes)
 * Fallback: direct skill invocation (real LLM + Stellar Testnet, no AXL transport)
 *
 * Both transports follow the same category policy: research and evaluation for
 * every task, settlement only for an approved execution request. The risk stage
 * re-validates whatever the evaluator returned, so a malformed, contradictory
 * or failed evaluation can never reach settlement.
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
import {
  ModelBudgetExhaustedError,
  getTaskUsageCollector,
  type TaskUsageCollector,
} from "@/lib/llm/usage";
import { planTaskStages, type TaskStagePlan } from "@/lib/policy/categories";
import { validateTokenResearch } from "@/lib/research/findings";
import { createStageTracker } from "@/lib/tracing/trace";
import { nanoid } from "nanoid";
import type { Agent, CoordinationEvent, Task } from "@/lib/types";

const ORCHESTRATOR_AGENT = "orchestrator";
const ORCHESTRATOR_AXL_PORT = 9002;

const trackStage = createStageTracker();

export type StageResponse = {
  result: unknown;
  usage?: unknown;
};

export type PipelineDependencies = {
  loadTask: (taskId: string) => { task: Task } | undefined;
  discoverAgents: () => Promise<Agent[]>;
  analyzeToken: (
    params: Record<string, unknown>,
    usage: TaskUsageCollector
  ) => Promise<unknown>;
  /** The evaluator result is untrusted and re-validated before any decision. */
  scoreRisk: (
    params: Record<string, unknown>,
    usage: TaskUsageCollector
  ) => Promise<unknown>;
  executeIntent: (params: Record<string, unknown>) => Promise<void>;
  axlAvailable: () => Promise<boolean>;
  sendA2A: (
    peerId: string,
    skill: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ) => Promise<StageResponse>;
  usageFor: (taskId: string) => TaskUsageCollector;
  emit: (event: Omit<CoordinationEvent, "id" | "timestamp">) => void;
};

type StageTransport = {
  kind: "direct" | "axl";
  research: (params: Record<string, unknown>) => Promise<StageResponse>;
  risk: (params: Record<string, unknown>) => Promise<StageResponse>;
  settle: (params: Record<string, unknown>) => Promise<void>;
};

type PipelineContext = {
  taskId: string;
  task: Task;
  deps: PipelineDependencies;
  usage: TaskUsageCollector;
  researcher: Agent;
  sentinel: Agent;
  executor: Agent;
};

export function defaultPipelineDependencies(): PipelineDependencies {
  return {
    loadTask: (taskId) => getTask(taskId),
    discoverAgents,
    analyzeToken: async (params, usage) => {
      const { analyzeToken } = await import("@/agents/research-alpha/skills");
      const { modelCallerFor } = await import("@/lib/llm/claude");
      return analyzeToken(params, modelCallerFor(usage));
    },
    scoreRisk: async (params, usage) => {
      const { scoreRisk } = await import("@/agents/risk-sentinel/skills");
      const { modelCallerFor } = await import("@/lib/llm/claude");
      return scoreRisk(params, modelCallerFor(usage));
    },
    executeIntent: async (params) => {
      const { executeIntent } = await import("@/agents/execution-node/skills");
      return executeIntent(params);
    },
    axlAvailable: async () => {
      try {
        const res = await fetch(`http://localhost:${ORCHESTRATOR_AXL_PORT}/topology`, {
          signal: AbortSignal.timeout(1500),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    sendA2A: async (peerId, skill, params, timeoutMs) => {
      const axl = new AXLClient(ORCHESTRATOR_AXL_PORT);
      const response = await axl.sendA2A(peerId, skill, params, timeoutMs);
      if (response.error) throw new Error(response.error.message);
      const raw = (response.result as Record<string, unknown>) ?? {};
      const { usage, ...result } = raw;
      return { result, usage };
    },
    usageFor: (taskId) => getTaskUsageCollector(taskId),
    emit: (event) => {
      const full: CoordinationEvent = {
        ...event,
        trace: trackStage(event),
        id: nanoid(),
        timestamp: new Date().toISOString(),
      };
      appendEvent(full);
      bus.publish(full);
    },
  };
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
    deps.emit({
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

  const context: PipelineContext = {
    taskId,
    task,
    deps,
    usage,
    researcher: researcherSelection.agent,
    sentinel: sentinelSelection.agent,
    executor: executorSelection.agent,
  };

  deps.emit({
    taskId,
    type: "discovery.completed",
    fromAgent: ORCHESTRATOR_AGENT,
    layer: "stellar",
    payloadPreview: `Resolved ${agents.length} agents: ${agents.map((a) => a.name).join(", ")}`,
  });

  const useAXL =
    Boolean(
      context.researcher.axlPeerId &&
        context.sentinel.axlPeerId &&
        context.executor.axlPeerId
    ) && (await deps.axlAvailable());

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
      usage_budget: usage.remainingLimits(),
    });
    const result = absorbUsage(context, response);
    /* Delegated output is untrusted: only validated findings may be forwarded
       to risk scoring. Direct skill output is already schema-validated. */
    research =
      transport.kind === "axl"
        ? { ...validateTokenResearch(result) }
        : (result as Record<string, unknown>);
    deps.emit({
      taskId,
      type: "skill.responded",
      fromAgent: researcher.name,
      skill: "analyze_token",
      layer: "gensyn",
      payloadPreview: `Research complete: sentiment=${research.sentiment ?? "?"}, volatility=${research.volatility24h ?? "?"}`,
      data: research,
    });
  } catch (err) {
    handleStageError(context, err, researcher.name, "research");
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
      findings: research,
      usage_budget: usage.remainingLimits(),
    });
    risk = readRiskEvaluation(absorbUsage(context, response));
  } catch (err) {
    if (err instanceof ModelBudgetExhaustedError) {
      handleStageError(context, err, sentinel.name, "risk");
      return;
    }
    // The evaluator's error text is untrusted and may carry provider output.
    risk = failedEvaluation("evaluator_unavailable");
  }
  emitUsage(context);

  await applyRiskDecision(context, risk, (approved) =>
    settleApproved(context, transport, approved)
  );
}

/** Put the validated outcome on the timeline and settle only if approved. */
async function applyRiskDecision(
  context: PipelineContext,
  risk: RiskEvaluation,
  settle: (approved: ApprovedEvaluation) => Promise<void>
): Promise<void> {
  const { deps, taskId, task, sentinel } = context;

  deps.emit({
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
      deps.emit({
        taskId,
        type: "execution.failed",
        fromAgent: sentinel.name,
        layer: "stellar",
        payloadPreview: describeRiskOutcome(blocked),
      });
      // A valid "no" completes the task; a failed evaluation leaves it failed.
      const plan = planTaskStages(task.category, "rejected");
      deps.emit({
        taskId,
        type: "task.completed",
        layer: "system",
        payloadPreview:
          blocked.status === "evaluated"
            ? "Task completed: no-go decision from risk-sentinel"
            : "Task stopped: risk evaluation failed — no settlement submitted",
        data: {
          outcome: blocked.status === "evaluated" ? "rejected" : "failed",
          settlement: "skipped",
          stages: plan.stages,
          summary: describeRiskOutcome(blocked),
        },
      });
    },
  });
}

async function settleApproved(
  context: PipelineContext,
  transport: StageTransport,
  approved: ApprovedEvaluation
): Promise<void> {
  const { deps, taskId, task, sentinel, executor } = context;
  const plan = planTaskStages(task.category, "approved");

  if (plan.outcome !== "settled") {
    deps.emit({
      taskId,
      type: "task.completed",
      fromAgent: sentinel.name,
      layer: "system",
      payloadPreview: `Read-only ${plan.policy.label.toLowerCase()} task finished — no settlement requested`,
      data: {
        outcome: plan.outcome,
        settlement: "not-required",
        stages: plan.stages,
        summary: plan.summary,
      },
    });
    return;
  }

  emitStageInvoked(context, transport, {
    toAgent: executor.name,
    skill: "execute_intent",
    payloadPreview: `Risk approved (${approved.risk_score}/10) — invoking execute_intent`,
  });

  try {
    await transport.settle({
      task_id: taskId,
      category: task.category,
      original_prompt: task.prompt,
      risk_score: approved.risk_score,
      risk_rationale: approved.rationale,
      approved: true,
      requesting_peer: sentinel.axlPeerId ?? "direct",
      stages: plan.stages,
    });
  } catch (err) {
    deps.emit({
      taskId,
      type: "execution.failed",
      fromAgent: executor.name,
      layer: "stellar",
      payloadPreview: err instanceof Error ? err.message : "Execution error",
    });
  }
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

function absorbUsage(
  context: PipelineContext,
  response: StageResponse
): unknown {
  if (response.usage) context.usage.recordRemoteUsage(response.usage);
  return response.result;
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

function handleStageError(
  context: PipelineContext,
  error: unknown,
  agentName: string,
  stage: "research" | "risk"
): void {
  const { deps, taskId, usage } = context;

  if (error instanceof ModelBudgetExhaustedError) {
    deps.emit({
      taskId,
      type: "usage.exhausted",
      fromAgent: ORCHESTRATOR_AGENT,
      layer: "system",
      payloadPreview: `Model call budget exhausted (${error.reason}) before the ${stage} stage — no settlement submitted`,
      data: { ...usage.summary(), stage },
    });
    deps.emit({
      taskId,
      type: "task.completed",
      layer: "system",
      payloadPreview: "Task stopped at the model call budget without settlement",
      data: {
        outcome: "failed",
        settlement: "skipped",
        summary: "Model call budget exhausted before settlement.",
      },
    });
    return;
  }

  deps.emit({
    taskId,
    type: "execution.failed",
    fromAgent: agentName,
    layer: "gensyn",
    payloadPreview: `${agentName} error: ${error instanceof Error ? error.message : "failed"}`,
  });
}
