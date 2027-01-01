import {
  admitSettlement,
  readSettlementPause,
  type SettlementPauseState,
} from "@/lib/stellar/settlement-pause";
import { TaskScheduler } from "./scheduler";
import { applyEvent } from "@/lib/tasks/projection";
import { exitOnBadConfig } from "@/lib/config/load-env";
import { endpointConfig, executionConfig } from "@/lib/config/runtime";
import express from "express";
import { pathToFileURL } from "node:url";
import { installShutdownSignals, ShutdownCoordinator } from "./shutdown";
import { nanoid } from "nanoid";
import { SseHub } from "@/lib/events/sse-hub";
import { eventsToReplay } from "@/lib/events/stream";
import { sseData } from "@/lib/events/sse";
import { discoverAgents } from "@/lib/stellar/registry";
import { selectAgentForSkill, type SkillSelectionRejection } from "@/lib/skills/dispatch";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { analyzeToken } from "@/agents/research-alpha/skills";
import { modelCallerFor } from "@/lib/llm/claude";
import { scoreRisk } from "@/agents/risk-sentinel/skills";
import { createTaskHandler, type TaskRecord } from "@/server/create-task";
import type { CoordinationEvent, Task } from "@/lib/types";
import { createReadinessHandler } from "./readiness-route";
import { createCancelHandler, createCancellations } from "./cancel";
import {
  describeRiskOutcome,
  readRiskEvaluation,
  settleIfApproved,
} from "@/lib/risk/policy";
import {
  assertPaymentConfigMatches,
  PaymentIntentError,
  PaymentIntentStore,
  readPaymentConfig,
  type PaymentConfig,
} from "@/lib/payments/intent";
import {
  executeReviewedPayment,
  type PaymentExecutor,
} from "@/lib/payments/execution";
import {
  InvalidTaskCursorError,
  TaskListQueryError,
  paginateTasks,
  parseTaskListQuery,
} from "@/lib/tasks/query";
import { ModelBudgetExhaustedError, getTaskUsageCollector } from "@/lib/llm/usage";
import { planTaskStages } from "@/lib/policy/categories";
import { createStageTracker } from "@/lib/tracing/trace";

type ModelCall = ReturnType<typeof modelCallerFor>;
type AnalyzeFn = (
  params: Record<string, unknown>,
  callModel: ModelCall,
  signal?: AbortSignal
) => Promise<Record<string, unknown>>;
type ScoreFn = (
  params: Record<string, unknown>,
  callModel: ModelCall,
  signal?: AbortSignal
) => Promise<Record<string, unknown>>;

export type BackendOverrides = {
  discoverAgents?: typeof discoverAgents;
  analyzeToken?: AnalyzeFn;
  scoreRisk?: ScoreFn;
  createExecutor?: (config: PaymentConfig) => PaymentExecutor;
  readPaymentConfig?: () => PaymentConfig;
  intentStore?: PaymentIntentStore;
  readSettlementPause?: () => SettlementPauseState;
  hasLlmCredentials?: () => boolean;
  logError?: (message: string, error?: unknown) => void;
};

