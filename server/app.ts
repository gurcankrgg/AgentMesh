import { randomBytes } from "node:crypto";
import express, { type Request, type Response } from "express";
import { nanoid } from "nanoid";
import type { Agent, CoordinationEvent, ModelUsageLimits, Task } from "@/lib/types";
import type { SettlementRequest, SettlementResult } from "@/lib/stellar/client";
import { admitSettlement, readSettlementPause } from "@/lib/stellar/settlement-pause";
import { applyEvent } from "@/lib/tasks/projection";
import { SseHub } from "@/lib/events/sse-hub";
import { eventsToReplay } from "@/lib/events/stream";
import { sseData } from "@/lib/events/sse";
import { selectAgentForSkill, type SkillSelectionRejection } from "@/lib/skills/dispatch";
import { describeRiskOutcome, readRiskEvaluation, RISK_THRESHOLD, settleIfApproved } from "@/lib/risk/policy";
import { createStageTracker } from "@/lib/tracing/trace";
import { modelCallerFor, callClaude } from "@/lib/llm/claude";
import { ModelBudgetExhaustedError, getTaskUsageCollector } from "@/lib/llm/usage";
import { planTaskStages } from "@/lib/policy/categories";
import {
  InvalidTaskCursorError,
  TaskListQueryError,
  paginateTasks,
  parseTaskListQuery,
} from "@/lib/tasks/query";
import { createCancelHandler, createCancellations } from "./cancel";
import { createTaskHandler, type TaskRecord } from "./create-task";
import { createReadinessHandler } from "./readiness-route";
import { TaskScheduler } from "./scheduler";

type ManagedRecord = TaskRecord & {
  ownerSessionId: string;
  submissionState?: "not_started" | "submission_started" | "confirmed";
  submissionTxHash?: string;
};

type PipelineProviders = {
  discoverAgents: () => Promise<Agent[]>;
  analyzeToken: (
    input: {
      task_id: string;
      prompt: string;
      category: Task["category"];
      usage_budget?: ModelUsageLimits;
    },
    callModel?: typeof callClaude,
    signal?: AbortSignal
  ) => Promise<unknown>;
  scoreRisk: (
    input: {
      task_id: string;
      findings: Record<string, unknown>;
      threshold: number;
      usage_budget?: ModelUsageLimits;
    },
    callModel?: typeof callClaude,
    signal?: AbortSignal
  ) => Promise<unknown>;
};

export type AppAdapters = {
  providers: PipelineProviders;
  settle: (input: SettlementRequest) => Promise<SettlementResult>;
};

export type AppLifecycle = {
  closeStreams: () => void;
  activeWork: () => Set<Promise<void>>;
};

type AppOptions = {
  providers: PipelineProviders;
  settle: AppAdapters["settle"];
  requireProviderCredentials?: boolean;
  sessionTtlMs?: number;
  sessionCookieSecure?: boolean;
  webOrigin?: string;
  pingIntervalMs?: number;
  queueLimit?: number;
  maxActiveTasks?: number;
  maxWaitingTasks?: number;
  now?: () => Date;
  isShuttingDown?: () => boolean;
};

type BrowserSession = { expiresAt: number; timer?: NodeJS.Timeout };

const SESSION_COOKIE = "agentmesh_session";
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ORCHESTRATOR = "orchestrator";
const EXECUTOR = "execution-node";
const MAX_TIMEOUT_MS = 2_147_483_647;

