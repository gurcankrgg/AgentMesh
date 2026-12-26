/**
 * risk-sentinel skills:
 *   score_risk      — evaluates research findings and returns a 0–10 score
 *   decide_go_no_go — explicit approval decision
 */
import { callClaude } from "@/lib/llm/claude";
import { ModelBudgetExhaustedError } from "@/lib/llm/usage";
import {
  failedEvaluation,
  parseRiskResponse,
  RISK_THRESHOLD,
  type RiskEvaluation,
} from "@/lib/risk/policy";

const SYSTEM = `You are risk-sentinel, a Stellar Testnet risk evaluation AI agent in the AgentMesh network.
Your role is to score opportunities and make explicit go/no-go decisions.
Respond ONLY with valid JSON — no markdown.`;

export type RiskModelCaller = typeof callClaude;

export async function scoreRisk(
  params: Record<string, unknown>,
  callModel: RiskModelCaller = callClaude,
  signal?: AbortSignal
): Promise<RiskEvaluation> {
  const findings = params.findings as Record<string, unknown> | undefined;
  const prompt = findings
    ? `Token: ${findings.token}, Pair: ${findings.pair}, Sentiment: ${findings.sentiment}, Volatility: ${findings.volatility24h}, Liquidity: ${findings.liquidity}`
    : JSON.stringify(params);

  let text: string;
  try {
    text = await callModel(SYSTEM, [
      {
        role: "user",
        content: `Evaluate this opportunity: ${prompt}

Risk policy: approve if score ≥ ${RISK_THRESHOLD}/10.

Return JSON:
- risk_score: number 0-10
- decision: "approved" | "rejected", consistent with the policy above
- rationale: one-sentence explanation
- factors: array of 3-4 risk factor strings`,
      },
    ], 512, { signal });
  } catch (error) {
    /* A spent budget is a caller decision, not a provider failure. */
    if (error instanceof ModelBudgetExhaustedError) throw error;
    // Provider error bodies can echo raw output, so only the reason code survives.
    if (!signal?.aborted) console.error("[risk-sentinel] LLM provider request failed");
    return failedEvaluation("provider_error");
  }

  return parseRiskResponse(text);
}

export async function decideGoNoGo(params: Record<string, unknown>): Promise<{
  decision: "go" | "no-go";
  reason: string;
}> {
  const approved = params.approved === true;
  return {
    decision: approved ? "go" : "no-go",
    reason: (params.rationale as string) ?? "Risk score threshold check.",
  };
}
