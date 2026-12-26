/**
 * Category policy. Read-only categories finish after research and evaluation;
 * settlement stays exclusive to an approved execution request.
 */
import {
  TaskCategorySchema,
  type TaskCategory,
  type TaskOutcome,
  type TaskStage,
} from "@/lib/types";

export type SettlementPolicy = "allowed" | "forbidden";

export type CategoryPolicy = {
  category: TaskCategory | "unknown";
  label: string;
  description: string;
  stages: readonly TaskStage[];
  settlement: SettlementPolicy;
  outcome: Extract<TaskOutcome, "settled" | "read-only">;
  completionSummary: string;
};

const RESEARCH_STAGES: readonly TaskStage[] = ["research", "risk"];
const SETTLEMENT_STAGES: readonly TaskStage[] = ["research", "risk", "settlement"];

const READ_ONLY_SUMMARY =
  "Research and risk findings delivered. Read-only task: no payment was submitted.";

export const CATEGORY_POLICY: Record<TaskCategory, CategoryPolicy> = {
  research: {
    category: "research",
    label: "Research",
    description: "Gather context, then evaluate the findings without settling.",
    stages: RESEARCH_STAGES,
    settlement: "forbidden",
    outcome: "read-only",
    completionSummary: READ_ONLY_SUMMARY,
  },
  "risk-analysis": {
    category: "risk-analysis",
    label: "Risk analysis",
    description: "Research the request and score its risk without settling.",
    stages: RESEARCH_STAGES,
    settlement: "forbidden",
    outcome: "read-only",
    completionSummary: READ_ONLY_SUMMARY,
  },
  "wallet-monitoring": {
    category: "wallet-monitoring",
    label: "Wallet monitoring",
    description: "Collect wallet signals and review them without settling.",
    stages: RESEARCH_STAGES,
    settlement: "forbidden",
    outcome: "read-only",
    completionSummary: READ_ONLY_SUMMARY,
  },
  "execution-request": {
    category: "execution-request",
    label: "Execution request",
    description: "Research, evaluate, and settle only when the evaluator approves.",
    stages: SETTLEMENT_STAGES,
    settlement: "allowed",
    outcome: "settled",
    completionSummary:
      "Approved execution settled on Stellar Testnet with an atomic audit record.",
  },
};

/* Unknown categories fall back to the read-only path so they can never settle. */
export const UNKNOWN_CATEGORY_POLICY: CategoryPolicy = {
  category: "unknown",
  label: "Unrecognised category",
  description:
    "Unknown category: research and evaluation only, settlement is never requested.",
  stages: RESEARCH_STAGES,
  settlement: "forbidden",
  outcome: "read-only",
  completionSummary:
    "Unrecognised task category: research and risk findings delivered without settlement.",
};

export const STAGE_META: Record<
  TaskStage,
  { label: string; description: string }
> = {
  research: {
    label: "Research",
    description: "research-alpha gathers and structures the findings",
  },
  risk: {
    label: "Risk evaluation",
    description: "risk-sentinel scores the findings and decides",
  },
  settlement: {
    label: "Settlement",
    description: "execution-node signs the Testnet payment and audit record",
  },
};

export function resolveCategoryPolicy(
  category: string | null | undefined
): CategoryPolicy {
  const parsed = TaskCategorySchema.safeParse(category);
  return parsed.success ? CATEGORY_POLICY[parsed.data] : UNKNOWN_CATEGORY_POLICY;
}

export function allowsSettlement(
  category: string | null | undefined,
  decision: string | null | undefined
): boolean {
  return (
    resolveCategoryPolicy(category).settlement === "allowed" &&
    decision === "approved"
  );
}

export type TaskStagePlan = {
  policy: CategoryPolicy;
  stages: readonly TaskStage[];
  outcome: TaskOutcome;
  summary: string;
  settlement: SettlementPolicy;
};

export function planTaskStages(
  category: string | null | undefined,
  decision?: "approved" | "rejected" | null
): TaskStagePlan {
  const policy = resolveCategoryPolicy(category);

  if (decision === "rejected") {
    return {
      policy,
      stages: RESEARCH_STAGES,
      outcome: "rejected",
      summary:
        "Risk policy rejected the request. The task ended after evaluation and no payment was submitted.",
      settlement: policy.settlement,
    };
  }

  if (decision === "approved" && policy.settlement === "allowed") {
    return {
      policy,
      stages: SETTLEMENT_STAGES,
      outcome: "settled",
      summary: policy.completionSummary,
      settlement: policy.settlement,
    };
  }

  return {
    policy,
    stages: RESEARCH_STAGES,
    outcome: policy.outcome,
    summary: policy.completionSummary,
    settlement: policy.settlement,
  };
}

export function describeCategoryStages(category: string | null | undefined): {
  stage: TaskStage;
  label: string;
  description: string;
}[] {
  return resolveCategoryPolicy(category).stages.map((stage) => ({
    stage,
    ...STAGE_META[stage],
  }));
}
