import { config } from "dotenv";
import express from "express";
import { nanoid } from "nanoid";
import { discoverAgents } from "@/lib/stellar/registry";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { analyzeToken } from "@/agents/research-alpha/skills";
import { scoreRisk } from "@/agents/risk-sentinel/skills";
import type {
  CoordinationEvent,
  ExecutionResult,
  Task,
  TaskCreateInput,
} from "@/lib/types";
import { TaskCreateInputSchema } from "@/lib/types";
import {
  InvalidTaskCursorError,
  TaskListQueryError,
  paginateTasks,
  parseTaskListQuery,
} from "@/lib/tasks/query";
import {
  readOutcome,
  readStages,
  readUsageSummary,
  taskStatusForOutcome,
} from "@/lib/tasks/lifecycle";
import { planTaskStages } from "@/lib/policy/categories";
import {
  ModelBudgetExhaustedError,
  getTaskUsageCollector,
} from "@/lib/llm/usage";

config({ path: ".env.local" });
config();

const ORCHESTRATOR = "orchestrator";
const EXECUTOR = "execution-node";
const app = express();
app.use(express.json());
app.use((_req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  next();
});

type TaskRecord = {
  task: Task;
  events: CoordinationEvent[];
  execution: ExecutionResult | null;
};

const store = new Map<string, TaskRecord>();
const sseClients = new Map<string, Set<(data: string) => void>>();

function emit(event: Omit<CoordinationEvent, "id" | "timestamp">): void {
  const full: CoordinationEvent = {
    ...event,
    id: nanoid(),
    timestamp: new Date().toISOString(),
  };
  const record = store.get(full.taskId);
  if (record) {
    record.events.push(full);
    record.task.updatedAt = full.timestamp;
    updateStatus(record.task, full);
    if (full.type === "execution.confirmed" && full.data) {
      const data = full.data as Record<string, unknown>;
      record.execution = {
        taskId: full.taskId,
        operationId: String(data.operationId ?? ""),
        txHash: data.txHash as string | undefined,
        ledger: data.ledger as number | undefined,
        feeCharged: data.feeCharged as string | undefined,
        status: "succeeded",
        logs: (data.logs as string[]) ?? [],
        chain: "stellar-testnet",
        startedAt: full.timestamp,
        completedAt: full.timestamp,
      };
    }
  }
  sseClients.get(full.taskId)?.forEach((send) => send(JSON.stringify(full)));
}

function updateStatus(task: Task, event: CoordinationEvent): void {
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
    case "policy.applied": {
      const stages = readStages(event.data?.stages);
      if (stages) task.stages = stages;
      break;
    }
    case "usage.recorded":
    case "usage.exhausted": {
      const usage = readUsageSummary(event.data);
      if (usage) task.usage = usage;
      break;
    }
    case "skill.responded":
      if (event.skill === "score_risk" && event.data) {
        const data = event.data as Record<string, unknown>;
        task.riskScore = data.risk_score as number | undefined;
        task.riskDecision =
          data.decision === "approved" || data.decision === "rejected"
            ? data.decision
            : undefined;
        if (data.rationale) task.finalSummary = String(data.rationale);
      }
      break;
    case "execution.requested":
      task.status = "execution-pending";
      break;
    case "execution.confirmed": {
      task.status = "execution-complete";
      const data = event.data as Record<string, unknown> | undefined;
      task.executionTxHash = data?.txHash as string | undefined;
      task.executionLedger = data?.ledger as number | undefined;
      break;
    }
    case "audit.recorded":
      task.auditKey = (event.data?.auditKey as string | undefined) ??
        event.payloadPreview?.split(" ")[0];
      break;
    case "execution.failed":
      task.status = "failed";
      break;
    case "task.completed": {
      const data = event.data as Record<string, unknown> | undefined;
      const outcome = readOutcome(data?.outcome);
      if (outcome) task.outcome = outcome;
      if (typeof data?.summary === "string") task.finalSummary = data.summary;
      task.status = taskStatusForOutcome(outcome);
      break;
    }
  }

  if (event.fromAgent && !task.participants.includes(event.fromAgent)) {
    task.participants.push(event.fromAgent);
  }
}

app.get("/health", (_req, res) =>
  res.json({ ok: true, network: "stellar-testnet", event: "Stellar Meridian 2026" })
);

