# 0011: IG repository layout and FHIR test data

- **Status:** Accepted
- **Date:** 2026-12-13
- **Deciders:** CQL Notebook maintainers

## Context

FHIR `retrieve`s need a data repository. Until this decision, evaluation used CQL-LS's no-op
repository unless the workspace happened to resolve data some other way. The CQF CQL extension
(`vscode-cql`) already has a working contract for Implementation Guide (IG) Publisher projects:
detect the IG root, pick a test-case folder, and send that folder as the CQL-LS `executeCql`
model URI so `[Retrieve]` runs against that folder's FHIR files.

CQL Notebook must match that IG behavior so existing `input/cql` / `input/tests` projects work,
without requiring every workspace to be an IG. The companion evaluator (ADR
[0009](0009-companion-incremental-evaluator.md)) builds its own repositories instead of going
through `executeCql`; the wire fields are in [`evaluator/PROTOCOL.md`](../../evaluator/PROTOCOL.md).

CQL-LS `executeCql` (as used by vscode-cql, CQL-LS 5.1.0) is:

- `rootDir` — IG project root. vscode-cql detects it when `ig.ini` **or** `input/cql` exists,
  including one level of subdirectories for multi-project workspaces.
- `libraryUri` — directory of the CQL library. vscode-cql sends `input/cql`.
- `model.modelName` — `FHIR`.
- `model.modelUri` — the **test-case folder** (e.g. `input/tests/{Lib}/{patientId}`), not the IG
  root. CQL-LS builds `IgStandardRepository(FhirContext, modelUri)` from it.
- `terminologyUri` — `input/vocabulary/valueset`. In CQL-LS 5.1.0 this is **dead** (batch grouping
  key only); terminology actually comes from the LS's ig.ini-indexed input dirs. Clients still send
  it for forward compatibility.
- `context` — `{Patient, <patientId>}` derived from the test-case folder name.
- `parameters` — from `input/tests/config.json` (or `config.jsonc`), merged global &lt; library &lt;
  test-case. Values are CQL literal expressions.

`IgStandardConventions.autoDetect` already probes `tests/`, `vocabulary/`, `resources/` category
dirs (else flat), per-type dirs (else flat), and filename mode `TYPE_AND_ID` vs `ID_ONLY`. Any data
root with those shapes works, IG or not.

VS Code has no stable API to mutate notebook metadata from the extension, so persisting a selected
test case inside the `.cqlnb` file is not a reliable option.

## Decision

Mirror vscode-cql's `executeCql` semantics for the CQL-LS fallback, with one deviation for
`libraryUri`.

**CQL-LS fallback**

- `rootDir` is the IG project root (auto-detect: `ig.ini` or `input/cql`, plus one level of
  subdirectories; overridable with `cqlNotebook.igRoot`, empty = auto-detect).
- `libraryUri` remains the generated `.cql-notebook/<hash>/` directory. That is where the assembled
  library lives (ADR [0003](0003-execution-model.md)); we do not send `input/cql` as vscode-cql
  does.
- `model.modelName` is `FHIR`; `model.modelUri` is the selected test-case folder.
- `terminologyUri` is `input/vocabulary/valueset` when that layout exists; still sent even though
  CQL-LS 5.1.0 ignores it for loading.
- `context` is `{Patient, <patientId>}` from the test-case folder name.
- `parameters` come from `input/tests/config.json(c)`, merged global &lt; library &lt; test-case,
  as CQL literal expressions.

**Companion evaluator**

The companion builds equivalent repositories itself (see PROTOCOL.md: `modelUri`,
`terminologyDir`, `includePaths`, `context`, `parameters`):

- Data: `IgStandardRepository(FhirContext, modelUri)` on the selected test-case folder.
- Terminology: `IgStandardRepository(FhirContext, terminologyDir)` routed via `ProxyRepository`,
  mirroring CQL-LS `CqlEvaluator.createRepository`. Companion terminology **does not require
  ig.ini** (improvement over CQL-LS 5.1.0; behavior may diverge until the LS honors
  `terminologyUri`).
- Includes: register the generated dir plus `includePaths` (IG: `input/cql`) as library source
  providers via `EvaluationSettings.librarySourceProviders` before `Engines.forRepository`.

**Flexibility**

- Arbitrary data roots work through `IgStandardConventions.autoDetect` (category dirs or flat,
  per-type or flat, `TYPE_AND_ID` or `ID_ONLY`).
- `cqlNotebook.igRoot` overrides auto-detect when empty is not enough.
- Test-case selection is per notebook via quick pick. It is **not** stored in the `.cqlnb` file.

## Consequences

- Retrieves only see the selected test-case folder, same granularity as vscode-cql. Switching
  patients is a UI action, not a library change.
- No data selected means system-only evaluation (no FHIR retrieve source).
- Companion terminology loading is this extension's responsibility; it works without ig.ini.
  CQL-LS fallback still depends on the LS's ig.ini-indexed inputs for terminology.
- Parameter values are language-level CQL literals only. FHIR-typed parameter values are
  unsupported, same as CQL-LS.
- Notebook files stay portable: test-case choice is session/workspace UI state, not file metadata.
- We would revisit this if CQL-LS started honoring `terminologyUri`, if VS Code gained a stable
  notebook-metadata mutation API, or if authors needed multi-folder / non-Patient context.

## Alternatives considered

- **Point `modelUri` at the IG root or `input/`:** rejected. Wrong granularity. vscode-cql
  semantics are per test case; CQL-LS builds `IgStandardRepository` from that folder so retrieves
  see one patient's files.
- **Require `ig.ini` like CQL-LS 5.1.0:** rejected. Too rigid for non-IG layouts.
  `IgStandardConventions.autoDetect` already supports other shapes; the companion should too.
- **Store test-case selection in notebook metadata:** rejected. VS Code has no stable API to
  mutate notebook metadata from the extension.

## Related

- [0003](0003-execution-model.md) (assembly; generated library directory)
- [0004](0004-language-server-integration.md) (`executeCql` fallback)
- [0009](0009-companion-incremental-evaluator.md) (companion repositories)
- [0010](0010-notebook-debugging.md)
- [`evaluator/PROTOCOL.md`](../../evaluator/PROTOCOL.md)
