import assert from "node:assert/strict";
import test from "node:test";
import { runTaskPipeline, type PipelineDependencies } from "./pipeline";
import {
  ModelBudgetExhaustedError,
  TaskUsageCollector,
} from "@/lib/llm/usage";
import { TaskCategorySchema } from "@/lib/types";
import type {
  Agent,
  CoordinationEvent,
  Task,
  TaskCategory,
  TaskOutcome,
} from "@/lib/types";

const CATEGORIES = TaskCategorySchema.options;

function agent(role: Agent["role"], name: string, peerId: string): Agent {
  return {
    name,
    stellarAccount: `G${"A".repeat(55)}`,
    description: `${role} agent`,
    role,
    capabilities: [],
    skills: [],
    axlPeerId: peerId,
    axlEndpoint: "http://localhost:9003",
    pricePerTaskUsdc: 0,
    model: "test-model",
    online: true,
  };
}

const researcher = agent("researcher", "research-alpha", "peer-research");
const sentinel = agent("evaluator", "risk-sentinel", "peer-risk");
const executor = agent("executor", "execution-node", "peer-executor");

type Scenario = {
  category: TaskCategory | string;
  decision: "approved" | "rejected";
  transport: "direct" | "axl";
  analyze?: PipelineDependencies["analyzeToken"];
  score?: PipelineDependencies["scoreRisk"];
  limits?: { maxRequests: number; maxTokens: number };
};

async function run(scenario: Scenario) {
  const task: Task = {
    id: "task-1",
    title: "Scenario task",
    prompt: "Evaluate the configured Testnet payment",
    category: scenario.category as TaskCategory,
    status: "submitted",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    participants: [],
  };

  const events: CoordinationEvent[] = [];
  const calls: string[] = [];
  const usage = new TaskUsageCollector(
    task.id,
    scenario.limits ?? { maxRequests: 8, maxTokens: 20_000 }
  );

  const defaults = {
    analyze: (async () => ({ sentiment: "neutral", volatility24h: "1.2%" })) as PipelineDependencies["analyzeToken"],
    score: (async () => ({
      risk_score: 7,
      decision: scenario.decision,
      rationale: "Scenario decision",
      threshold: 6,
    })) as PipelineDependencies["scoreRisk"],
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
    executeIntent: async () => {
      calls.push("execute_intent");
    },
    axlAvailable: async () => scenario.transport === "axl",
    sendA2A: async (_peerId, skill) => {
      calls.push(skill);
      if (skill === "score_risk") {
        return {
          result: {
            risk_score: 7,
            decision: scenario.decision,
            rationale: "AXL decision",
            threshold: 6,
          },
        };
      }
      return { result: { sentiment: "neutral", volatility24h: "1.2%" } };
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
    usage,
    completion: events.find((event) => event.type === "task.completed"),
    policyEvent: events.find((event) => event.type === "policy.applied"),
  };
}

function outcomeOf(event: CoordinationEvent | undefined): TaskOutcome | undefined {
  const data = event?.data as Record<string, unknown> | undefined;
  return data?.outcome as TaskOutcome | undefined;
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
      return { sentiment: "neutral" };
    },
    score: async (_params, collector) => {
      collector.beginCall();
      collector.recordUsage({ input_tokens: 50, output_tokens: 10 });
      return { risk_score: 7, decision: "approved", rationale: "ok" };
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
      return { sentiment: "neutral" };
    },
    score: async (_params, collector) => {
      collector.beginCall();
      return { risk_score: 7, decision: "approved", rationale: "ok" };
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

  const task: Task = {
    id: "task-1",
    title: "Remote usage",
    prompt: "Collect wallet signals",
    category: "wallet-monitoring",
    status: "submitted",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    participants: [],
  };
  const events: CoordinationEvent[] = [];
  const usage = new TaskUsageCollector("task-1", { maxRequests: 8, maxTokens: 20_000 });

  await runTaskPipeline("task-1", {
    loadTask: () => ({ task }),
    discoverAgents: async () => [researcher, sentinel, executor],
    axlAvailable: async () => true,
    sendA2A: async (_peerId, skill) => {
      if (skill === "score_risk") {
        return {
          result: { risk_score: 7, decision: "approved", rationale: "ok" },
          usage: { ...remoteSummary },
        };
      }
      return { result: { sentiment: "neutral" }, usage: { ...remoteSummary } };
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
  const task: Task = {
    id: "task-2",
    title: "Discovery failure",
    prompt: "Anything long enough",
    category: "research",
    status: "submitted",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    participants: [],
  };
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
