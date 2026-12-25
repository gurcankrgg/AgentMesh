/**
 * Client-side history merging. Pages arrive from separate requests, so a task
 * can appear in more than one page and older pages must survive a refresh.
 */
import type { Task } from "@/lib/types";
import { compareTasksForHistory } from "./query";

export function mergeTaskPages(existing: Task[], incoming: Task[]): Task[] {
  const byId = new Map<string, Task>();
  for (const task of existing) byId.set(task.id, task);
  for (const task of incoming) {
    const current = byId.get(task.id);
    /* An out-of-order response must not roll a row back to an older revision. */
    if (current && (task.revision ?? 0) < (current.revision ?? 0)) continue;
    byId.set(task.id, task);
  }
  return [...byId.values()].sort(compareTasksForHistory);
}

/**
 * Fresh first-page results replace the tasks they contain, add tasks that
 * appeared since the last poll, and leave older pages untouched.
 */
export function reconcileFirstPage(existing: Task[], firstPage: Task[]): Task[] {
  return mergeTaskPages(existing, firstPage);
}

export function taskFilterKey(query: {
  status?: string | null;
  category?: string | null;
}): string {
  return `${query.status ?? "all"}|${query.category ?? "all"}`;
}
