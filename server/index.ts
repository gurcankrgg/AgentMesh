import { config } from "dotenv";
import express from "express";
import { nanoid } from "nanoid";
import { pathToFileURL } from "node:url";
import { discoverAgents } from "@/lib/stellar/registry";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { analyzeToken } from "@/agents/research-alpha/skills";
import { scoreRisk } from "@/agents/risk-sentinel/skills";
import { installShutdownSignals, ShutdownCoordinator } from "./shutdown";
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
  submissionState: "not_started" | "submission_started" | "confirmed";
  submissionTxHash?: string;
};

const store = new Map<string, TaskRecord>();
type SseClient = { send: (data: string) => void; close: () => void };
const sseClients = new Map<string, Set<SseClient>>();
const activePipelines = new Set<Promise<void>>();
let shuttingDown = false;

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
  sseClients.get(full.taskId)?.forEach((client) => client.send(JSON.stringify(full)));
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

app.post("/tasks", (req, res) => {
  if (shuttingDown) {
    return res.status(503).json({ error: "server_shutting_down" });
  }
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
    submissionState: "not_started",
  });
  res.status(201).json({ task });
  startPipeline(id, task);
});

app.get("/stream/:taskId", (req, res) => {
  const { taskId } = req.params;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  for (const event of store.get(taskId)?.events ?? []) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  const send = (data: string) => {
    if (!res.writableEnded) res.write(`data: ${data}\n\n`);
  };
  if (!sseClients.has(taskId)) sseClients.set(taskId, new Set());
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  let closed = false;
  const client: SseClient = {
    send,
    close: () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      sseClients.get(taskId)?.delete(client);
      if (!res.writableEnded) res.end();
    },
  };
  sseClients.get(taskId)?.add(client);
  req.on("close", () => {
    client.close();
  });
});

function startPipeline(taskId: string, task: Task): void {
  const pipeline = runPipeline(taskId, task).catch((error) => {
    console.error("[pipeline]", error);
    emit({
      taskId,
      type: "execution.failed",
      fromAgent: ORCHESTRATOR,
      layer: "system",
      payloadPreview: "Agent discovery or evaluation failed. Check the backend logs.",
    });
  });
  activePipelines.add(pipeline);
  void pipeline.then(
    () => activePipelines.delete(pipeline),
    () => activePipelines.delete(pipeline)
  );
}

function closeStreams(): void {
  for (const clients of sseClients.values()) {
    for (const client of [...clients]) client.close();
  }
  sseClients.clear();
}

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
    if (shuttingDown) {
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: EXECUTOR,
        layer: "stellar",
        payloadPreview: "Shutdown requested before Stellar Testnet submission started",
      });
      return;
    }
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
      outcome: "Agent risk policy approved Stellar Testnet settlement",
      shouldSubmit: () => !shuttingDown,
      onSubmissionStarted: (txHash) => {
        const record = store.get(taskId);
        if (!record) return;
        record.submissionState = "submission_started";
        record.submissionTxHash = txHash;
        task.executionTxHash = txHash;
      },
    });
    const record = store.get(taskId);
    if (record) record.submissionState = "confirmed";
    if (record) record.submissionTxHash = result.txHash;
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

export { app };

export function startServer(): void {
  const port = process.env.PORT ?? 4000;
  const server = app.listen(port, () =>
    console.log(`[server] AgentMesh Stellar Testnet backend on :${port}`)
  );
  const graceMs = Number(process.env.SHUTDOWN_GRACE_MS ?? 10_000);
  const coordinator = new ShutdownCoordinator({
    graceMs,
    closeServer: (callback) => server.close(callback),
    closeStreams,
    activeWork: () => activePipelines,
  });

  let exitStarted = false;
  installShutdownSignals(
    () => {
      shuttingDown = true;
      return coordinator.shutdown();
    },
    (code) => {
      if (exitStarted) return;
      exitStarted = true;
      process.exit(code);
    }
  );
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) startServer();
