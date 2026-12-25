import type { Request, RequestHandler, Response } from "express";
import { nanoid } from "nanoid";
import {
  TaskCreateInputSchema,
  type CoordinationEvent,
  type ExecutionResult,
  type Task,
  type TaskCreateInput,
} from "@/lib/types";

export type TaskRecord = {
  task: Task;
  events: CoordinationEvent[];
  execution: ExecutionResult | null;
  ownerSessionId?: string;
};

type Reservation = { task: Task; fingerprint: string };

type CreateTaskOptions = {
  store: Map<string, TaskRecord>;
  isConfigured: () => boolean;
  canAccept?: () => boolean;
  launch: (task: Task) => void;
  /** Secret returned only to the submitter; needed to cancel the task. */
  cancelTokenFor?: (taskId: string) => string;
  /** Session that already owns the request, if any; never creates one. */
  ownerKey?: (req: Request) => string | undefined;
  /** Session for a task that passes admission checks; may create one. */
  ownerFor?: (req: Request, res: Response) => string;
};

// Visible ASCII without spaces, so repeated headers joined by ", " are rejected.
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;

/** Ignores JSON key order, unknown fields, and surrounding whitespace. */
function fingerprint({ title, prompt, category }: TaskCreateInput): string {
  return JSON.stringify([title.trim(), prompt.trim(), category]);
}

/**
 * Handles POST /tasks. Reservations live as long as the tasks they
 * reference: neither is evicted, and both clear when the process restarts.
 */
export function createTaskHandler({
  store,
  isConfigured,
  canAccept,
  launch,
  cancelTokenFor,
  ownerKey,
  ownerFor,
}: CreateTaskOptions): RequestHandler {
  const reservations = new Map<string, Reservation>();
  // The key is bound to the session that first used it, so a retry without the
  // original session cookie cannot create another task or launch a payment.
  const reservationOwners = new Map<string, string>();
  const hasSessions = Boolean(ownerKey || ownerFor);

  // Keep this handler synchronous. An await between the reservation lookup and
  // the reservation itself would let concurrent retries launch twice.
  return (req, res) => {
    const key = req.get("Idempotency-Key");
    if (key !== undefined && !IDEMPOTENCY_KEY.test(key)) {
      res.status(400).json({
        error: "Idempotency-Key must be 1 to 255 visible ASCII characters without spaces.",
        code: "invalid_idempotency_key",
      });
      return;
    }

    const parsed = TaskCreateInputSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_input", issues: parsed.error.issues });
      return;
    }
    const input = parsed.data;
    const payload = fingerprint(input);
    const reservationKey = (owner: string) => `${owner}\u0000${key}`;
    const existingOwner = hasSessions ? ownerKey?.(req) : "";

    if (key !== undefined) {
      const reservedOwner = reservationOwners.get(key);
      if (reservedOwner !== undefined) {
        if (
          hasSessions &&
          (existingOwner === undefined || reservedOwner !== existingOwner)
        ) {
          // The key is already bound to another session (for example a lost
          // first response before Set-Cookie arrived). Reject without launching.
          res.status(409).json({
            error: "This Idempotency-Key was already used. Use a new key.",
            code: "idempotency_conflict",
          });
          return;
        }
        const reservation = reservations.get(reservationKey(existingOwner ?? ""));
        if (reservation) {
          if (reservation.fingerprint !== payload) {
            res.status(409).json({
              error: "This Idempotency-Key was already used for a different task. Use a new key.",
              code: "idempotency_conflict",
            });
            return;
          }
          res.status(200).json({
            task: reservation.task,
            cancelToken: cancelTokenFor?.(reservation.task.id),
          });
          return;
        }
      }
    }

    if (canAccept && !canAccept()) {
      res.set("Retry-After", "5").status(429).json({ error: "queue_full" });
      return;
    }
    if (!isConfigured()) {
      res.status(503).json({
        error: "Set GROQ_API_KEY or ANTHROPIC_API_KEY on the AgentMesh backend and restart it.",
      });
      return;
    }

    const owner = ownerFor ? ownerFor(req, res) : (ownerKey?.(req) ?? "");
    const id = nanoid(8);
    const now = new Date().toISOString();
    const task: Task = {
      id,
      title: input.title,
      prompt: input.prompt,
      category: input.category,
      status: "submitted",
      createdAt: now,
      updatedAt: now,
      revision: 1,
      participants: [],
    };
    store.set(id, {
      task,
      events: [
        {
          id: `${id}-init`,
          taskId: id,
          type: "task.submitted",
          timestamp: now,
          layer: "system",
          payloadPreview: `New ${input.category} task accepted`,
        },
      ],
      execution: null,
      ...(owner ? { ownerSessionId: owner } : {}),
    });
    if (key !== undefined) {
      reservations.set(reservationKey(owner), { task, fingerprint: payload });
      reservationOwners.set(key, owner);
    }

    res.status(201).json({ task, cancelToken: cancelTokenFor?.(id) });
    launch(task);
  };
}
