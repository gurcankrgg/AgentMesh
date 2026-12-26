import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAX_REQUESTS_PER_TASK,
  DEFAULT_MAX_TOKENS_PER_TASK,
  ModelBudgetExhaustedError,
  TaskUsageCollector,
  getTaskUsageCollector,
  isUsageLimitValue,
  normalizeProviderUsage,
  readUsageLimits,
  releaseTaskUsageCollector,
  resetTaskUsageCollectors,
} from "./usage";
import { callClaude } from "./claude";

const LIMITS = { maxRequests: 8, maxTokens: 20_000 };

test("Groq usage payloads map onto token counters", () => {
  assert.deepEqual(
    normalizeProviderUsage({
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
    }),
    { inputTokens: 120, outputTokens: 30, totalTokens: 150 }
  );
});

test("Anthropic usage payloads derive the total when it is absent", () => {
  assert.deepEqual(normalizeProviderUsage({ input_tokens: 40, output_tokens: 10 }), {
    inputTokens: 40,
    outputTokens: 10,
    totalTokens: 50,
  });
});

test("missing counters stay unknown instead of becoming zero", () => {
  const collector = new TaskUsageCollector("task-missing", LIMITS);
  collector.beginCall();
  collector.recordUsage(undefined);

  const summary = collector.summary();
  assert.equal(summary.requests, 1);
  assert.equal(summary.unknownUsageRequests, 1);
  assert.equal(summary.inputTokens, null);
  assert.equal(summary.outputTokens, null);
  assert.equal(summary.totalTokens, null);
  assert.equal(summary.exhausted, false);
});

test("a reported zero is preserved and differs from an unknown counter", () => {
  const collector = new TaskUsageCollector("task-zero", LIMITS);
  collector.beginCall();
  collector.recordUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });

  const summary = collector.summary();
  assert.equal(summary.unknownUsageRequests, 0);
  assert.equal(summary.inputTokens, 0);
  assert.equal(summary.outputTokens, 0);
  assert.equal(summary.totalTokens, 0);
});

test("usage from research and evaluation accumulates on one collector", () => {
  const collector = new TaskUsageCollector("task-shared", LIMITS);
  collector.beginCall();
  collector.recordUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
  collector.beginCall();
  collector.recordUsage({ input_tokens: 50, output_tokens: 10 });

  const summary = collector.summary();
  assert.equal(summary.requests, 2);
  assert.equal(summary.attempts, 2);
  assert.equal(summary.inputTokens, 150);
  assert.equal(summary.outputTokens, 30);
  assert.equal(summary.totalTokens, 180);
});

test("the request limit stops further calls", () => {
  const collector = new TaskUsageCollector("task-requests", {
    maxRequests: 1,
    maxTokens: 10_000,
  });
  collector.beginCall();
  collector.recordUsage({ total_tokens: 5 });

  assert.throws(
    () => collector.beginCall(),
    (error: unknown) =>
      error instanceof ModelBudgetExhaustedError && error.reason === "requests"
  );
  assert.equal(collector.summary().exhausted, true);
  assert.equal(collector.summary().exhaustionReason, "requests");
});

test("the token limit stops further calls", () => {
  const collector = new TaskUsageCollector("task-tokens", {
    maxRequests: 5,
    maxTokens: 100,
  });
  collector.beginCall();
  collector.recordUsage({ total_tokens: 100 });

  assert.throws(
    () => collector.beginCall(),
    (error: unknown) =>
      error instanceof ModelBudgetExhaustedError && error.reason === "tokens"
  );
});

test("an exhausted budget is refused before a second stage runs", async () => {
  const collector = new TaskUsageCollector("task-second-stage", {
    maxRequests: 1,
    maxTokens: 10_000,
  });
  collector.beginCall();
  collector.recordUsage({ total_tokens: 25 });

  await assert.rejects(
    callClaude("system", [{ role: "user", content: "second stage" }], 16, {
      usage: collector,
    }),
    ModelBudgetExhaustedError
  );
  assert.equal(collector.summary().requests, 1);
});

