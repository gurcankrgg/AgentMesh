import { randomBytes, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { isTerminal } from "@/lib/tasks/projection";
import type { Task } from "@/lib/types";

export const CANCEL_TOKEN_HEADER = "X-Cancel-Token";

type Run = { token: string; controller: AbortController; signing: boolean };

/**
 * Who may cancel each task, and whether it is still early enough. The token is
 * kept here and never on the task record, which every client can read.
 */
export function createCancellations() {
  const runs = new Map<string, Run>();

  function run(taskId: string): Run {
    let found = runs.get(taskId);
    if (!found) {
      found = { token: randomBytes(32).toString("base64url"), controller: new AbortController(), signing: false };
      runs.set(taskId, found);
    }
    return found;
  }

  return {
    tokenFor: (taskId: string) => run(taskId).token,
    signalFor: (taskId: string) => run(taskId).controller.signal,
    /** Call right before signing. False means the task was cancelled first. */
    beginSigning(taskId: string): boolean {
      const current = run(taskId);
      if (current.controller.signal.aborted) return false;
      current.signing = true;
      return true;
    },
    isOwner(taskId: string, token: string | undefined): boolean {
      const expected = runs.get(taskId)?.token;
      if (!expected || !token) return false;
      const a = Buffer.from(token);
      const b = Buffer.from(expected);
      return a.length === b.length && timingSafeEqual(a, b);
    },
    isSigning: (taskId: string) => runs.get(taskId)?.signing ?? false,
    abort: (taskId: string) => run(taskId).controller.abort(),
  };
}

export type Cancellations = ReturnType<typeof createCancellations>;

/** Handles POST /tasks/:id/cancel. Only the requester may cancel, and only before signing. */
export function createCancelHandler({
  store,
  cancellations,
  onCancelled,
}: {
  store: Map<string, { task: Task }>;
  cancellations: Cancellations;
  onCancelled: (taskId: string) => void;
}): RequestHandler<{ id: string }> {
  return (req, res) => {
    const { id } = req.params;
    const record = store.get(id);
    if (!record) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    if (!cancellations.isOwner(id, req.get(CANCEL_TOKEN_HEADER))) {
      res.status(403).json({ error: "Only the client that submitted this task can cancel it." });
      return;
    }
    const { status } = record.task;
    if (status !== "cancelled") {
      if (isTerminal(status)) {
        res.status(409).json({ error: "The task has already ended." });
        return;
      }
      if (cancellations.isSigning(id) || status === "execution-pending") {
        res.status(409).json({ error: "Settlement has already started. The task will report its outcome." });
        return;
      }
      cancellations.abort(id);
      onCancelled(id);
    }
    res.json({ task: record.task });
  };
}
