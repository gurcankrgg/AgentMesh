import type { SettlementRequest, SettlementResult } from "@/lib/stellar/client";
import type { PaymentIntentBinding } from "@/lib/types";
import {
  assertPaymentConfigMatches,
  PaymentIntentError,
  type PaymentConfig,
} from "./intent";

export interface PaymentExecutor {
  settleAndRecordAudit(request: SettlementRequest): Promise<SettlementResult>;
}

export type ReviewedPaymentExecution = {
  taskId: string;
  intent: PaymentIntentBinding;
  participants: string[];
  riskScore?: number;
  riskDecision: "approved" | "rejected";
  outcome: string;
  currentConfig?: PaymentConfig;
  shouldSubmit?: () => boolean;
  onSubmissionStarted?: (txHash: string) => void;
};

export async function executeReviewedPayment(
  input: ReviewedPaymentExecution,
  executor: PaymentExecutor
): Promise<SettlementResult> {
  if (input.riskDecision !== "approved") {
    throw new PaymentIntentError(
      "risk_not_approved",
      "Risk policy did not approve this payment.",
      403
    );
  }
  if (input.currentConfig) {
    assertPaymentConfigMatches(
      input.intent,
      input.currentConfig,
      "Payment settings changed after this preview was confirmed. Execution was stopped."
    );
  }

  return executor.settleAndRecordAudit({
    taskId: input.taskId,
    destination: input.intent.destination,
    amountXlm: input.intent.amountXlm,
    participants: input.participants,
    riskScore: input.riskScore,
    riskDecision: "approved",
    outcome: input.outcome,
    shouldSubmit: input.shouldSubmit,
    onSubmissionStarted: input.onSubmissionStarted,
  });
}