app.get("/tasks", (req, res) => {
  let query;
  try {
    query = parseTaskListQuery(req.query as Record<string, unknown>);
  } catch (error) {
    if (error instanceof TaskListQueryError) {
      return res.status(400).json({ error: "invalid_query", issues: error.issues });
    }
    throw error;
  }

  try {
    const page = paginateTasks(
      [...store.values()].map((record) => record.task),
      query
    );
    return res.json(page);
  } catch (error) {
    if (error instanceof InvalidTaskCursorError) {
      return res.status(400).json({ error: "invalid_cursor" });
    }
    throw error;
  }
});

app.get("/tasks/:id", (req, res) => {
  const record = store.get(req.params.id);
  if (!record) return res.status(404).json({ error: "not_found" });
  return res.json(record);
});

app.post("/tasks", (req, res) => {
  const parsed = TaskCreateInputSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_input", issues: parsed.error.issues });
  }

  if (!process.env.GROQ_API_KEY?.trim() && !process.env.ANTHROPIC_API_KEY?.trim()) {
    return res.status(503).json({
      error: "Set GROQ_API_KEY or ANTHROPIC_API_KEY on the AgentMesh backend and restart it.",
    });
  }

  const input: TaskCreateInput = parsed.data;
  const id = nanoid(8);
  const now = new Date().toISOString();
  const task: Task = {
    id,
    title: input.title,
    prompt: input.prompt,
    category: input.category,
    status: "submitted",
    createdAt: now,
    updatedAt: now,
    participants: [],
  };
  store.set(id, {
    task,
    events: [
      {
        id: `${id}-init`,
        taskId: id,
        type: "task.submitted",
        timestamp: now,
        layer: "system",
        payloadPreview: `New ${input.category} task accepted`,
      },
    ],
    execution: null,
  });
  res.status(201).json({ task });
  runPipeline(id, task).catch((error) => {
    console.error("[pipeline]", error);
    emit({
      taskId: id,
      type: "execution.failed",
      fromAgent: ORCHESTRATOR,
      layer: "system",
      payloadPreview: "Agent discovery or evaluation failed. Check the backend logs.",
    });
  });
});

app.get("/stream/:taskId", (req, res) => {
  const { taskId } = req.params;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  for (const event of store.get(taskId)?.events ?? []) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  const send = (data: string) => res.write(`data: ${data}\n\n`);
  if (!sseClients.has(taskId)) sseClients.set(taskId, new Set());
  sseClients.get(taskId)?.add(send);
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  req.on("close", () => {
    clearInterval(ping);
    sseClients.get(taskId)?.delete(send);
  });
});

function emitUsage(
  taskId: string,
  usage: ReturnType<typeof getTaskUsageCollector>
): void {
  const summary = usage.summary();
  emit({
    taskId,
    type: "usage.recorded",
    fromAgent: ORCHESTRATOR,
    layer: "system",
    payloadPreview: `Model usage: ${summary.requests}/${summary.limits.maxRequests} requests, ${summary.totalTokens ?? "unknown"} tokens`,
    data: { ...summary },
  });
}

