import { config } from "dotenv";
import express from "express";
import { nanoid } from "nanoid";
import { Horizon } from "@stellar/stellar-sdk";
import { discoverAgents } from "@/lib/stellar/registry";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { STELLAR_TESTNET } from "@/lib/stellar/config";
import { executionTaskPatch, reduceExecution } from "@/lib/stellar/execution-state";
import type { LookupOutcome } from "@/lib/stellar/reconcile";
import { refreshExecution, settleWithEvents } from "@/lib/stellar/settlement";
import { analyzeToken } from "@/agents/research-alpha/skills";
import { scoreRisk } from "@/agents/risk-sentinel/skills";
import type {
  CoordinationEvent,
  ExecutionResult,
  Task,
  TaskCreateInput,
} from "@/lib/types";
import { TaskCreateInputSchema } from "@/lib/types";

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
const refreshes = new Map<string, Promise<LookupOutcome | null>>();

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
    record.execution = reduceExecution(record.execution, full);
  }
  sseClients.get(full.taskId)?.forEach((send) => send(JSON.stringify(full)));
}

function updateStatus(task: Task, event: CoordinationEvent): void {
  Object.assign(task, executionTaskPatch(task, event));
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
        task.riskScore = data.risk_score as number | undefined;
        task.riskDecision =
          data.decision === "approved" || data.decision === "rejected"
            ? data.decision
            : undefined;
        if (data.rationale) task.finalSummary = String(data.rationale);
      }
      break;
    case "audit.recorded":
      task.auditKey = (event.data?.auditKey as string | undefined) ??
        event.payloadPreview?.split(" ")[0];
      break;
    case "task.completed":
      task.status = "execution-complete";
      break;
  }

  if (event.fromAgent && !task.participants.includes(event.fromAgent)) {
    task.participants.push(event.fromAgent);
  }
}

app.get("/health", (_req, res) =>
  res.json({ ok: true, network: "stellar-testnet", event: "Stellar Meridian 2026" })
);

app.get("/tasks", (_req, res) => {
  const tasks = [...store.values()]
    .map((record) => record.task)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  res.json({ tasks });
});

app.get("/tasks/:id", (req, res) => {
  const record = store.get(req.params.id);
  if (!record) return res.status(404).json({ error: "not_found" });
  return res.json(record);
});

/* Read-only: looks up the original transaction hash and never submits. */
app.post("/tasks/:id/refresh", async (req, res) => {
  const { id } = req.params;
  const record = store.get(id);
  if (!record) return res.status(404).json({ error: "not_found" });

  // Concurrent refreshes share one lookup so that a result is recorded once.
  let refresh = refreshes.get(id);
  if (!refresh && record.execution) {
    refresh = refreshExecution(
      new Horizon.Server(STELLAR_TESTNET.horizonUrl),
      record.execution,
      EXECUTOR,
      emit
    ).finally(() => refreshes.delete(id));
    refreshes.set(id, refresh);
  }
  const outcome = (await refresh) ?? null;
  return res.json({ ...record, outcome });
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

async function runPipeline(taskId: string, task: Task): Promise<void> {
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
  const research = (await analyzeToken({
    task_id: taskId,
    prompt: task.prompt,
    category: task.category,
  })) as Record<string, unknown>;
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
  const risk = (await scoreRisk({
    task_id: taskId,
    findings: research,
    threshold: 6,
  })) as Record<string, unknown>;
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
    await settleWithEvents(
      client,
      {
        taskId,
        destination: process.env.STELLAR_EXECUTION_DESTINATION ?? "",
        amountXlm: process.env.STELLAR_EXECUTION_AMOUNT_XLM ?? "0.0000001",
        participants: [researcher.name, evaluator.name, executor.name],
        riskScore: risk.risk_score as number | undefined,
        riskDecision: "approved",
        outcome: "Agent risk policy approved Stellar Testnet settlement",
      },
      EXECUTOR,
      emit
    );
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
