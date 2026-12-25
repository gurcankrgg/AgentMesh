import assert from "node:assert/strict";
import test from "node:test";
import { runTaskPipeline, type PipelineDependencies } from "./pipeline";
import {
  ModelBudgetExhaustedError,
  TaskUsageCollector,
} from "@/lib/llm/usage";
import { LlmProviderError } from "@/lib/llm/retryPolicy";
import { parseRiskResponse } from "@/lib/risk/policy";
import { TaskCategorySchema } from "@/lib/types";
import type {
  Agent,
  AgentCapability,
  CoordinationEvent,
  Task,
  TaskCategory,
  TaskOutcome,
} from "@/lib/types";

const CATEGORIES = TaskCategorySchema.options;

const RESEARCH = {
  token: "XLM",
  pair: "XLM/USDC",
  liquidity: "deep",
  volatility24h: "1.2%",
  sentiment: "neutral",
  summary: "Liquidity is steady and volume is average for the week.",
  findings: ["Order book depth is stable", "No unusual wallet activity"],
};

const SCORED = {
  risk_score: 7,
  rationale: "Scenario decision",
  factors: ["steady liquidity"],
};

/* A rejecting evaluation must also score below the fixed threshold. */
function scored(decision: "approved" | "rejected") {
  return { ...SCORED, risk_score: decision === "approved" ? 7 : 2, decision, threshold: 6 };
}

function agent(
  role: Agent["role"],
  name: string,
  peerId: string,
  capabilities: AgentCapability[]
): Agent {
  return {
    name,
    stellarAccount: `G${"A".repeat(55)}`,
    description: `${role} agent`,
    role,
    capabilities,
    skills: [],
    axlPeerId: peerId,
    axlEndpoint: "http://localhost:9003",
    pricePerTaskUsdc: 0,
    model: "test-model",
    online: true,
  };
}

const researcher = agent("researcher", "research-alpha", "peer-research", ["research"]);
const sentinel = agent("evaluator", "risk-sentinel", "peer-risk", ["risk"]);
const executor = agent("executor", "execution-node", "peer-executor", ["execution"]);

type Scenario = {
  category: TaskCategory | string;
  decision: "approved" | "rejected";
  transport: "direct" | "axl";
  analyze?: PipelineDependencies["analyzeToken"];
  score?: PipelineDependencies["scoreRisk"];
  limits?: { maxRequests: number; maxTokens: number };
};

function makeTask(scenario: Pick<Scenario, "category">, title = "Scenario task"): Task {
  return {
    id: "task-1",
    title,
    prompt: "Evaluate the configured Testnet payment",
    category: scenario.category as TaskCategory,
    status: "submitted",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    participants: [],
  };
}

async function run(scenario: Scenario) {
  const task = makeTask(scenario);

  const events: CoordinationEvent[] = [];
  const calls: string[] = [];
  const settlements: Record<string, unknown>[] = [];
  const usage = new TaskUsageCollector(
    task.id,
    scenario.limits ?? { maxRequests: 8, maxTokens: 20_000 }
  );

  const defaults = {
    analyze: (async () => ({ ...RESEARCH })) as PipelineDependencies["analyzeToken"],
    score: (async () => scored(scenario.decision)) as PipelineDependencies["scoreRisk"],
  };

  const deps: Partial<PipelineDependencies> = {
    loadTask: () => ({ task }),
    discoverAgents: async () => [researcher, sentinel, executor],
    analyzeToken: async (params, collector) => {
      calls.push("analyze_token");
      return (scenario.analyze ?? defaults.analyze)(params, collector);
    },
    scoreRisk: async (params, collector) => {
      calls.push("score_risk");
      return (scenario.score ?? defaults.score)(params, collector);
    },
    executeIntent: async (params) => {
      calls.push("execute_intent");
      settlements.push(params);
    },
    axlAvailable: async () => scenario.transport === "axl",
    sendA2A: async (_peerId, skill) => {
      calls.push(skill);
      if (skill === "score_risk") {
        return { result: scored(scenario.decision) };
      }
      return { result: { ...RESEARCH } };
    },
    usageFor: () => usage,
    emit: (event) => {
      events.push({
        ...event,
        id: `event-${events.length}`,
        timestamp: "2026-12-01T00:00:00.000Z",
      } as CoordinationEvent);
    },
  };

  await runTaskPipeline(task.id, deps);

  return {
    events,
    calls,
    settlements,
    usage,
    completion: events.find((event) => event.type === "task.completed"),
    policyEvent: events.find((event) => event.type === "policy.applied"),
  };
}

function outcomeOf(event: CoordinationEvent | undefined): TaskOutcome | undefined {
  const data = event?.data as Record<string, unknown> | undefined;
  return data?.outcome as TaskOutcome | undefined;
}

