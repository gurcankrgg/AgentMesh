import { config } from "dotenv";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { nanoid } from "nanoid";
import { discoverAgents } from "@/lib/stellar/registry";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { applyEventToRecord } from "@/lib/store/task-state";
import { analyzeToken } from "@/agents/research-alpha/skills";
import { scoreRisk } from "@/agents/risk-sentinel/skills";
import type {
  CoordinationEvent,
  Task,
  TaskRecord,
} from "@/lib/types";
import { TaskCreateInputSchema } from "@/lib/types";
import {
  TaskStorageError,
  createTaskRepository,
  type TaskRepository,
} from "./task-repository";

config({ path: ".env.local" });
config();

const ORCHESTRATOR = "orchestrator";
const EXECUTOR = "execution-node";

type EventInput = Omit<CoordinationEvent, "id" | "timestamp">;
export type EmitEvent = (event: EventInput) => CoordinationEvent;
export type RunPipeline = (
  taskId: string,
  task: Task,
  emit: EmitEvent
) => Promise<void>;

export type CreateAppOptions = {
  repository: TaskRepository;
  runPipeline?: RunPipeline;
  checkLlmCredentials?: () => boolean;
  now?: () => string;
};

function hasLlmCredentials(): boolean {
  return Boolean(
    process.env.GROQ_API_KEY?.trim() || process.env.ANTHROPIC_API_KEY?.trim()
  );
}

function respondStorageError(res: Response, error: unknown): void {
  if (error instanceof TaskStorageError) {
    console.error("[store]", error.message);
    res.status(500).json({
      error: "storage_error",
      message: "The task store is unavailable. Check server storage configuration.",
    });
    return;
  }
  console.error("[server]", error);
  res.status(500).json({ error: "internal_error" });
}

export function createApp(options: CreateAppOptions): express.Express {
  const { repository } = options;
  const pipeline = options.runPipeline ?? runPipeline;
  const checkLlmCredentials = options.checkLlmCredentials ?? hasLlmCredentials;
  const now = options.now ?? (() => new Date().toISOString());
  const sseClients = new Map<string, Set<(data: string) => void>>();
  const app = express();

  app.use(express.json());
  app.use((_req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Headers", "Content-Type");
    next();
  });

  function emit(event: EventInput): CoordinationEvent {
    const full: CoordinationEvent = {
      ...event,
      id: nanoid(),
      timestamp: now(),
    };
    repository.update(full.taskId, (record) => {
      applyEventToRecord(record, full);
    });
    sseClients.get(full.taskId)?.forEach((send) => send(JSON.stringify(full)));
    return full;
  }

  app.get("/health", (_req, res) =>
    res.json({ ok: true, network: "stellar-testnet", event: "Stellar Meridian 2026" })
  );

  app.get("/tasks", (_req, res) => {
    try {
      const tasks = repository.list().map((record) => record.task);
      res.json({ tasks });
    } catch (error) {
      respondStorageError(res, error);
    }
  });

  app.get("/tasks/:id", (req, res) => {
    try {
      const record = repository.get(req.params.id);
      if (!record) return res.status(404).json({ error: "not_found" });
      return res.json(record);
    } catch (error) {
      return respondStorageError(res, error);
    }
  });

  app.post("/tasks", (req, res) => {
    const parsed = TaskCreateInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "invalid_input", issues: parsed.error.issues });
    }

    if (!checkLlmCredentials()) {
      return res.status(503).json({
        error: "Set GROQ_API_KEY or ANTHROPIC_API_KEY on the AgentMesh backend and restart it.",
      });
    }

    const input = parsed.data;
    const id = nanoid(8);
    const timestamp = now();
    const task: Task = {
      id,
      title: input.title,
      prompt: input.prompt,
      category: input.category,
      status: "submitted",
      createdAt: timestamp,
      updatedAt: timestamp,
      participants: [],
    };
    const record: TaskRecord = {
      task,
      events: [
        {
          id: `${id}-init`,
          taskId: id,
          type: "task.submitted",
          timestamp,
          layer: "system",
          payloadPreview: `New ${input.category} task accepted`,
        },
      ],
      execution: null,
    };
    try {
      repository.create(record);
    } catch (error) {
      return respondStorageError(res, error);
    }
    res.status(201).json({ task });
    void Promise.resolve()
      .then(() => pipeline(id, task, emit))
      .catch((error) => {
        console.error("[pipeline]", error);
        try {
          emit({
            taskId: id,
            type: "execution.failed",
            fromAgent: ORCHESTRATOR,
            layer: "system",
            payloadPreview: "Agent discovery or evaluation failed. Check the backend logs.",
          });
        } catch (emitError) {
          console.error("[pipeline] could not persist failure event:", emitError);
        }
      });
  });

  app.get("/stream/:taskId", (req, res) => {
    const { taskId } = req.params;
    let record: TaskRecord | undefined;
    try {
      record = repository.get(taskId);
    } catch (error) {
      return respondStorageError(res, error);
    }
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    for (const event of record?.events ?? []) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    const send = (data: string) => res.write(`data: ${data}\n\n`);
    if (!sseClients.has(taskId)) sseClients.set(taskId, new Set());
    sseClients.get(taskId)?.add(send);
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(ping);
      sseClients.get(taskId)?.delete(send);
      if (sseClients.get(taskId)?.size === 0) sseClients.delete(taskId);
    });
  });

  app.use(
    (error: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (res.headersSent) {
        next(error);
        return;
      }
      respondStorageError(res, error);
    }
  );

  return app;
}

export async function runPipeline(
  taskId: string,
  task: Task,
  emit: EmitEvent
): Promise<void> {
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
    const result = await client.settleAndRecordAudit({
      taskId,
      destination: process.env.STELLAR_EXECUTION_DESTINATION ?? "",
      amountXlm: process.env.STELLAR_EXECUTION_AMOUNT_XLM ?? "0.0000001",
      participants: [researcher.name, evaluator.name, executor.name],
      riskScore: risk.risk_score as number | undefined,
      riskDecision: "approved",
      outcome: "Agent risk policy approved Stellar Testnet settlement",
    });
    const chargedLog =
      result.feeCharged !== undefined
        ? `fee charged ${result.feeCharged} stroops`
        : "fee charged unavailable";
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
        feeSubmitted: result.feeSubmitted,
        feeCharged: result.feeCharged,
        feeChargedUnavailable: result.feeChargedUnavailable,
        feeLookupError: result.feeLookupError,
        status: "succeeded",
        logs: [
          `payment ${result.amountXlm} XLM`,
          `audit key ${result.auditKey}`,
          `fee submitted ${result.feeSubmitted} stroops`,
          chargedLog,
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

function startServer(): void {
  const repository = createTaskRepository();
  try {
    repository.initialize();
  } catch (error) {
    console.error(
      "[server] Task storage initialization failed:",
      error instanceof Error ? error.message : error
    );
    process.exit(1);
  }
  const app = createApp({ repository });
  const port = process.env.PORT ?? 4000;
  app.listen(port, () =>
    console.log(`[server] AgentMesh Stellar Testnet backend on :${port}`)
  );
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  startServer();
}
