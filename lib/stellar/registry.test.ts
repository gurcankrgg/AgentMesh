import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { isAuthorizedEvaluator } from "@/agents/shared/auth-stellar";
import { MOCK_AGENTS } from "@/lib/mock/seed";
import { StellarRegistry, type RegistryHorizon } from "./registry";

type FakeAgentSeed = {
  account: string;
  name: string;
  role: "researcher" | "evaluator" | "executor";
  peerId: string;
};

function b64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function makeSeeds(): FakeAgentSeed[] {
  return [
    {
      account: Keypair.random().publicKey(),
      name: "configured-researcher",
      role: "researcher",
      peerId: "a".repeat(64),
    },
    {
      account: Keypair.random().publicKey(),
      name: "configured-evaluator",
      role: "evaluator",
      peerId: "b".repeat(64),
    },
    {
      account: Keypair.random().publicKey(),
      name: "configured-executor",
      role: "executor",
      peerId: "c".repeat(64),
    },
  ];
}

function makeHarness(initialSeeds: FakeAgentSeed[] = makeSeeds()) {
  let now = 1_000;
  let seeds = [...initialSeeds];
  const calls: string[] = [];
  const failures = new Map<string, Error>();
  const dataByAccount = new Map<string, Record<string, string>>();
  for (const seed of seeds) {
    dataByAccount.set(seed.account, {
      "agent.name": b64(seed.name),
      "agent.role": b64(seed.role),
      "agent.capabilities": b64("research"),
      "agent.skills": b64("skill_a,skill_b"),
      "axl.peer_id": b64(seed.peerId),
    });
  }
  const horizon: RegistryHorizon = {
    async loadAccount(accountId: string) {
      calls.push(accountId);
      const failure = failures.get(accountId);
      if (failure) throw failure;
      const data_attr = dataByAccount.get(accountId);
      if (!data_attr) throw new Error(`Unknown account ${accountId}`);
      return { data_attr };
    },
  };
  const registry = new StellarRegistry({
    horizon,
    accounts: () => seeds.map((seed) => seed.account),
    now: () => now,
    ttlMs: 1_000,
  });
  return {
    registry,
    horizon,
    seeds,
    calls,
    failures,
    dataByAccount,
    advance(ms: number) {
      now += ms;
    },
    setSeeds(next: FakeAgentSeed[]) {
      seeds = [...next];
      for (const seed of next) {
        dataByAccount.set(seed.account, {
          "agent.name": b64(seed.name),
          "agent.role": b64(seed.role),
          "agent.capabilities": b64("research"),
          "agent.skills": b64("skill_a"),
          "axl.peer_id": b64(seed.peerId),
        });
      }
    },
    setAccounts(accounts: string[]) {
      seeds = accounts.map((account) => {
        const existing = initialSeeds.find((seed) => seed.account === account);
        if (existing) return existing;
        return {
          account,
          name: `agent-${account.slice(0, 4)}`,
          role: "researcher" as const,
          peerId: `peer-${account.slice(0, 8)}`,
        };
      });
    },
  };
}

test("coalesces parallel peer lookups into one batched Horizon load per account", async () => {
  const harness = makeHarness();
  const { registry, calls, seeds } = harness;

  const names = await Promise.all(
    seeds.map((seed) => registry.peerIdToAgentName(seed.peerId))
  );

  assert.deepEqual(names, seeds.map((seed) => seed.name));
  assert.equal(calls.length, 3);
  for (const seed of seeds) {
    assert.equal(calls.filter((account) => account === seed.account).length, 1);
  }

  await Promise.all(seeds.map((seed) => registry.peerIdToAgentName(seed.peerId)));
  assert.equal(calls.length, 3);
});

test("expires snapshots on the injected clock and refreshes on expiry", async () => {
  const harness = makeHarness();
  const { registry, calls } = harness;

  const first = await registry.getSnapshot();
  assert.equal(first.loadedAt, 1_000);
  assert.equal(first.expiresAt, 2_000);
  assert.equal(first.ttlMs, 1_000);
  assert.equal(first.partial, false);
  assert.equal(calls.length, 3);

  harness.advance(999);
  await registry.getSnapshot();
  assert.equal(calls.length, 3);

  harness.advance(1);
  const second = await registry.getSnapshot();
  assert.equal(second.loadedAt, 2_000);
  assert.equal(calls.length, 6);
});

