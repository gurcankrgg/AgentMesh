import { config } from "dotenv";
import express from "express";
import { nanoid } from "nanoid";
import { discoverAgents } from "@/lib/stellar/registry";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { analyzeToken } from "@/agents/research-alpha/skills";
import { scoreRisk } from "@/agents/risk-sentinel/skills";
import { applyEvent, type TaskSnapshot } from "@/lib/tasks/projection";
import { cancelTask, createRun, runPipeline, type PipelineDeps, type Run } from "@/lib/tasks/pipeline";
import type {
  CoordinationEvent,
  Task,
  TaskCreateInput,
} from "@/lib/types";
import { TaskCreateInputSchema } from "@/lib/types";

config({ path: ".env.local" });
config();

const app = express();
app.use(express.json());
app.use((_req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  next();
});

const store = new Map<string, TaskSnapshot>();
const runs = new Map<string, Run>();

const deps: PipelineDeps = {
  discoverAgents,
  analyzeToken,
  scoreRisk,
  settle: (request) =>
    new StellarTestnetClient(
      process.env.STELLAR_EXECUTOR_SECRET ?? "",
      process.env.STELLAR_HORIZON_URL
    ).settleAndRecordAudit({
      ...request,
      destination: process.env.STELLAR_EXECUTION_DESTINATION ?? "",
      amountXlm: process.env.STELLAR_EXECUTION_AMOUNT_XLM ?? "0.0000001",
    }),
};
const sseClients = new Map<string, Set<(data: string) => void>>();

function emit(event: Omit<CoordinationEvent, "id" | "timestamp">): void {
  const full: CoordinationEvent = {
    ...event,
    id: nanoid(),
    timestamp: new Date().toISOString(),
  };
  const record = store.get(full.taskId);
  if (record) store.set(full.taskId, applyEvent(record, full));
  sseClients.get(full.taskId)?.forEach((send) => send(JSON.stringify(full)));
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
  const run = createRun();
  runs.set(id, run);
  runPipeline(task, deps, emit, run).finally(() => runs.delete(id));
});

app.post("/tasks/:id/cancel", (req, res) => {
  const record = store.get(req.params.id);
  if (!record) return res.status(404).json({ error: "not_found" });
  const result = cancelTask(record.task, runs.get(req.params.id), emit);
  if (!result.ok) return res.status(409).json({ error: result.error });
  return res.json({ task: store.get(req.params.id)?.task });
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

const port = process.env.PORT ?? 4000;
app.listen(port, () =>
  console.log(`[server] AgentMesh Stellar Testnet backend on :${port}`)
);
