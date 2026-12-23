# Stellar Testnet runbook

AgentMesh was rebuilt for **Stellar Meridian 2026**.

## Bootstrap

```bash
pnpm stellar:bootstrap
```

This creates and Friendbot-funds an orchestrator plus three agent accounts, writes each agent&apos;s `manageData` registry, and saves testnet-only secrets in ignored `.env.local`.

## Verify identities

```bash
pnpm stellar:verify
```

The verifier loads all three accounts through Horizon and confirms that `agent.name` and `agent.role` are present.

## Verify an execution

After a task reaches `execution-complete`, open its transaction hash at:

```text
https://stellar.expert/explorer/testnet/tx/<transaction-hash>
```

The transaction contains the native payment plus the `audit.<task-id>.*` account data operations.

Verified Meridian smoke transaction:

```text
3892b4b5cc4f08d7c093a61ee5411e0712a3ea3a8725ba40ad85d78c7e2eb063
ledger 5973063 · 1 payment · 3 manageData operations
```

## Inspect Testnet wallet activity

The `/monitoring` page reads public Stellar Testnet account payments and effects
through `app/api/monitoring`. The adapter validates the `G...` public key,
paginates Horizon with cursors, normalizes direction, counterparty, exact amount
and asset issuer, and keeps unknown record types in the raw payload. These reads
are read-only and never use `STELLAR_EXECUTOR_SECRET`; explicit mainnet Horizon
URLs are rejected.

## Reset disposable testnet identities

Move the ignored `.env.local` out of the project, then run the bootstrap command again. Do not reuse any of these seeds on mainnet.
