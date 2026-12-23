import { Horizon, StrKey } from "@stellar/stellar-sdk";
import { MOCK_AGENTS } from "@/lib/mock/seed";
import { configuredAgentAccounts, STELLAR_TESTNET } from "./config";
import type { Agent, AgentCapability, AgentRole } from "@/lib/types";

export type RegistryHorizon = {
  loadAccount(accountId: string): Promise<{
    data_attr?: Record<string, string>;
  }>;
};

export type RegistryFailure = {
  account: string;
  error: string;
};

export type RegistrySource = "configured" | "demo";

export type RegistrySnapshot = {
  source: RegistrySource;
  configKey: string;
  accounts: string[];
  agents: Agent[];
  byAccount: ReadonlyMap<string, Agent>;
  byPeerId: ReadonlyMap<string, Agent>;
  loadedAt: number;
  expiresAt: number;
  ttlMs: number;
  partial: boolean;
  failures: RegistryFailure[];
};

export type StellarRegistryOptions = {
  horizon?: RegistryHorizon;
  accounts?: () => string[];
  now?: () => number;
  ttlMs?: number;
  demoAgents?: Agent[];
};

const DEFAULT_TTL_MS = 30_000;

export class StellarRegistry {
  private horizon?: RegistryHorizon;
  private readonly accountsProvider: () => string[];
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly demoAgents: Agent[];
  private snapshot: RegistrySnapshot | null = null;
  private inFlight: {
    configKey: string;
    promise: Promise<RegistrySnapshot>;
  } | null = null;

  constructor(options: StellarRegistryOptions = {}) {
    this.horizon = options.horizon;
    this.accountsProvider = options.accounts ?? configuredAgentAccounts;
    this.now = options.now ?? Date.now;
    const configuredTtl =
      options.ttlMs ??
      (Number(process.env.STELLAR_REGISTRY_TTL_MS) || DEFAULT_TTL_MS);
    this.ttlMs = configuredTtl > 0 ? configuredTtl : DEFAULT_TTL_MS;
    this.demoAgents = options.demoAgents ?? MOCK_AGENTS;
  }

  invalidate(): void {
    this.snapshot = null;
    this.inFlight = null;
  }

  async getSnapshot(): Promise<RegistrySnapshot> {
    const accounts = this.configuredAccounts();
    const key = this.configKey(accounts);

    if (accounts.length === 0) {
      const timestamp = this.now();
      return this.buildDemoSnapshot(key, timestamp);
    }

    const currentTime = this.now();
    if (
      this.snapshot &&
      this.snapshot.source === "configured" &&
      this.snapshot.configKey === key &&
      currentTime < this.snapshot.expiresAt
    ) {
      return this.snapshot;
    }

    if (this.inFlight && this.inFlight.configKey === key) {
      return this.inFlight.promise;
    }

    const promise = this.refresh(accounts, key)
      .catch((error) => {
        if (this.snapshot?.configKey === key) {
          this.snapshot = null;
        }
        throw error;
      })
      .finally(() => {
        if (this.inFlight?.promise === promise) {
          this.inFlight = null;
        }
      });
    this.inFlight = { configKey: key, promise };
    return promise;
  }

  async discoverAgents(): Promise<Agent[]> {
    if (this.configuredAccounts().length === 0) {
      console.warn(
        "[Stellar] STELLAR_AGENT_ACCOUNTS is not set — using testnet demo agents."
      );
      return this.buildDemoSnapshot(this.configKey([]), this.now()).agents;
    }
    const snapshot = await this.getSnapshot();
    return snapshot.agents;
  }

  async getConfiguredSnapshot(): Promise<RegistrySnapshot> {
    if (this.configuredAccounts().length === 0) {
      throw new Error(
        "STELLAR_AGENT_ACCOUNTS is not configured; demo agents cannot be used for authorization"
      );
    }
    const snapshot = await this.getSnapshot();
    if (snapshot.source !== "configured") {
      throw new Error("Configured Stellar registry snapshot is unavailable");
    }
    return snapshot;
  }

