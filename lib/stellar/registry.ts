import { Horizon, StrKey } from "@stellar/stellar-sdk";
import { MOCK_AGENTS } from "@/lib/mock/seed";
import { configuredAgentAccounts, STELLAR_TESTNET } from "./config";
import { parseAgentAccount } from "./agent-profile";
import type { Agent } from "@/lib/types";

const server = new Horizon.Server(STELLAR_TESTNET.horizonUrl);

export async function discoverAgents(): Promise<Agent[]> {
  const accounts = configuredAgentAccounts();
  if (accounts.length === 0) {
    console.warn("[Stellar] STELLAR_AGENT_ACCOUNTS is not set — using testnet demo agents.");
    return MOCK_AGENTS;
  }

  const settled = await Promise.allSettled(accounts.map(loadAgent));
  const agents = settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : []
  );

  for (const result of settled) {
    if (result.status === "rejected") {
      console.error("[Stellar] Agent account load failed:", result.reason);
    }
  }

  if (agents.length === 0) {
    throw new Error("No configured Stellar testnet agent account could be resolved");
  }

  return agents;
}

async function loadAgent(stellarAccount: string): Promise<Agent> {
  if (!StrKey.isValidEd25519PublicKey(stellarAccount)) {
    throw new Error(`Invalid Stellar public key: ${stellarAccount}`);
  }

  const account = await server.loadAccount(stellarAccount);
  return parseAgentAccount(stellarAccount, account.data_attr);
}

export async function peerIdToAgentName(peerId: string): Promise<string | undefined> {
  const agents = await discoverAgents();
  return agents.find((agent) => agent.axlPeerId === peerId)?.name;
}

export async function resolveAgent(stellarAccount: string): Promise<Agent> {
  const agents = await discoverAgents();
  return (
    agents.find((agent) => agent.stellarAccount === stellarAccount) ??
    MOCK_AGENTS[0]
  );
}