function summaryOf(event: CoordinationEvent | undefined): string {
  const data = event?.data as Record<string, unknown> | undefined;
  return String(data?.summary ?? "");
}

for (const transport of ["direct", "axl"] as const) {
  for (const category of CATEGORIES) {
    for (const decision of ["approved", "rejected"] as const) {
      test(`${transport} ${category} with a ${decision} decision`, async () => {
        const result = await run({ category, decision, transport });

        assert.deepEqual(result.calls.slice(0, 2), ["analyze_token", "score_risk"]);
        assert.equal(result.policyEvent?.type, "policy.applied");

        const settlementRuns = result.calls.includes("execute_intent");
        const maySettle = category === "execution-request" && decision === "approved";

        assert.equal(settlementRuns, maySettle);
        if (maySettle) {
          assert.equal(result.calls.filter((call) => call === "execute_intent").length, 1);
        } else {
          assert.equal(result.completion?.type, "task.completed");
          assert.equal(
            outcomeOf(result.completion),
            decision === "rejected" ? "rejected" : "read-only"
          );
        }

        const settlementEvents = result.events.filter(
          (event) => event.type === "execution.requested"
        );
        assert.equal(settlementEvents.length, 0);
      });
    }
  }
}

test("an unknown category never settles even when the evaluator approves", async () => {
  const result = await run({
    category: "settlement-request",
    decision: "approved",
    transport: "direct",
  });

  assert.ok(result.calls.includes("analyze_token"));
  assert.ok(result.calls.includes("score_risk"));
  assert.ok(!result.calls.includes("execute_intent"));
  assert.equal(outcomeOf(result.completion), "read-only");
});

test("a read-only task reports the stages it ran and a non-payment outcome", async () => {
  const result = await run({
    category: "wallet-monitoring",
    decision: "approved",
    transport: "direct",
  });

  const data = result.completion?.data as Record<string, unknown>;
  assert.deepEqual(data.stages, ["research", "risk"]);
  assert.equal(data.settlement, "not-required");
  assert.match(String(data.summary), /no payment/i);
});

test("a rejected execution request skips settlement", async () => {
  const result = await run({
    category: "execution-request",
    decision: "rejected",
    transport: "axl",
  });

  assert.ok(!result.calls.includes("execute_intent"));
  assert.equal(outcomeOf(result.completion), "rejected");
});

test("usage is reported after research and after evaluation", async () => {
  const result = await run({
    category: "research",
    decision: "approved",
    transport: "direct",
    analyze: async (_params, collector) => {
      collector.beginCall();
      collector.recordUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
      return { ...RESEARCH };
    },
    score: async (_params, collector) => {
      collector.beginCall();
      collector.recordUsage({ input_tokens: 50, output_tokens: 10 });
      return scored("approved");
    },
  });

  const usageEvents = result.events.filter((event) => event.type === "usage.recorded");
  assert.equal(usageEvents.length, 2);
  assert.deepEqual(
    (usageEvents[1].data as Record<string, unknown>).requests,
    2
  );
  assert.equal(result.usage.summary().totalTokens, 180);
  assert.equal(result.usage.summary().unknownUsageRequests, 0);
});

test("a task that exhausts its budget stops before the second stage", async () => {
  const result = await run({
    category: "execution-request",
    decision: "approved",
    transport: "direct",
    limits: { maxRequests: 1, maxTokens: 20_000 },
    analyze: async (_params, collector) => {
      collector.beginCall();
      collector.recordUsage({ total_tokens: 120 });
      return { ...RESEARCH };
    },
    score: async (_params, collector) => {
      collector.beginCall();
      return scored("approved");
    },
  });

  /* The risk stage is reached, but its model call is refused by the budget. */
  assert.deepEqual(result.calls, ["analyze_token", "score_risk"]);
  assert.ok(!result.calls.includes("execute_intent"));

  const summary = result.usage.summary();
  assert.equal(summary.requests, 1);
  assert.equal(summary.attempts, 1);
  assert.equal(summary.exhaustionReason, "requests");

  const exhausted = result.events.find((event) => event.type === "usage.exhausted");
  assert.ok(exhausted);
  assert.equal((exhausted?.data as Record<string, unknown>).stage, "risk");
  assert.equal(outcomeOf(result.completion), "failed");
});

test("a budget error raised by the provider guard is reported, not swallowed", async () => {
  const result = await run({
    category: "risk-analysis",
    decision: "approved",
    transport: "direct",
    analyze: async (_params, collector) => {
      throw new ModelBudgetExhaustedError("tokens", collector.taskId);
    },
  });

  assert.deepEqual(result.calls, ["analyze_token"]);
  const exhausted = result.events.find((event) => event.type === "usage.exhausted");
  assert.equal((exhausted?.data as Record<string, unknown>).stage, "research");
  assert.equal(outcomeOf(result.completion), "failed");
});

