# 0013: Inline FHIR and ValueSet cells, precedence rules, and Standalone Mode

- **Status:** Proposed
- **Date:** 2026-12-23
- **Deciders:** CQL Notebook maintainers

## Context

Per ADR [0011](0011-ig-repository-and-data.md), FHIR test data currently lives in external IG
folders selected via workspace UI state, not in the `.cqlnb` file. While clean for repo-backed
measure work, it prevents `.cqlnb` files from serving as zero-ceremony, single-file executable bug
reports (Jira/Slack) or self-contained Connectathon/training notebooks.

## Decision

Extend `.cqlnb` (plain-text/JSON nbformat 4, never an opaque ZIP) to support optional inline data
cells while preserving workspace-first ergonomics:

- **Inline data cell types:**
  - Inline FHIR JSON resource cells (minimal mechanical defaults at most, e.g., `id` or
    `subject.reference`, never silently inventing clinical status fields; collapsible "View
    generated FHIR JSON" inspection whenever any hydration applies).
  - Inline ValueSet cells (compact code-list table or JSON) that always populate
    `ValueSet.expansion.contains` so offline evaluation works without a terminology server.
- **Precedence order:**
  `Notebook cells → Repo files on disk → Local FHIR package cache (~/.fhir/packages)`.
- **Repo `ig.json` exception & Standalone Mode:** When opened inside a repo, repo `ig.json`
  (`fhirVersion`, `dependsOn`) wins by default so included repo libraries compile cleanly. An
  explicit `metadata.cql.standalone` toggle (Standalone Mode) detaches from repo files when
  packaging portable repros.
- **Semantic identity & guardrails:**
  - Match and shadow artifacts by semantic identity—CQL `libraryName + version`, ValueSet canonical
    `url`, and FHIR `patientId + resourceType/id`—not filename.
  - Never shadow a repo file silently: surface a visible override badge on any cell that overrides a
    workspace artifact (via the cell status bar).
  - Reject duplicate `define` names across cells in the same notebook at compile/assembly time with
    cell-localized diagnostics.

## Consequences

- Enables single-file executable bug reports and Connectathon notebooks while keeping `.cqlnb`
  Git-diffable and natively readable/writable by AI agents.
- Amends ADR [0011](0011-ig-repository-and-data.md)'s external-folder-only data model (workspace
  selection remains the default when no inline data is present).
- Adds a small amount of cell metadata and schema surface to maintain.
- `NotebookEdit.updateNotebookMetadata` (stable since VS Code 1.85) can toggle
  `metadata.cql.standalone`.

## Alternatives considered

- **ZIP / archive notebook bundle:** rejected. Breaks Git diffs and direct agent text/JSON editing.
- **Silent shadowing of repo files:** rejected. Causes confusing discrepancies between notebook and
  repo runs.
- **Always inline / copy repo dependencies into `.cqlnb`:** rejected. Causes drift and bloated
  diffs in measure repos.

## Related

- [0002](0002-notebook-file-format.md)
- [0007](0007-cell-roles.md)
- [0011](0011-ig-repository-and-data.md)
- [0012](0012-product-role-and-agent-boundary.md)
- [0014](0014-layered-overlay-staging.md)
