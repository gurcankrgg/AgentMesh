import { findConfiguredAgentByPeerId } from "@/lib/stellar/registry";
import type { Agent } from "@/lib/types";

export type EvaluatorRegistryLookup = {
  findConfiguredAgentByPeerId(peerId: string): Promise<Agent | undefined>;
};

export async function isAuthorizedEvaluator(
  fromPeerId: string,
  registry?: EvaluatorRegistryLookup
): Promise<boolean> {
  try {
    if (!fromPeerId) return false;
    const agent = registry
      ? await registry.findConfiguredAgentByPeerId(fromPeerId)
      : await findConfiguredAgentByPeerId(fromPeerId);
    console.log(
      `[auth] peer ${fromPeerId.slice(0, 12)}… → ${agent?.name ?? "none"} role=${agent?.role ?? "none"}`
    );
    return agent?.role === "evaluator";
  } catch (error) {
    console.error(
      "[auth] Stellar registry lookup failed:",
      error instanceof Error ? error.message : error
    );
    return false;
  }
}
