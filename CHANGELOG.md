# Changelog

All notable AgentMesh changes are documented here. The project uses semantic
versioning for repository releases while it remains experimental.

## [Unreleased]

### Added

- Server-generated, expiring payment previews that bind dashboard execution
  requests to the displayed Testnet network, source public key, destination,
  and exact amount.
- Consent confirmation that rejects stale configuration drift, cancelled
  previews, and reused or expired previews.
- Read-only task categories that complete without invoking the settlement
  executor.
- Tests covering confirmation, cancellation, configuration drift, expiry,
  read-only categories, and the risk rejection gate with a fake executor.

## [0.1.0] - 2026-12-13

First public Testnet reference release.

### Added

- Research, risk-evaluation, and execution agent pipeline.
- Horizon-backed Stellar agent discovery.
- Atomic Testnet settlement containing one XLM payment and three audit entries.
- Public smoke-test transaction and verification runbook.
- Optional four-node Gensyn AXL transport demonstration.
- Maintainer, contribution, security, provenance, and release documentation.
- GitHub CI for application checks, dependency audit, and AXL Go tests.
- Dependabot, CODEOWNERS, issue forms, and pull-request checklist.
- Unit coverage for audit-key task identifier normalization.

### Security

- Updated vulnerable production dependencies and pinned safe transitives.
- Reduced the production dependency audit from 66 advisories to zero known
  advisories at release time.
- Enabled private vulnerability reporting.
- Documented the Testnet-only, unaudited, non-custodial security boundary.

### Known limitations

- Task and event state is in memory and clears on restart.
- Execution idempotency and replay protection require additional hardening.
- Model research and risk judgments are not independently proven by the ledger.
- The project has no production users, Mainnet support, or security audit.
- The vendored AXL snapshot has a separate and unresolved upstream licensing
  boundary; see `THIRD_PARTY_NOTICES.md`.

[0.1.0]: https://github.com/gurcankrgg/AgentMesh/releases/tag/v0.1.0
