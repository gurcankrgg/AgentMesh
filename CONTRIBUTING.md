# Contributing to AgentMesh

AgentMesh welcomes focused contributions that improve the safety,
reproducibility, and clarity of agent-mediated Stellar payments. The project is
Testnet-only; contributions must not introduce Mainnet execution or real-value
payment defaults without a separate design and security review.

## Before you start

- Open an issue before a large architectural change.
- Never use or commit real secret seeds or API keys.
- Keep research, evaluation, and execution boundaries explicit.
- Treat model output as untrusted input.
- Preserve the invariant that a rejected decision sends no payment.

## Local setup

Requirements:

- Node.js 22.12 or newer
- pnpm 12.15
- Go 1.25.5 for the optional AXL transport

```bash
git clone https://github.com/gurcankrgg/AgentMesh.git
cd AgentMesh
pnpm install --frozen-lockfile
cp .env.example .env.local
```

Use disposable Stellar Testnet accounts only:

```bash
pnpm stellar:bootstrap
pnpm stellar:verify
pnpm dev:stack
```

## Required checks

Run the application quality gates before opening a pull request:

```bash
pnpm check
pnpm audit --prod
```

`pnpm check` runs the deterministic Express lifecycle tests and, after the
production build, the Chromium browser journey against a local fixture backend.
For a standalone browser run, install Chromium with
`pnpm exec playwright install chromium`, then run `pnpm build && pnpm test:e2e`.
Neither suite needs provider credentials, external network traffic, signing
keys, or real payments.

When changing `axl/source`, also follow its local instructions and run:

```bash
cd axl/source
go test ./...
```

## Pull requests

A reviewable pull request should include:

1. A clear problem statement.
2. The smallest implementation that addresses it.
3. Tests for behavioral or security-sensitive changes.
4. Documentation updates when public behavior changes.
5. A description of any trust-boundary impact.

Changes to agent authorization, LLM parsing, payment construction, audit
digests, secrets, or network selection require an explicit failure analysis.

## Good first contributions

- Add adversarial tests for malformed model output and rejected decisions.
- Make task persistence durable and restart-safe.
- Add idempotency and replay protection to execution requests.
- Improve Testnet receipt verification and error reporting.
- Reconcile documentation claims with executable evidence.
- Reduce the amount of third-party source vendored into the repository.

## Reporting vulnerabilities

Do not open a public issue containing exploit details. Follow
[SECURITY.md](SECURITY.md) for private reporting.