test("concurrent tasks keep separate budgets", () => {
  resetTaskUsageCollectors();
  const limits = { maxRequests: 2, maxTokens: 1_000 };
  const first = getTaskUsageCollector("task-a", limits);
  const second = getTaskUsageCollector("task-b", limits);

  first.beginCall();
  first.recordUsage({ total_tokens: 900 });
  second.beginCall();
  second.recordUsage({ total_tokens: 10 });

  assert.equal(getTaskUsageCollector("task-a", limits), first);
  assert.equal(first.summary().totalTokens, 900);
  assert.equal(second.summary().totalTokens, 10);
  assert.equal(first.summary().exhausted, false);

  first.beginCall();
  first.recordUsage({ total_tokens: 200 });
  assert.equal(first.summary().exhausted, true);
  assert.equal(second.summary().exhausted, false);

  releaseTaskUsageCollector("task-a");
  releaseTaskUsageCollector("task-b");
  resetTaskUsageCollectors();
});

test("remote summaries merge into the task collector", () => {
  const collector = new TaskUsageCollector("task-remote", LIMITS);
  const remote = new TaskUsageCollector("task-remote", LIMITS);
  remote.beginCall();
  remote.recordUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });

  assert.equal(collector.recordRemoteUsage(remote.summary()), true);
  assert.equal(collector.recordRemoteUsage({ nonsense: true }), false);

  const summary = collector.summary();
  assert.equal(summary.requests, 1);
  assert.equal(summary.totalTokens, 15);
});

test("remaining limits shrink with usage and never go negative", () => {
  const collector = new TaskUsageCollector("task-remaining", {
    maxRequests: 3,
    maxTokens: 100,
  });
  collector.beginCall();
  collector.recordUsage({ total_tokens: 60 });

  assert.deepEqual(collector.remainingLimits(), { maxRequests: 2, maxTokens: 40 });

  const spent = new TaskUsageCollector("task-spent", { maxRequests: 1, maxTokens: 10 });
  spent.beginCall();
  spent.recordUsage({ total_tokens: 10 });
  assert.deepEqual(spent.remainingLimits(), { maxRequests: 0, maxTokens: 1 });
});

test("reports carry counts only, never prompts or credentials", () => {
  const prompt = "transfer 5 XLM to GABCDEF for the treasury";
  const apiKey = "gsk_super_secret_key";
  const collector = new TaskUsageCollector("task-redaction", LIMITS);
  collector.beginCall();
  collector.recordUsage({ prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 });
  collector.beginCall();
  collector.recordFailure();

  const report = JSON.stringify(collector.summary());
  assert.ok(!report.includes(prompt));
  assert.ok(!report.includes(apiKey));
  assert.ok(!report.toLowerCase().includes("authorization"));
  assert.deepEqual(Object.keys(collector.summary()).sort(), [
    "attempts",
    "exhausted",
    "exhaustionReason",
    "failedRequests",
    "inputTokens",
    "limits",
    "outputTokens",
    "requests",
    "taskId",
    "totalTokens",
    "unknownUsageRequests",
  ]);
});

test("limits come from the environment with safe defaults", () => {
  assert.deepEqual(readUsageLimits({}), {
    maxRequests: DEFAULT_MAX_REQUESTS_PER_TASK,
    maxTokens: DEFAULT_MAX_TOKENS_PER_TASK,
  });
  assert.deepEqual(
    readUsageLimits({
      LLM_MAX_REQUESTS_PER_TASK: "3",
      LLM_MAX_TOKENS_PER_TASK: "1500",
    }),
    { maxRequests: 3, maxTokens: 1500 }
  );
  assert.deepEqual(
    readUsageLimits({
      LLM_MAX_REQUESTS_PER_TASK: "0",
      LLM_MAX_TOKENS_PER_TASK: "not-a-number",
    }),
    { maxRequests: DEFAULT_MAX_REQUESTS_PER_TASK, maxTokens: DEFAULT_MAX_TOKENS_PER_TASK }
  );
});

test("remote budget values are validated before they are trusted", () => {
  assert.equal(isUsageLimitValue({ maxRequests: 0, maxTokens: 100 }), true);
  assert.equal(isUsageLimitValue({ maxRequests: 2, maxTokens: 0 }), false);
  assert.equal(isUsageLimitValue({ maxRequests: 1.5, maxTokens: 10 }), false);
  assert.equal(isUsageLimitValue(null), false);
});