export function createBackendApp(overrides: BackendOverrides = {}) {
  const ORCHESTRATOR = "orchestrator";
  const EXECUTOR = "execution-node";
  const app = express();
  app.use(express.json());
  const paymentCorsOrigins = new Set(
    (process.env.PAYMENT_CORS_ORIGINS ?? process.env.NEXT_PUBLIC_APP_URL ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  );
  app.use((req, res, next) => {
    const origin = req.get("Origin");
    const isPaymentRoute = req.path.startsWith("/payment-intents");
    if (isPaymentRoute) {
      // Payment previews expose destination and amount. Never allow a wildcard
      // origin to read them; only explicitly configured browser origins may.
      res.header("Vary", "Origin");
      if (origin && paymentCorsOrigins.has(origin)) {
        res.header("Access-Control-Allow-Origin", origin);
      }
      res.header(
        "Access-Control-Allow-Headers",
        "Content-Type, Idempotency-Key, Last-Event-ID, X-Cancel-Token"
      );
      res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      if (req.method === "OPTIONS") {
        res.sendStatus(204);
        return;
      }
      next();
      return;
    }
    res.header("Access-Control-Allow-Origin", "*");
    res.header(
      "Access-Control-Allow-Headers",
      "Content-Type, Idempotency-Key, Last-Event-ID, X-Cancel-Token"
    );
    res.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    next();
  });

  const discover = overrides.discoverAgents ?? discoverAgents;
  const analyze: AnalyzeFn =
    overrides.analyzeToken ??
    (async (params, callModel, signal) => ({
      ...(await analyzeToken(params, callModel, signal)),
    }));
  const score: ScoreFn =
    overrides.scoreRisk ??
    (async (params, callModel, signal) => ({
      ...(await scoreRisk(params, callModel, signal)),
    }));
  const createExecutor =
    overrides.createExecutor ??
    ((config: PaymentConfig) => {
      const settings = executionConfig(process.env);
      return new StellarTestnetClient(settings.secret, config.horizonUrl);
    });
  const readPaymentConfigFn = overrides.readPaymentConfig ?? (() => readPaymentConfig());
  // Previews are intentionally process-local: a restart or second replica
  // invalidates them, and the caller must request a fresh preview.
  const intentStore = overrides.intentStore ?? new PaymentIntentStore();
  const readSettlementPauseFn = overrides.readSettlementPause ?? readSettlementPause;
  const hasLlmCredentials =
    overrides.hasLlmCredentials ??
    (() =>
      Boolean(
        process.env.GROQ_API_KEY?.trim() || process.env.ANTHROPIC_API_KEY?.trim()
      ));
  const logError =
    overrides.logError ??
    ((message: string, error?: unknown) => console.error(message, error));

  type ManagedRecord = TaskRecord & {
    submissionState?: "not_started" | "submission_started" | "confirmed";
    submissionTxHash?: string;
  };
  const store = new Map<string, ManagedRecord>();
  const scheduler = new TaskScheduler({
    maxActive: Number(process.env.MAX_ACTIVE_TASKS ?? 2),
    maxWaiting: Number(process.env.MAX_WAITING_TASKS ?? 2),
  });
  const cancellations = createCancellations();
  const activePipelines = new Set<Promise<void>>();
  const openStreams = new Set<express.Response>();
  let shuttingDown = false;
  function closeStreams(): void {
    for (const response of openStreams) response.end();
    openStreams.clear();
  }
  const streams = new SseHub();
  const trackStage = createStageTracker();

  function handlePaymentError(res: express.Response, error: unknown): void {
    if (error instanceof PaymentIntentError) {
      res.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    logError("[payments] Unexpected payment error", error);
    res.status(500).json({
      error: "payment_error",
      message: "The payment request could not be processed.",
    });
  }

  function emit(event: Omit<CoordinationEvent, "id" | "timestamp">): void {
    const full: CoordinationEvent = {
      ...event,
      trace: trackStage(event),
      id: nanoid(),
      timestamp: new Date().toISOString(),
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

  app.get("/settlement/pause", (_req, res) => {
    res.json(readSettlementPauseFn());
  });

  app.get("/ready", createReadinessHandler());

  app.get("/tasks/:id", (req, res) => {
    const record = store.get(req.params.id);
    if (!record) return res.status(404).json({ error: "not_found" });
    return res.json(record);
  });

  app.post("/payment-intents/preview", (_req, res) => {
    try {
      const config = readPaymentConfigFn();
      const preview = intentStore.createPreview(config);
      res.status(201).json({ preview });
    } catch (error) {
      handlePaymentError(res, error);
    }
  });

  app.delete("/payment-intents/:id", (req, res) => {
    res.json({ cancelled: intentStore.cancelPreview(req.params.id) });
  });

  app.post(
    "/tasks",
    (_req, res, next) => {
      if (shuttingDown) {
        res.status(503).json({ error: "shutting_down" });
        return;
      }
      next();
    },
    createTaskHandler({
      canAccept: () => scheduler.canAccept(),
      store,
      isConfigured: () => hasLlmCredentials(),
      launch: (task) => {
        const record = store.get(task.id);
        if (record) record.submissionState = "not_started";
        startPipeline(task.id, task);
      },
      bindPaymentIntent: (input) => {
        if (input.category !== "execution-request") return undefined;
        const currentConfig = readPaymentConfigFn();
        return intentStore.consumePreview(input.intentId ?? "", {
          configDigest: input.intentDigest,
          currentConfig,
        });
      },
      cancelTokenFor: (taskId) => cancellations.tokenFor(taskId),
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
    if (shuttingDown) {
      res.status(503).end();
      return;
    }
    const { taskId } = req.params;
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    const replay = eventsToReplay(
      store.get(taskId)?.events ?? [],
      req.get("Last-Event-ID")
    ).events.map(sseData);
    openStreams.add(res);
    res.once("close", () => openStreams.delete(res));
    streams.subscribe(taskId, res, replay);
  });

  function startPipeline(taskId: string, task: Task): void {
    task.runState = "queued";
    const pipeline = scheduler.schedule(taskId, async () => {
      if (shuttingDown) throw new Error("Service is stopping");
      task.runState = "running";
      await runPipeline(taskId, task);
    }).then(() => { task.runState = "completed"; }).catch((error) => {
      task.runState = "completed";
      // An aborted step rejects; the cancel event already says what happened.
      if (cancellations.signalFor(taskId).aborted) return;
      logError("[pipeline]", error);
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

    const agents = await discover();
    if (signal.aborted) return;
    const researcherSelection = selectAgentForSkill(agents, "analyze_token");
    const evaluatorSelection = selectAgentForSkill(agents, "score_risk");
    const executorSelection = selectAgentForSkill(agents, "execute_intent");
    if (
      !researcherSelection.ok ||
      !evaluatorSelection.ok ||
      !executorSelection.ok
    ) {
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
      research = await analyze(
        {
          task_id: taskId,
          prompt: task.prompt,
          category: task.category,
          usage_budget: usage.remainingLimits(),
        },
        modelCallerFor(usage), signal
      );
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
        payloadPreview:
          "Research failed: missing or invalid research evidence",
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
    let risk: Record<string, unknown>;
    try {
      risk = await score(
        {
          task_id: taskId,
          findings: research,
          usage_budget: usage.remainingLimits(),
        },
        modelCallerFor(usage), signal
      );
    } catch (error) {
      if (signal.aborted) return;
      stopOnBudgetExhaustion(taskId, usage, error, "risk");
      return;
    }
    if (signal.aborted) return;
    emit({
      taskId,
      type: "skill.responded",
      fromAgent: evaluator.name,
      skill: "score_risk",
      layer: "gensyn",
      payloadPreview: describeRiskOutcome(readRiskEvaluation(risk)),
      data: risk,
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
        const admission = admitSettlement(task.category, readSettlementPauseFn());
        if (!admission.allowed) {
          if (admission.kind === "read-only") {
            emit({ taskId, type: "task.completed", layer: "system", payloadPreview: "Read-only task completed without settlement" });
          } else {
            emit({ taskId, type: "execution.failed", layer: "stellar", payloadPreview: "Settlement paused before signing", data: { reason: admission.state.reason } });
          }
          return;
        }
        // From here a cancel is refused; one that arrived first stops the run.
        if (!cancellations.beginSigning(taskId)) return;
        return settle(taskId, approved.risk_score, [researcher.name, evaluator.name, executor.name], evaluator.name);
      },
    });
  }

  async function settle(
    taskId: string,
    riskScore: number,
    participants: string[],
    evaluatorName: string,
  ): Promise<void> {
    const record = store.get(taskId);
    const paymentIntent = record?.task.paymentIntent;
    const plan = planTaskStages(record?.task.category, "approved");
    emit({
      taskId,
      type: "stellar.authorized",
      fromAgent: EXECUTOR,
      layer: "stellar",
      payloadPreview: `Stellar registry confirms ${evaluatorName} is an evaluator`,
    });

    if (!paymentIntent) {
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: EXECUTOR,
        layer: "stellar",
        payloadPreview: "No reviewed payment preview is bound to this execution request",
      });
      return;
    }

    let currentConfig: PaymentConfig;
    try {
      currentConfig = readPaymentConfigFn();
      assertPaymentConfigMatches(
        paymentIntent,
        currentConfig,
        "Payment settings changed after preview confirmation. Execution stopped."
      );
    } catch (error) {
      emit({
        taskId,
        type: "execution.failed",
        fromAgent: EXECUTOR,
        layer: "stellar",
        payloadPreview:
          error instanceof Error
            ? error.message
            : "Payment configuration changed after preview confirmation",
      });
      return;
    }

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
      const client = createExecutor(currentConfig);
      const result = await executeReviewedPayment(
        {
          taskId,
          intent: paymentIntent,
          participants,
          riskScore,
          riskDecision: "approved",
          outcome: "Agent risk policy approved Stellar Testnet settlement",
          currentConfig,
          shouldSubmit: () => !shuttingDown,
          onSubmissionStarted: (txHash) => {
            const current = store.get(taskId);
            if (!current) return;
            current.submissionState = "submission_started";
            current.submissionTxHash = txHash;
            current.task.executionTxHash = txHash;
          },
        },
        client
      );
      const current = store.get(taskId);
      if (current) current.submissionState = "confirmed";
      if (current) current.submissionTxHash = result.txHash;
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

  return {
    app,
    store,
    intentStore,
    closeStreams,
    activeWork: () => activePipelines,
    setShuttingDown: (value: boolean) => {
      shuttingDown = value;
    },
  };
}

const backend = createBackendApp();
export const app = backend.app;

export function startServer(): void {
  exitOnBadConfig("backend", ["discovery", "endpoints"]);
  const { port } = endpointConfig(process.env);
  const server = app.listen(port, () =>
    console.log(`[server] AgentMesh Stellar Testnet backend on :${port}`)
  );
  const graceMs = Number(process.env.SHUTDOWN_GRACE_MS ?? 10_000);
  const coordinator = new ShutdownCoordinator({
    graceMs,
    closeServer: (callback) => server.close(callback),
    closeStreams: backend.closeStreams,
    activeWork: backend.activeWork,
  });

  let exitStarted = false;
  installShutdownSignals(
    () => {
      backend.setShuttingDown(true);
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
