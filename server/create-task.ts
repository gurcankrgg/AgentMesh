import type { RequestHandler } from "express";
import { nanoid } from "nanoid";
import {
  TaskCreateInputSchema,
  type CoordinationEvent,
  type ExecutionResult,
  type PaymentIntentBinding,
  type Task,
  type TaskCreateInput,
} from "@/lib/types";
import { PaymentIntentError } from "@/lib/payments/intent";

export type TaskRecord = {
  task: Task;
  events: CoordinationEvent[];
  execution: ExecutionResult | null;
};

type Reservation = { task: Task; fingerprint: string };

type CreateTaskOptions = {
  store: Map<string, TaskRecord>;
  isConfigured: () => boolean;
  canAccept?: () => boolean;
  launch: (task: Task) => void;
  bindPaymentIntent?: (input: TaskCreateInput) => PaymentIntentBinding | undefined;
  /** Secret returned only to the submitter; needed to cancel the task. */
  cancelTokenFor?: (taskId: string) => string;
};

// Visible ASCII without spaces, so repeated headers joined by ", " are rejected.
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;

/**
 * Binds the Idempotency-Key to the task payload and the reviewed payment
 * intent. Ignores JSON key order, unknown fields, and surrounding whitespace.
 */
function fingerprint({
  title,
  prompt,
  category,
  intentId,
  intentDigest,
}: TaskCreateInput): string {
  return JSON.stringify([
    title.trim(),
    prompt.trim(),
    category,
    intentId ?? null,
    intentDigest ?? null,
  ]);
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
  bindPaymentIntent,
  cancelTokenFor,
}: CreateTaskOptions): RequestHandler {
  const reservations = new Map<string, Reservation>();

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

    const reservation = key === undefined ? undefined : reservations.get(key);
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

    let paymentIntent: PaymentIntentBinding | undefined;
    if (bindPaymentIntent) {
      try {
        paymentIntent = bindPaymentIntent(input);
      } catch (error) {
        if (error instanceof PaymentIntentError) {
          res.status(error.status).json({ error: error.code, message: error.message });
          return;
        }
        throw error;
      }
    }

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
      ...(paymentIntent ? { paymentIntent } : {}),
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
    });
    if (key !== undefined) reservations.set(key, { task, fingerprint: payload });

    res.status(201).json({ task, cancelToken: cancelTokenFor?.(id) });
    launch(task);
  };
}
