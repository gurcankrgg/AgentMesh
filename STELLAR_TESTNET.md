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

### Confirmation pending

`confirmation-pending` means that Horizon did not say whether the submitted transaction was included. The payment may have succeeded, so do not start a replacement task for it.

1. Select **Refresh status** on the task page, or send `POST /tasks/<task-id>/refresh` to the backend. Both only read the ledger.
2. If it stays unresolved, open the transaction hash in the explorer. The signed transaction is valid for 60 seconds, so if an up-to-date explorer still has no record of it well after that, it was not included.

Task state is in memory. Copy the hash before restarting the backend.

Verified Meridian smoke transaction:

```text
3892b4b5cc4f08d7c093a61ee5411e0712a3ea3a8725ba40ad85d78c7e2eb063
ledger 5973063 · 1 payment · 3 manageData operations
```

## Reset disposable testnet identities

Move the ignored `.env.local` out of the project, then run the bootstrap command again. Do not reuse any of these seeds on mainnet.