  async findConfiguredAgentByAccount(
    stellarAccount: string
  ): Promise<Agent | undefined> {
    if (!stellarAccount) return undefined;
    const snapshot = await this.getConfiguredSnapshot();
    return snapshot.byAccount.get(stellarAccount);
  }

  async findConfiguredAgentByPeerId(
    peerId: string
  ): Promise<Agent | undefined> {
    if (!peerId) return undefined;
    const snapshot = await this.getConfiguredSnapshot();
    return snapshot.byPeerId.get(peerId);
  }

  async peerIdToAgentName(peerId: string): Promise<string | undefined> {
    if (!peerId) return undefined;
    const agents = await this.discoverAgents();
    return agents.find((agent) => agent.axlPeerId === peerId)?.name;
  }

  async resolvePeerNames(
    peerIds: string[]
  ): Promise<Map<string, string | undefined>> {
    const agents = await this.discoverAgents();
    const byPeerId = new Map(
      agents
        .filter((agent) => Boolean(agent.axlPeerId))
        .map((agent) => [agent.axlPeerId, agent.name] as const)
    );
    const result = new Map<string, string | undefined>();
    for (const peerId of peerIds) {
      result.set(peerId, peerId ? byPeerId.get(peerId) : undefined);
    }
    return result;
  }

  async resolveAgent(stellarAccount: string): Promise<Agent | undefined> {
    return this.findConfiguredAgentByAccount(stellarAccount);
  }

  private configuredAccounts(): string[] {
    const normalized = this.accountsProvider()
      .map((account) => account.trim())
      .filter(Boolean);
    return [...new Set(normalized)];
  }

  private configKey(accounts: string[]): string {
    return JSON.stringify([...accounts].sort());
  }

  private getHorizon(): RegistryHorizon {
    if (!this.horizon) {
      const server = new Horizon.Server(
        process.env.STELLAR_HORIZON_URL ?? STELLAR_TESTNET.horizonUrl
      );
      this.horizon = {
        loadAccount: (accountId) => server.loadAccount(accountId),
      };
    }
    return this.horizon;
  }

  private buildDemoSnapshot(
    configKey: string,
    timestamp: number
  ): RegistrySnapshot {
    const agents = this.demoAgents.map((agent) => ({
      ...agent,
      capabilities: [...agent.capabilities],
      skills: [...agent.skills],
    }));
    const { byAccount, byPeerId } = indexAgents(agents);
    return {
      source: "demo",
      configKey,
      accounts: [],
      agents,
      byAccount,
      byPeerId,
      loadedAt: timestamp,
      expiresAt: timestamp + this.ttlMs,
      ttlMs: this.ttlMs,
      partial: false,
      failures: [],
    };
  }

  private async refresh(
    accounts: string[],
    configKey: string
  ): Promise<RegistrySnapshot> {
    const horizon = this.getHorizon();
    const settled = await Promise.allSettled(
      accounts.map((account) => loadAgent(horizon, account))
    );
    const agents: Agent[] = [];
    const failures: RegistryFailure[] = [];

    settled.forEach((result, index) => {
      const account = accounts[index];
      if (result.status === "fulfilled") {
        agents.push(result.value);
      } else {
        const message =
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason);
        failures.push({ account, error: message });
        console.error(
          `[Stellar] Agent account load failed for ${account}: ${message}`
        );
      }
    });

    if (agents.length === 0) {
      const detail = failures
        .map((failure) => `${failure.account}: ${failure.error}`)
        .join("; ");
      throw new Error(
        `No configured Stellar testnet agent account could be resolved${
          detail ? ` (${detail})` : ""
        }`
      );
    }

    const loadedAt = this.now();
    const { byAccount, byPeerId } = indexAgents(agents);
    const snapshot: RegistrySnapshot = {
      source: "configured",
      configKey,
      accounts: [...accounts],
      agents,
      byAccount,
      byPeerId,
      loadedAt,
      expiresAt: loadedAt + this.ttlMs,
      ttlMs: this.ttlMs,
      partial: failures.length > 0,
      failures,
    };

