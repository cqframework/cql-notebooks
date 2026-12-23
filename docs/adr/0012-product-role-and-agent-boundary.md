# 0012: Product role: verification and review surface alongside agentic authoring

- **Status:** Proposed
- **Date:** 2026-12-23
- **Deciders:** CQL Notebook maintainers

## Context

Clinical informaticists (CIs) and measure authors already work in VS Code, and `vscode-cql` already
exists for full `.cql` file authoring while agentic tools (`cql-mcp` and CQL/FHIR skills) are
rapidly taking over CQL and FHIR JSON generation. Pouring months into rebuilding a manual CQL IDE
or a custom FHIR profile/FSH hydration engine inside `cql-notebook` would duplicate effort and
bloat scope.

## Decision

Cap `cql-notebook`'s role as the **interactive verification, debugging, and agent-generated review
surface**, paired with agentic authoring tools (`cql-mcp` / skills) rather than competing with them:

- Prioritize colocated interactive execution, incremental evaluation, rich human-readable output
  rendering (`application/vnd.cql.result+json`), interactive onboarding/Connectathon exercises,
  runnable shared-library documentation, and portable self-contained bug reports / sign-off
  snapshots.
- Do **not** compete with `vscode-cql` as a full manual `.cql` authoring IDE (per-cell completions,
  refactoring, full project explorer).
- Do **not** build a custom FHIR profile / FSH hydration compiler inside the notebook extension;
  leave FHIR/CQL authoring and complex profile conformance to agents and external tooling, limiting
  any notebook-side convenience hydration to trivial mechanical plumbing (e.g., `id`,
  `subject.reference`) with a visible generated-JSON inspection view.

## Consequences

- Provides a clear PR review and scope filter for new features.
- Keeps the extension lean and complementary to `vscode-cql` and `cql-mcp`.
- Places higher priority on zero-setup notebook opening/running and rich output rendering so
  agent-generated `.cqlnb` artifacts are immediately reviewable by CIs.
- We would revisit this boundary if `vscode-cql` or agentic authoring tools left critical manual
  editing gaps inside notebook cells that cannot be bridged by light diagnostics and debugging.

## Alternatives considered

- **Full standalone CQL IDE inside notebooks:** rejected. Duplicates `vscode-cql` and stalls
  shipping.
- **Abandon notebook in favor of pure `.cql` + MCP chat:** rejected. Loses colocated interactive
  execution, tweak-and-inspect feedback, and single-file executable repros.
- **Built-in FSH / smart profile hydration engine:** rejected. Opens a deep profile-conformance
  rabbit hole and risks silently defaulting clinical fields (such as `clinicalStatus` or
  `verificationStatus`) that alter CQL semantics.

## Related

- [0004](0004-language-server-integration.md)
- [0005](0005-use-vscode-notebook-api.md)
- [0013](0013-inline-data-cells-and-precedence.md)
- [0014](0014-layered-overlay-staging.md)