function stopOnBudgetExhaustion(
  taskId: string,
  usage: ReturnType<typeof getTaskUsageCollector>,
  error: unknown,
  stage: "research" | "risk"
): void {
  if (!(error instanceof ModelBudgetExhaustedError)) {
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: ORCHESTRATOR,
      layer: "gensyn",
      payloadPreview:
        error instanceof Error ? error.message : `The ${stage} stage failed`,
    });
    return;
  }

  emit({
    taskId,
    type: "usage.exhausted",
    fromAgent: ORCHESTRATOR,
    layer: "system",
    payloadPreview: `Model call budget exhausted (${error.reason}) before the ${stage} stage — no settlement submitted`,
    data: { ...usage.summary(), stage },
  });
  emit({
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
}

async function runPipeline(taskId: string, task: Task): Promise<void> {
  const usage = getTaskUsageCollector(taskId);
  const policyPlan = planTaskStages(task.category);
  emit({
    taskId,
    type: "policy.applied",
    fromAgent: ORCHESTRATOR,
    layer: "system",
    payloadPreview: `${policyPlan.policy.label}: ${policyPlan.stages.join(" → ")} — ${
      policyPlan.policy.settlement === "allowed"
        ? "settlement permitted after approval"
        : "no settlement for this category"
    }`,
    data: {
      category: task.category,
      stages: policyPlan.stages,
      plannedOutcome: policyPlan.outcome,
      settlement: policyPlan.settlement,
      summary: policyPlan.policy.description,
    },
  });

  emit({
    taskId,
    type: "discovery.completed",
    fromAgent: ORCHESTRATOR,
    layer: "stellar",
    payloadPreview: "Reading agent identities from Stellar Testnet account data",
  });

  const agents = await discoverAgents();
  const researcher = agents.find((agent) => agent.role === "researcher");
  const evaluator = agents.find((agent) => agent.role === "evaluator");
  const executor = agents.find((agent) => agent.role === "executor");
  if (!researcher || !evaluator || !executor) {
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: ORCHESTRATOR,
      layer: "stellar",
      payloadPreview: "Stellar registry is missing a required agent role",
    });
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
  let research: Record<string, unknown>;
  try {
    research = (await analyzeToken(
      {
        task_id: taskId,
        prompt: task.prompt,
        category: task.category,
        usage_budget: usage.remainingLimits(),
      },
      usage
    )) as Record<string, unknown>;
  } catch (error) {
    stopOnBudgetExhaustion(taskId, usage, error, "research");
    return;
  }
  emit({
    taskId,
    type: "skill.responded",
    fromAgent: researcher.name,
    skill: "analyze_token",
    layer: "gensyn",
    payloadPreview: `Research complete: sentiment=${research.sentiment ?? "?"}`,
    data: research,
  });
  emitUsage(taskId, usage);

  emit({
    taskId,
    type: "skill.invoked",
    fromAgent: ORCHESTRATOR,
    toAgent: evaluator.name,
    skill: "score_risk",
    layer: "gensyn",
    payloadPreview: "Forwarding findings for risk scoring",
  });
  let risk: Record<string, unknown>;
  try {
    risk = (await scoreRisk(
      {
        task_id: taskId,
        findings: research,
        threshold: 6,
        usage_budget: usage.remainingLimits(),
      },
      usage
    )) as Record<string, unknown>;
  } catch (error) {
    stopOnBudgetExhaustion(taskId, usage, error, "risk");
    return;
  }
  emit({
    taskId,
    type: "skill.responded",
    fromAgent: evaluator.name,
    skill: "score_risk",
    layer: "gensyn",
    payloadPreview: `Risk score ${risk.risk_score ?? "?"}/10 — ${risk.decision ?? "?"}`,
    data: risk,
  });
  emitUsage(taskId, usage);

  const decision = risk.decision === "approved" ? "approved" : "rejected";
  const plan = planTaskStages(task.category, decision);

  if (plan.outcome === "rejected") {
    emit({
      taskId,
      type: "task.completed",
      fromAgent: evaluator.name,
      layer: "system",
      payloadPreview: "Task completed without settlement: risk policy rejected it",
      data: {
        outcome: plan.outcome,
        settlement: "skipped",
        stages: plan.stages,
        summary: plan.summary,
      },
    });
    return;
  }

  if (plan.outcome === "read-only") {
    emit({
      taskId,
      type: "task.completed",
      fromAgent: evaluator.name,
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

  try {
    const client = new StellarTestnetClient(
      process.env.STELLAR_EXECUTOR_SECRET ?? "",
      process.env.STELLAR_HORIZON_URL
    );
    const result = await client.settleAndRecordAudit({
      taskId,
      destination: process.env.STELLAR_EXECUTION_DESTINATION ?? "",
      amountXlm: process.env.STELLAR_EXECUTION_AMOUNT_XLM ?? "0.0000001",
      participants: [researcher.name, evaluator.name, executor.name],
      riskScore: risk.risk_score as number | undefined,
      riskDecision: "approved",
      outcome: `${policyPlan.policy.label} approved by risk policy; Testnet settlement recorded`,
    });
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
      data: {
        outcome: "settled",
        settlement: "submitted",
        stages: plan.stages,
        summary: plan.summary,
        auditKey: result.auditKey,
        txHash: result.txHash,
        ledger: result.ledger,
      },
    });
  } catch (error) {
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: error instanceof Error ? error.message : "Stellar execution failed",
    });
  }
}

const port = process.env.PORT ?? 4000;
app.listen(port, () =>
  console.log(`[server] AgentMesh Stellar Testnet backend on :${port}`)
);