export function createApp(options: AppOptions) {
  const app = express();
  const store = new Map<string, ManagedRecord>();
  const sessions = new Map<string, BrowserSession>();
  const sessionStreamClosers = new Map<string, Set<() => void>>();
  const scheduler = new TaskScheduler({
    maxActive: options.maxActiveTasks ?? Number(process.env.MAX_ACTIVE_TASKS ?? 2),
    maxWaiting: options.maxWaitingTasks ?? Number(process.env.MAX_WAITING_TASKS ?? 2),
  });
  const cancellations = createCancellations();
  const activePipelines = new Set<Promise<void>>();
  const openStreams = new Set<Response>();
  const streams = new SseHub({
    queueLimit: options.queueLimit,
    pingIntervalMs: options.pingIntervalMs,
  });
  const trackStage = createStageTracker();
  const now = options.now ?? (() => new Date());
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const cookieSecure = options.sessionCookieSecure ?? process.env.NODE_ENV === "production";
  const webOrigin = options.webOrigin ?? process.env.WEB_ORIGIN ?? "http://localhost:3000";
  const shuttingDown = () => options.isShuttingDown?.() ?? false;

  app.use(express.json());
  app.use((req, res, next) => {
    const origin = req.header("origin");
    if (origin && origin === webOrigin) {
      res.header("Access-Control-Allow-Origin", origin);
      res.header("Access-Control-Allow-Credentials", "true");
      res.header("Vary", "Origin");
      res.header("Access-Control-Allow-Headers", "Content-Type, Idempotency-Key, Last-Event-ID, X-Cancel-Token");
      res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (origin && req.method === "POST" && origin !== webOrigin) {
      return res.status(403).json({ error: "origin_not_allowed" });
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    return next();
  });

  function cookieValue(req: Request): string | undefined {
    const pair = req.headers.cookie
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
    const value = pair?.slice(SESSION_COOKIE.length + 1);
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
  }

  function closeSessionStreams(sessionId: string): void {
    const closers = sessionStreamClosers.get(sessionId);
    if (!closers) return;
    sessionStreamClosers.delete(sessionId);
    for (const close of closers) close();
  }

  function endSession(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session?.timer) clearTimeout(session.timer);
    sessions.delete(sessionId);
    closeSessionStreams(sessionId);
  }

  function scheduleExpiry(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    if (session.timer) clearTimeout(session.timer);
    const delay = Math.max(0, session.expiresAt - now().getTime());
    session.timer = setTimeout(() => {
      const current = sessions.get(sessionId);
      if (!current) return;
      if (current.expiresAt <= now().getTime()) endSession(sessionId);
      else scheduleExpiry(sessionId);
    }, Math.min(delay, MAX_TIMEOUT_MS));
    session.timer.unref?.();
  }

  function validSession(req: Request): string | undefined {
    const id = cookieValue(req);
    if (!id) return undefined;
    const session = sessions.get(id);
    if (!session) return undefined;
    if (session.expiresAt <= now().getTime()) {
      endSession(id);
      return undefined;
    }
    return id;
  }

  function ensureSession(req: Request, res: Response): string {
    let sessionId = validSession(req);
    if (sessionId) return sessionId;
    sessionId = randomBytes(32).toString("base64url");
    sessions.set(sessionId, { expiresAt: now().getTime() + sessionTtlMs });
    scheduleExpiry(sessionId);
    setSessionCookie(res, sessionId);
    return sessionId;
  }

  function setSessionCookie(res: Response, id: string): void {
    const secure = cookieSecure ? "; Secure" : "";
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(sessionTtlMs / 1000)}${secure}`
    );
  }

  function clearSessionCookie(res: Response): void {
    const secure = cookieSecure ? "; Secure" : "";
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`
    );
  }

  function ownedRecord(req: Request, taskId: string): ManagedRecord | undefined {
    const sessionId = validSession(req);
    const record = store.get(taskId);
    return sessionId && record?.ownerSessionId === sessionId ? record : undefined;
  }

  function emit(event: Omit<CoordinationEvent, "id" | "timestamp">): void {
    const full: CoordinationEvent = {
      ...event,
      trace: trackStage(event),
      id: nanoid(),
      timestamp: now().toISOString(),
    };
    const record = store.get(full.taskId);
    if (record) {
      const next = applyEvent(record, full);
      if (next === record) return;
      // Keep the original task reference held by the idempotency reservation.
      Object.assign(record.task, next.task);
      if (!next.task.failureReason) delete record.task.failureReason;
      record.events = next.events;
      record.execution = next.execution;
    }
    streams.publish(full.taskId, sseData(full));
  }

  // Liveness only: never add dependency checks here. Dependencies belong in /ready.
  app.get("/health", (_req, res) =>
    res.json({
      ok: true,
      network: "stellar-testnet",
      event: "Stellar Meridian 2026",
      streams: streams.stats(),
    })
  );

  app.get("/settlement/pause", (_req, res) => {
    res.json(readSettlementPause());
  });

  app.get("/ready", createReadinessHandler());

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
    const sessionId = validSession(req);
    const tasks = sessionId
      ? [...store.values()]
          .filter((record) => record.ownerSessionId === sessionId)
          .map((record) => record.task)
      : [];
    try {
      const page = paginateTasks(tasks, query);
      return res.json({
        ...page,
        queue: { active: scheduler.active, waiting: scheduler.waiting },
      });
    } catch (error) {
      if (error instanceof InvalidTaskCursorError) {
        return res.status(400).json({ error: "invalid_cursor" });
      }
      throw error;
    }
  });

  app.get("/tasks/:id", (req, res) => {
    const record = ownedRecord(req, req.params.id);
    if (!record) return res.status(404).json({ error: "not_found" });
    return res.json({
      task: record.task,
      events: record.events,
      execution: record.execution,
    });
  });

  app.get("/tasks/:id/receipt", (req, res) => {
    const record = ownedRecord(req, req.params.id);
    if (!record) return res.status(404).json({ error: "not_found" });
    if (!record.execution) return res.status(404).json({ error: "receipt_not_found" });
    return res.json({ execution: record.execution });
  });

  app.post("/session/revoke", (req, res) => {
    const sessionId = validSession(req);
    if (sessionId) endSession(sessionId);
    clearSessionCookie(res);
    return res.status(204).end();
  });

  app.post(
    "/tasks",
    (_req, res, next) => {
      if (shuttingDown()) {
        res.status(503).json({ error: "shutting_down" });
        return;
      }
      next();
    },
    createTaskHandler({
      canAccept: () => scheduler.canAccept(),
      store,
      isConfigured: () =>
        options.requireProviderCredentials === false ||
        Boolean(process.env.GROQ_API_KEY?.trim() || process.env.ANTHROPIC_API_KEY?.trim()),
      ownerKey: (req) => validSession(req),
      ownerFor: (req, res) => ensureSession(req, res),
      cancelTokenFor: (taskId) => cancellations.tokenFor(taskId),
      launch: (task) => {
        const record = store.get(task.id);
        if (record) record.submissionState = "not_started";
        startPipeline(task.id, task);
      },
    })
  );

  app.post(
    "/tasks/:id/cancel",
    createCancelHandler({
      store,
      cancellations,
      onCancelled: (taskId) => {
        scheduler.cancel(taskId);
        emit({
          taskId,
          type: "task.cancelled",
          fromAgent: ORCHESTRATOR,
          layer: "system",
          payloadPreview: "Task cancelled by the requester. No payment was signed.",
        });
      },
    })
  );

  app.get("/stream/:taskId", (req, res) => {
    if (shuttingDown()) {
      res.status(503).end();
      return;
    }
    const { taskId } = req.params;
    const record = ownedRecord(req, taskId);
    if (!record) return res.status(404).json({ error: "not_found" });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    const replay = eventsToReplay(record.events, req.get("Last-Event-ID")).events.map(sseData);
    openStreams.add(res);

    let unsubscribe: () => void = () => {};
    const close = () => {
      if (res.writableEnded) return;
      unsubscribe();
      res.end();
    };
    unsubscribe = streams.subscribe(taskId, res, replay);
    const sessionId = record.ownerSessionId;
    if (!sessionStreamClosers.has(sessionId)) sessionStreamClosers.set(sessionId, new Set());
    sessionStreamClosers.get(sessionId)?.add(close);
    res.once("close", () => {
      openStreams.delete(res);
      const closers = sessionStreamClosers.get(sessionId);
      closers?.delete(close);
      if (closers?.size === 0) sessionStreamClosers.delete(sessionId);
    });
  });

  function closeStreams(): void {
    for (const closers of [...sessionStreamClosers.values()]) {
      for (const close of [...closers]) close();
    }
    sessionStreamClosers.clear();
    for (const response of openStreams) {
      if (!response.writableEnded) response.end();
    }
    openStreams.clear();
  }

  function startPipeline(taskId: string, task: Task): void {
    task.runState = "queued";
    const pipeline = scheduler
      .schedule(taskId, async () => {
        if (shuttingDown()) throw new Error("Service is stopping");
        task.runState = "running";
        await runPipeline(taskId, task);
      })
      .then(() => {
        task.runState = "completed";
      })
      .catch((error) => {
        task.runState = "completed";
        // An aborted step rejects; the cancel event already says what happened.
        if (cancellations.signalFor(taskId).aborted) return;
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

  function emitUsage(taskId: string, usage: ReturnType<typeof getTaskUsageCollector>): void {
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
        payloadPreview: `The ${stage} stage failed`,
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
    const signal = cancellations.signalFor(taskId);
    if (signal.aborted) return;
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

    const agents = await options.providers.discoverAgents();
    if (signal.aborted) return;
    const researcherSelection = selectAgentForSkill(agents, "analyze_token");
    const evaluatorSelection = selectAgentForSkill(agents, "score_risk");
    const executorSelection = selectAgentForSkill(agents, "execute_intent");
    if (!researcherSelection.ok || !evaluatorSelection.ok || !executorSelection.ok) {
      const failures: SkillSelectionRejection[] = [
        researcherSelection,
        evaluatorSelection,
        executorSelection,
      ].filter((selection): selection is SkillSelectionRejection => !selection.ok);
      const missingCapabilities = [
        ...new Set(failures.flatMap((failure) => failure.missingCapabilities)),
      ];
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: ORCHESTRATOR,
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
    const evaluator = evaluatorSelection.agent;
    const executor = executorSelection.agent;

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
      research = {
        ...((await options.providers.analyzeToken(
          {
            task_id: taskId,
            prompt: task.prompt,
            category: task.category,
            usage_budget: usage.remainingLimits(),
          },
          modelCallerFor(usage),
          signal
        )) as Record<string, unknown>),
      };
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ModelBudgetExhaustedError) {
        stopOnBudgetExhaustion(taskId, usage, error, "research");
        return;
      }
      /* Missing/unusable evidence: surface the actionable failure and stop
         before risk scoring or execution — no placeholder findings. */
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: researcher.name,
        skill: "analyze_token",
        layer: "gensyn",
        payloadPreview: "Research failed: missing or invalid research evidence",
        data: { error: "invalid_research_evidence" },
      });
      return;
    }
    if (signal.aborted) return;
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
    let risk: unknown;
    try {
      risk = await options.providers.scoreRisk(
        {
          task_id: taskId,
          findings: research,
          threshold: RISK_THRESHOLD,
          usage_budget: usage.remainingLimits(),
        },
        modelCallerFor(usage),
        signal
      );
    } catch (error) {
      if (signal.aborted) return;
      stopOnBudgetExhaustion(taskId, usage, error, "risk");
      return;
    }
    if (signal.aborted) return;
    const evaluation = readRiskEvaluation(risk);
    emit({
      taskId,
      type: "skill.responded",
      fromAgent: evaluator.name,
      skill: "score_risk",
      layer: "gensyn",
      payloadPreview: describeRiskOutcome(evaluation),
      data: risk as Record<string, unknown>,
    });
    emitUsage(taskId, usage);

    await settleIfApproved(risk, {
      blocked: (blocked) =>
        emit({
          taskId,
          // A failed evaluation leaves the task failed; a valid "no" completes it.
          type: blocked.status === "failed" ? "execution.failed" : "task.completed",
          fromAgent: evaluator.name,
          layer: "system",
          payloadPreview:
            blocked.status === "failed"
              ? describeRiskOutcome(blocked)
              : `Task completed without settlement. ${describeRiskOutcome(blocked)}`,
        }),
      settle: (approved) => {
        const admission = admitSettlement(task.category);
        if (!admission.allowed) {
          if (admission.kind === "read-only") {
            emit({
              taskId,
              type: "task.completed",
              layer: "system",
              payloadPreview: "Read-only task completed without settlement",
            });
          } else {
            emit({
              taskId,
              type: "execution.failed",
              layer: "stellar",
              payloadPreview: "Settlement paused before signing",
              data: { reason: admission.state.reason },
            });
          }
          return;
        }
        // From here a cancel is refused; one that arrived first stops the run.
        if (!cancellations.beginSigning(taskId)) return;
        return settle(
          taskId,
          approved.risk_score,
          [researcher.name, evaluator.name, executor.name],
          evaluator.name
        );
      },
    });
  }

  async function settle(
    taskId: string,
    riskScore: number,
    participants: string[],
    evaluatorName: string
  ): Promise<void> {
    const plan = planTaskStages(store.get(taskId)?.task.category, "approved");
    emit({
      taskId,
      type: "stellar.authorized",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: `Stellar registry confirms ${evaluatorName} is an evaluator`,
    });
    emit({
      taskId,
      type: "execution.requested",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: "Signing XLM payment and audit digest for Stellar Testnet",
    });

    try {
      if (shuttingDown()) {
        emit({
          taskId,
          type: "execution.failed",
          fromAgent: EXECUTOR,
          layer: "stellar",
          payloadPreview: "Shutdown requested before Stellar Testnet submission started",
        });
        return;
      }
      const result = await options.settle({
        taskId,
        destination: process.env.STELLAR_EXECUTION_DESTINATION ?? "",
        amountXlm: process.env.STELLAR_EXECUTION_AMOUNT_XLM ?? "0.0000001",
        participants,
        riskScore,
        riskDecision: "approved",
        outcome: "Agent risk policy approved Stellar Testnet settlement",
        shouldSubmit: () => !shuttingDown(),
        onSubmissionStarted: (txHash) => {
          const record = store.get(taskId);
          if (!record) return;
          record.submissionState = "submission_started";
          record.submissionTxHash = txHash;
          record.task.executionTxHash = txHash;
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
          auditArtifact: result.auditArtifact,
          auditKey: result.auditKey,
          sourceAccount: result.sourceAccount,
          destinationAccount: result.destinationAccount,
          amountXlm: result.amountXlm,
          participants,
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
    } catch {
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: EXECUTOR,
        layer: "stellar",
        payloadPreview: "Stellar Testnet settlement failed.",
      });
    }
  }

  app.locals.lifecycle = {
    closeStreams,
    activeWork: () => activePipelines,
  } satisfies AppLifecycle;

  return app;
}
