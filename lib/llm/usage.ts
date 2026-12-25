/**
 * Task-scoped model usage accounting.
 *
 * Collectors record call attempts and provider-reported token counts for one
 * task. A null token total means the provider never reported a counter, which
 * is different from a reported zero. Summaries carry counts and limits only, so
 * prompts and credentials cannot leak into reports.
 */
import {
  TaskUsageSummarySchema,
  type ModelUsageLimits,
  type TaskUsageSummary,
  type TokenUsage,
  type UsageExhaustionReason,
} from "@/lib/types";

export const DEFAULT_MAX_REQUESTS_PER_TASK = 8;
export const DEFAULT_MAX_TOKENS_PER_TASK = 20_000;

const UNKNOWN_USAGE: TokenUsage = {
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
};

function readPositiveInt(value: string | undefined, fallback: number): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function readUsageLimits(
  env: Record<string, string | undefined> = process.env
): ModelUsageLimits {
  return {
    maxRequests: readPositiveInt(
      env.LLM_MAX_REQUESTS_PER_TASK,
      DEFAULT_MAX_REQUESTS_PER_TASK
    ),
    maxTokens: readPositiveInt(
      env.LLM_MAX_TOKENS_PER_TASK,
      DEFAULT_MAX_TOKENS_PER_TASK
    ),
  };
}

export class ModelBudgetExhaustedError extends Error {
  constructor(
    readonly reason: UsageExhaustionReason,
    readonly taskId: string
  ) {
    super(
      `Model call budget exhausted for task ${taskId} (${reason}); no further calls were made`
    );
    this.name = "ModelBudgetExhaustedError";
  }
}

function readCount(source: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = source[key];
    const numeric =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
          ? Number(value)
          : Number.NaN;
    if (Number.isFinite(numeric) && numeric >= 0) return Math.trunc(numeric);
  }
  return null;
}

export function normalizeProviderUsage(raw: unknown): TokenUsage {
  if (!raw || typeof raw !== "object") return { ...UNKNOWN_USAGE };
  const source = raw as Record<string, unknown>;
  const inputTokens = readCount(source, [
    "prompt_tokens",
    "input_tokens",
    "promptTokens",
    "inputTokens",
  ]);
  const outputTokens = readCount(source, [
    "completion_tokens",
    "output_tokens",
    "completionTokens",
    "outputTokens",
  ]);
  let totalTokens = readCount(source, ["total_tokens", "totalTokens"]);
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
    totalTokens = inputTokens + outputTokens;
  }
  return { inputTokens, outputTokens, totalTokens };
}

type Totals = {
  requests: number;
  attempts: number;
  failedRequests: number;
  unknownUsageRequests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reportedInput: boolean;
  reportedOutput: boolean;
  reportedTotal: boolean;
};

function emptyTotals(): Totals {
  return {
    requests: 0,
    attempts: 0,
    failedRequests: 0,
    unknownUsageRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    reportedInput: false,
    reportedOutput: false,
    reportedTotal: false,
  };
}

export class TaskUsageCollector {
  private readonly totals = emptyTotals();

  constructor(
    readonly taskId: string,
    readonly limits: ModelUsageLimits
  ) {}

  get totalTokens(): number | null {
    if (this.totals.reportedTotal) return this.totals.totalTokens;
    if (this.totals.reportedInput || this.totals.reportedOutput) {
      return this.totals.inputTokens + this.totals.outputTokens;
    }
    return null;
  }

  get exhausted(): boolean {
    return this.exhaustionReason() !== null;
  }

  exhaustionReason(): UsageExhaustionReason | null {
    /* Every actual provider attempt counts, including retries. */
    if (this.totals.attempts >= this.limits.maxRequests) return "requests";
    const tokens = this.totalTokens;
    if (tokens !== null && tokens >= this.limits.maxTokens) return "tokens";
    return null;
  }

