/**
 * Task lifecycle helpers shared by the Express workflow and the Next.js store.
 */
import {
  TaskUsageSummarySchema,
  type Task,
  type TaskOutcome,
  type TaskStage,
  type TaskUsageSummary,
} from "@/lib/types";

export function readStages(value: unknown): TaskStage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const stages = value.filter(
    (stage): stage is TaskStage =>
      stage === "research" || stage === "risk" || stage === "settlement"
  );
  return stages.length > 0 ? stages : undefined;
}

export function readOutcome(value: unknown): TaskOutcome | undefined {
  return value === "settled" ||
    value === "read-only" ||
    value === "rejected" ||
    value === "failed"
    ? value
    : undefined;
}

export function readUsageSummary(value: unknown): TaskUsageSummary | undefined {
  const parsed = TaskUsageSummarySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/* Events without an outcome come from the settlement path, so they stay complete. */
export function taskStatusForOutcome(
  outcome: TaskOutcome | undefined
): Task["status"] {
  switch (outcome) {
    case "settled":
      return "execution-complete";
    case "read-only":
      return "completed";
    case "rejected":
    case "failed":
      return "failed";
    default:
      return "execution-complete";
  }
}
