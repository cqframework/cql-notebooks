# 0014: Layered per-notebook overlay staging in the companion evaluator

- **Status:** Proposed
- **Date:** 2026-12-23
- **Deciders:** CQL Notebook maintainers

## Context

Supporting inline FHIR resources, inline ValueSets, and notebook-over-repo precedence (ADR
[0013](0013-inline-data-cells-and-precedence.md)) requires feeding overlaid artifacts to the CQL
evaluation engine. One option is staging a full per-notebook Shadow IG directory for the Kotlin CQL
Language Server and driving cache invalidation via LSP `workspace/didChangeWatchedFiles` and
`textDocument/didChange`. However, `cql-notebook` already runs primary evaluation in
`CompanionEvaluator` (ADR [0009](0009-companion-incremental-evaluator.md)), which constructs
`IgStandardRepository`, `ProxyRepository`, and `EvaluationSettings.librarySourceProviders` directly
without `ig.ini` (ADR [0011](0011-ig-repository-and-data.md)).

## Decision

Implement inline data and precedence via a **decoupled per-notebook overlay staging module** under
the existing `.cql-notebook/<hash>/` directory, consumed by `CompanionEvaluator` as a layered
`Repository` / `LibrarySourceProvider` ahead of the repo's repositories:

- Stage only notebook-synthesized artifacts into `.cql-notebook/<hash>/`: `<LibraryName>.cql`,
  hydrated inline ValueSets (with `expansion.contains`), and inline test-case FHIR resources (grouped
  by `patientId`).
- Resolve precedence (`notebook overlay → repo IgStandardRepository / input/cql → ~/.fhir/packages`)
  in `CompanionEvaluator` via semantic identity (ValueSet canonical `url`,
  `patientId + resourceType/id`, CQL `libraryName + version`) so shadowed repo artifacts are
  excluded without symlinking or copying the entire repo.
- Keep the overlay staging module decoupled from VS Code APIs so `cql-mcp` can reuse it as an
  ephemeral evaluation sandbox.
- For `Debug This Define` (ADR [0010](0010-notebook-debugging.md)), pass the staged overlay test-case
  folder via DAP `testCaseUri` when inline patient resources are active.

## Consequences

- Avoids multi-JVM CQL-LS instances, fragile LSP `didChangeWatchedFiles` / diagnostics-barrier
  races, and Windows non-elevated symlink `EPERM` / cross-volume hardlink failures.
- Works cleanly with incremental suffix evaluation and `cql-mcp`.
- CQL-LS fallback (`executeCql`) remains limited by CQL-LS's `ig.ini`-indexed terminology behavior
  (same caveat as ADR [0011](0011-ig-repository-and-data.md)).

## Alternatives considered

- **Full per-notebook Shadow IG + CQL-LS LSP watcher sync (`didChangeWatchedFiles`,
  `textDocument/didChange`, diagnostics barrier):** rejected. Diagnostics notifications are not a
  reliable sync barrier (unchanged diagnostic sets may not republish), CQL-LS indexes `ig.ini` at
  workspace startup (making per-notebook shadow IGs require separate 4 GB JVMs or workspace
  reloads), and Windows without Developer Mode fails `symlink` with `EPERM`, degrading to expensive
  `copyFile` of large IG trees.
- **Fixed `NotebookSandbox.cql` filename:** rejected in favor of per-notebook
  `.cql-notebook/<hash>/<LibraryName>.cql`, which avoids multi-notebook collisions and preserves
  meaningful names in debug/stack traces.

## Related

- [0003](0003-execution-model.md)
- [0009](0009-companion-incremental-evaluator.md)
- [0010](0010-notebook-debugging.md)
- [0011](0011-ig-repository-and-data.md)
- [0012](0012-product-role-and-agent-boundary.md)
- [0013](0013-inline-data-cells-and-precedence.md)
