# AgentMesh architecture

## Built for Stellar Meridian 2026

AgentMesh uses Stellar Testnet for agent identity, policy, payment, and audit. Gensyn AXL remains the encrypted transport between independent agents.

## Runtime topology

```text
browser
  └─ Next.js / Express orchestrator
      ├─ Horizon: resolve Stellar agent accounts
      ├─ research-alpha: analyze_token
      ├─ risk-sentinel: score_risk
      └─ execution-node: sign and submit Stellar transaction

AXL node 1 :9002  orchestrator
AXL node 2 :9003  research-alpha  → A2A :8003
AXL node 3 :9004  risk-sentinel   → A2A :8004
AXL node 4 :9005  execution-node  → A2A :8005
```

Each AXL node has an independent ed25519 identity. The Stellar identity is a separate G-address linked to that peer through the account&apos;s `axl.peer_id` data entry.

Registry discovery uses a short-lived snapshot (default 30 seconds, configured
by `STELLAR_REGISTRY_TTL_MS`) indexed by public key and peer ID. Parallel peer
lookups share one batched Horizon refresh, configuration changes invalidate the
snapshot, and partial failures are reported on the snapshot. Demo agents are
kept separate from configured identities and cannot authorize execution; stale
or failed refreshes are not used for authorization.

## Stellar identity and discovery

`STELLAR_AGENT_ACCOUNTS` lists the known testnet G-addresses. The registry loads each account from Horizon and decodes its base64 account data entries. Agent selection uses the resulting role and capability fields; UI labels and AXL routing use `agent.name` and `axl.peer_id`.

The executor authorizes the upstream peer by resolving the peer ID back to a Stellar account and requiring `agent.role = evaluator`. Updating that account data entry changes the live policy without redeploying the application.

## Durable task storage

The Express backend keeps each task, its ordered coordination events, and its
execution result together in `TASK_STORE_DIR` (default `.agentmesh/tasks`, or
`/tmp/agentmesh-tasks` when `VERCEL` is set). Records are written with an atomic
temporary-file rename. On startup, any task that was still active is marked
`interrupted`, an explicit `task.interrupted` event is appended, and no payment
is replayed automatically. Corrupt records and storage I/O failures are
surfaced as storage errors.

For deployments, set `TASK_STORE_DIR` to a persistent disk mount. A local
ephemeral filesystem does not preserve records across restarts or instance
spin-down, and the file repository assumes a single backend writer rather than
a distributed database.

## Atomic execution and audit

An approved execution creates one classic Stellar transaction with four operations:

1. native XLM payment to `STELLAR_EXECUTION_DESTINATION`;
2. `manageData` entry containing the raw 32-byte SHA-256 audit digest;
3. `manageData` entry containing the risk decision and score;
4. `manageData` entry containing a SHA-256 digest of the participant list.

The memo is `agentmesh:<task-id>`. The audit payload hashes the task ID, participants, risk score, decision, outcome, and completion timestamp.

Because payment and audit operations share one envelope, Stellar&apos;s transaction atomicity guarantees that either all operations commit or none do.

## Security boundaries

- Secret seeds are server-side only and excluded by `.gitignore`.
- Bootstrap writes `.env.local` with filesystem mode `0600` and does not print secrets.
- Every execution explicitly uses `Networks.TESTNET`.
- Public keys are validated with Stellar StrKey before transaction construction.
- Horizon provides sequence numbers and fee data immediately before signing.
- Mainnet is intentionally unsupported by the current client.

## Failure behavior

- Missing agent accounts stop discovery with a visible event.
- A non-evaluator peer cannot invoke execution.
- Missing or invalid signing configuration fails before submission.
- Horizon rejection produces an `execution.failed` event.
- A rejected risk decision completes without a payment transaction.
- Fee lookup after confirmation is best effort: the receipt records the fee bid
  (`feeSubmitted`) and the confirmed charged fee (`feeCharged`) in exact
  stroops; a missing or failed lookup is marked unavailable and never causes a
  second payment.

## Deployment

Vercel hosts the Next.js UI and proxies task requests and live events to the Express service on Render. Set the Vercel Production variable `BACKEND_URL` to the Render service's base URL and redeploy Vercel when that URL changes.

Render needs `STELLAR_AGENT_ACCOUNTS`, `STELLAR_EXECUTOR_SECRET`, `STELLAR_EXECUTION_DESTINATION`, and either `GROQ_API_KEY` or `ANTHROPIC_API_KEY`. Keep the executor seed and LLM key in Render's environment settings. The [Render Blueprint](./render.yaml) installs the dependencies needed by `pnpm server:start` and checks `/health`.

Check `/health` directly on Render before testing the dashboard. A healthy response is HTTP 200 with `"ok": true`. If Render returns `Service Suspended`, check the service's status and suspension reason in the [Render Dashboard](https://dashboard.render.com/).

Built for **Stellar Meridian 2026**.