test("remote AXL usage summaries are merged into the task budget", async () => {
  const remoteSummary = {
    taskId: "task-1",
    requests: 1,
    attempts: 1,
    failedRequests: 0,
    unknownUsageRequests: 0,
    inputTokens: 30,
    outputTokens: 10,
    totalTokens: 40,
    limits: { maxRequests: 8, maxTokens: 20_000 },
    exhausted: false,
    exhaustionReason: null,
  };

  const task = makeTask({ category: "wallet-monitoring" }, "Remote usage");
  const events: CoordinationEvent[] = [];
  const usage = new TaskUsageCollector("task-1", { maxRequests: 8, maxTokens: 20_000 });

  await runTaskPipeline("task-1", {
    loadTask: () => ({ task }),
    discoverAgents: async () => [researcher, sentinel, executor],
    axlAvailable: async () => true,
    sendA2A: async (_peerId, skill) => {
      if (skill === "score_risk") {
        return {
          result: scored("approved"),
          usage: { ...remoteSummary },
        };
      }
      return { result: { ...RESEARCH }, usage: { ...remoteSummary } };
    },
    usageFor: () => usage,
    emit: (event) => {
      events.push({
        ...event,
        id: `event-${events.length}`,
        timestamp: "2026-12-01T00:00:00.000Z",
      } as CoordinationEvent);
    },
  });

  const summary = usage.summary();
  assert.equal(summary.requests, 2);
  assert.equal(summary.totalTokens, 80);
  assert.equal(events.filter((event) => event.type === "usage.recorded").length, 2);
});

test("discovery failures end the task without calling a model", async () => {
  const task = makeTask({ category: "research" }, "Discovery failure");
  const events: CoordinationEvent[] = [];
  const calls: string[] = [];

  await runTaskPipeline("task-2", {
    loadTask: () => ({ task }),
    discoverAgents: async () => [researcher],
    usageFor: () => new TaskUsageCollector("task-2", { maxRequests: 8, maxTokens: 20_000 }),
    analyzeToken: async () => {
      calls.push("analyze_token");
      return {};
    },
    emit: (event) => {
      events.push({
        ...event,
        id: `event-${events.length}`,
        timestamp: "2026-12-01T00:00:00.000Z",
      } as CoordinationEvent);
    },
  });

  assert.deepEqual(calls, []);
  assert.ok(events.some((event) => event.type === "execution.failed"));
});

/* ── Fail-closed risk policy ───────────────────────────────────────────────
 * The executor is a fake, so a settlement would be visible as a recorded call.
 * Every rejected evaluation must leave that list empty.
 */
function assertNoSettlement(result: Awaited<ReturnType<typeof run>>) {
  assert.deepEqual(result.settlements, []);
  assert.ok(!result.calls.includes("execute_intent"));
  assert.equal(
    result.events.filter((event) => event.type === "execution.requested").length,
    0
  );
  assert.notEqual(outcomeOf(result.completion), "settled");
  assert.equal(result.completion?.type, "task.completed");
}

test("an execution request with malformed model JSON is never settled", async () => {
  const result = await run({
    category: "execution-request",
    decision: "approved",
    transport: "direct",
    score: async () => parseRiskResponse('{"risk_score": 7, "decision":'),
  });

  assertNoSettlement(result);
  assert.equal(outcomeOf(result.completion), "failed");
  assert.match(summaryOf(result.completion), /invalid_json/);
});

test("a contradictory model decision is never settled", async () => {
  const result = await run({
    category: "execution-request",
    decision: "approved",
    transport: "direct",
    /* A high score with a rejecting decision: the model contradicts itself. */
    score: async () =>
      parseRiskResponse(
        JSON.stringify({
          risk_score: 9,
          decision: "rejected",
          rationale: "Looks risky",
          factors: ["thin liquidity"],
        })
      ),
  });

  assertNoSettlement(result);
  assert.equal(outcomeOf(result.completion), "failed");
  assert.match(summaryOf(result.completion), /conflicting_decision/);
});

test("exhausted provider retries are never settled", async () => {
  const result = await run({
    category: "execution-request",
    decision: "approved",
    transport: "direct",
    score: async () => {
      throw new LlmProviderError("Groq", "provider", 503);
    },
  });

  assertNoSettlement(result);
  assert.equal(outcomeOf(result.completion), "failed");
  /* The provider message is not echoed; only a fixed reason code is used. */
  assert.match(summaryOf(result.completion), /evaluator_unavailable/);
});

test("a valid approval still settles exactly once through the fake executor", async () => {
  const result = await run({
    category: "execution-request",
    decision: "approved",
    transport: "direct",
  });

  assert.equal(result.settlements.length, 1);
  assert.equal(result.settlements[0].risk_score, 7);
  assert.equal(result.settlements[0].approved, true);
});