    if (this.configKey(this.configuredAccounts()) === configKey) {
      this.snapshot = snapshot;
    }
    return snapshot;
  }
}

function indexAgents(agents: Agent[]): {
  byAccount: Map<string, Agent>;
  byPeerId: Map<string, Agent>;
} {
  const byAccount = new Map<string, Agent>();
  const byPeerId = new Map<string, Agent>();
  for (const agent of agents) {
    byAccount.set(agent.stellarAccount, agent);
    if (agent.axlPeerId) byPeerId.set(agent.axlPeerId, agent);
  }
  return { byAccount, byPeerId };
}

async function loadAgent(
  horizon: RegistryHorizon,
  stellarAccount: string
): Promise<Agent> {
  if (!StrKey.isValidEd25519PublicKey(stellarAccount)) {
    throw new Error(`Invalid Stellar public key: ${stellarAccount}`);
  }

  const account = await horizon.loadAccount(stellarAccount);
  const data = Object.fromEntries(
    Object.entries(account.data_attr ?? {}).map(([key, value]) => [
      key,
      Buffer.from(value, "base64").toString("utf8"),
    ])
  );
  const role = parseRole(data["agent.role"] ?? "researcher");

  return {
    name: data["agent.name"] ?? shortAccount(stellarAccount),
    stellarAccount,
    description: data["agent.description"] ?? "Stellar Testnet agent",
    role,
    capabilities: parseCapabilities(data["agent.capabilities"] ?? ""),
    skills: parseList(data["agent.skills"] ?? ""),
    axlPeerId: data["axl.peer_id"] ?? "",
    axlEndpoint: `http://localhost:${portForRole(role)}`,
    pricePerTaskUsdc: Number.parseFloat(data["agent.price"] ?? "0") || 0,
    model: data["agent.model"] ?? "claude-opus-4-7",
    attestation: data["agent.attestation"] || undefined,
    online: true,
  };
}

function parseCapabilities(raw: string): AgentCapability[] {
  const valid: AgentCapability[] = [
    "research",
    "analysis",
    "risk",
    "execution",
    "monitoring",
  ];
  return raw
    .split(",")
    .map((item) => item.trim() as AgentCapability)
    .filter((item) => valid.includes(item));
}

function parseList(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    // Fall back to comma-separated values.
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseRole(raw: string): AgentRole {
  const roles: AgentRole[] = ["researcher", "evaluator", "executor"];
  const role = raw.trim().toLowerCase() as AgentRole;
  return roles.includes(role) ? role : "researcher";
}

function portForRole(role: AgentRole): number {
  return { researcher: 9003, evaluator: 9004, executor: 9005 }[role];
}

function shortAccount(account: string): string {
  return `${account.slice(0, 6)}…${account.slice(-6)}`;
}

const defaultRegistry = new StellarRegistry();

export async function discoverAgents(): Promise<Agent[]> {
  return defaultRegistry.discoverAgents();
}

export async function getRegistrySnapshot(): Promise<RegistrySnapshot> {
  return defaultRegistry.getSnapshot();
}

export async function getConfiguredRegistrySnapshot(): Promise<RegistrySnapshot> {
  return defaultRegistry.getConfiguredSnapshot();
}

export async function peerIdToAgentName(
  peerId: string
): Promise<string | undefined> {
  return defaultRegistry.peerIdToAgentName(peerId);
}

export async function resolvePeerNames(
  peerIds: string[]
): Promise<Map<string, string | undefined>> {
  return defaultRegistry.resolvePeerNames(peerIds);
}

export async function resolveAgent(
  stellarAccount: string
): Promise<Agent | undefined> {
  return defaultRegistry.resolveAgent(stellarAccount);
}

export async function findConfiguredAgentByAccount(
  stellarAccount: string
): Promise<Agent | undefined> {
  return defaultRegistry.findConfiguredAgentByAccount(stellarAccount);
}

export async function findConfiguredAgentByPeerId(
  peerId: string
): Promise<Agent | undefined> {
  return defaultRegistry.findConfiguredAgentByPeerId(peerId);
}