  /* Throws before the request leaves the process once the budget is spent. */
  beginCall(): void {
    const reason = this.exhaustionReason();
    if (reason) throw new ModelBudgetExhaustedError(reason, this.taskId);
    this.totals.attempts += 1;
  }

  recordUsage(raw: unknown): TokenUsage {
    const usage = normalizeProviderUsage(raw);
    this.totals.requests += 1;
    if (
      usage.inputTokens === null &&
      usage.outputTokens === null &&
      usage.totalTokens === null
    ) {
      this.totals.unknownUsageRequests += 1;
    }
    if (usage.inputTokens !== null) {
      this.totals.inputTokens += usage.inputTokens;
      this.totals.reportedInput = true;
    }
    if (usage.outputTokens !== null) {
      this.totals.outputTokens += usage.outputTokens;
      this.totals.reportedOutput = true;
    }
    if (usage.totalTokens !== null) {
      this.totals.totalTokens += usage.totalTokens;
      this.totals.reportedTotal = true;
    }
    return usage;
  }

  recordFailure(): void {
    this.totals.failedRequests += 1;
  }

  /* Merge a summary produced by another agent process for the same task. */
  recordRemoteUsage(summary: unknown): boolean {
    const parsed = TaskUsageSummarySchema.safeParse(summary);
    if (!parsed.success) return false;
    const remote = parsed.data;
    this.totals.requests += remote.requests;
    this.totals.attempts += remote.attempts;
    this.totals.failedRequests += remote.failedRequests;
    this.totals.unknownUsageRequests += remote.unknownUsageRequests;
    if (remote.inputTokens !== null) {
      this.totals.inputTokens += remote.inputTokens;
      this.totals.reportedInput = true;
    }
    if (remote.outputTokens !== null) {
      this.totals.outputTokens += remote.outputTokens;
      this.totals.reportedOutput = true;
    }
    if (remote.totalTokens !== null) {
      this.totals.totalTokens += remote.totalTokens;
      this.totals.reportedTotal = true;
    }
    return true;
  }

  remainingLimits(): ModelUsageLimits {
    return {
      maxRequests: Math.max(0, this.limits.maxRequests - this.totals.attempts),
      maxTokens: Math.max(
        1,
        this.limits.maxTokens - (this.totalTokens ?? 0)
      ),
    };
  }

  summary(): TaskUsageSummary {
    return {
      taskId: this.taskId,
      requests: this.totals.requests,
      attempts: this.totals.attempts,
      failedRequests: this.totals.failedRequests,
      unknownUsageRequests: this.totals.unknownUsageRequests,
      inputTokens: this.totals.reportedInput ? this.totals.inputTokens : null,
      outputTokens: this.totals.reportedOutput ? this.totals.outputTokens : null,
      totalTokens: this.totalTokens,
      limits: { ...this.limits },
      exhausted: this.exhausted,
      exhaustionReason: this.exhaustionReason(),
    };
  }
}

const collectors = new Map<string, TaskUsageCollector>();

export function getTaskUsageCollector(
  taskId: string,
  limits: ModelUsageLimits = readUsageLimits()
): TaskUsageCollector {
  const existing = collectors.get(taskId);
  if (existing) return existing;
  const collector = new TaskUsageCollector(taskId, limits);
  collectors.set(taskId, collector);
  return collector;
}

export function peekTaskUsageCollector(
  taskId: string
): TaskUsageCollector | undefined {
  return collectors.get(taskId);
}

export function releaseTaskUsageCollector(taskId: string): void {
  collectors.delete(taskId);
}

export function resetTaskUsageCollectors(): void {
  collectors.clear();
}

export function isUsageLimitValue(value: unknown): value is ModelUsageLimits {
  if (!value || typeof value !== "object") return false;
  const limits = value as Record<string, unknown>;
  return (
    typeof limits.maxRequests === "number" &&
    Number.isInteger(limits.maxRequests) &&
    limits.maxRequests >= 0 &&
    typeof limits.maxTokens === "number" &&
    Number.isInteger(limits.maxTokens) &&
    limits.maxTokens > 0
  );
}