test("surfaces partial failures explicitly and recovers failed accounts after expiry", async () => {
  const harness = makeHarness();
  const { registry, calls, seeds, failures } = harness;
  const failedSeed = seeds[1];
  failures.set(failedSeed.account, new Error("account not found"));

  const snapshot = await registry.getSnapshot();
  assert.equal(snapshot.partial, true);
  assert.equal(snapshot.failures.length, 1);
  assert.equal(snapshot.failures[0].account, failedSeed.account);
  assert.match(snapshot.failures[0].error, /account not found/);
  assert.deepEqual(
    snapshot.agents.map((agent) => agent.name).sort(),
    seeds
      .filter((seed) => seed.account !== failedSeed.account)
      .map((seed) => seed.name)
      .sort()
  );
  assert.equal(
    await registry.peerIdToAgentName(failedSeed.peerId),
    undefined
  );
  assert.equal(calls.length, 3);

  await registry.getSnapshot();
  assert.equal(calls.length, 3);

  failures.delete(failedSeed.account);
  harness.advance(1_000);
  const recovered = await registry.getSnapshot();
  assert.equal(recovered.partial, false);
  assert.equal(recovered.failures.length, 0);
  assert.equal(recovered.agents.length, 3);
  assert.equal(calls.length, 6);
});

test("invalidates the snapshot when the configured account set changes", async () => {
  const harness = makeHarness();
  const { registry, calls, seeds } = harness;

  const first = await registry.getSnapshot();
  assert.equal(first.agents.length, 3);
  assert.equal(calls.length, 3);

  const extraSeed: FakeAgentSeed = {
    account: Keypair.random().publicKey(),
    name: "configured-extra",
    role: "executor",
    peerId: "d".repeat(64),
  };
  harness.setSeeds([...seeds, extraSeed]);
  const changed = await registry.getSnapshot();

  assert.equal(changed.agents.length, 4);
  assert.notEqual(changed.configKey, first.configKey);
  assert.equal(calls.length, 7);
  assert.ok(calls.includes(extraSeed.account));
});

test("recovers after an unsuccessful refresh without serving stale snapshots", async () => {
  const harness = makeHarness();
  const { registry, calls, seeds, failures } = harness;
  const evaluator = seeds[1];

  assert.equal(
    await isAuthorizedEvaluator(evaluator.peerId, registry),
    true
  );

  harness.advance(1_001);
  for (const seed of seeds) {
    failures.set(seed.account, new Error("horizon down"));
  }

  await assert.rejects(registry.getSnapshot(), /No configured Stellar/);
  await assert.rejects(
    registry.findConfiguredAgentByPeerId(evaluator.peerId),
    /No configured Stellar/
  );
  assert.equal(await isAuthorizedEvaluator(evaluator.peerId, registry), false);
  const callsAfterFailure = calls.length;

  for (const seed of seeds) failures.delete(seed.account);
  const recovered = await registry.getConfiguredSnapshot();
  assert.equal(recovered.agents.length, 3);
  assert.equal(await isAuthorizedEvaluator(evaluator.peerId, registry), true);
  assert.equal(calls.length, callsAfterFailure + 3);
});

test("keeps demo agents out of configured identities and authorization", async () => {
  const harness = makeHarness([]);
  const { registry, calls } = harness;

  const demoAgents = await registry.discoverAgents();
  assert.deepEqual(
    demoAgents.map((agent) => agent.name),
    MOCK_AGENTS.map((agent) => agent.name)
  );
  const demoSnapshot = await registry.getSnapshot();
  assert.equal(demoSnapshot.source, "demo");
  assert.equal(calls.length, 0);
  await assert.rejects(
    registry.findConfiguredAgentByPeerId(MOCK_AGENTS[1].axlPeerId),
    /not configured/
  );
  assert.equal(
    await isAuthorizedEvaluator(MOCK_AGENTS[1].axlPeerId, registry),
    false
  );

  const configuredSeeds = makeSeeds();
  harness.setSeeds(configuredSeeds);
  const configured = await registry.getSnapshot();
  assert.equal(configured.source, "configured");
  assert.equal(configured.agents.length, 3);
  assert.ok(
    configured.agents.every((agent) => agent.name.startsWith("configured-"))
  );
  assert.equal(calls.length, 3);
});
