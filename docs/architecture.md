# Architecture

This document describes the current implementation. Decisions and their rationale are in
[`docs/adr/`](adr/README.md); this is the map, not the treaty.

## Components

```mermaid
flowchart LR
    subgraph VS Code
        NB["Notebook editor<br/>(.cqlnb)"]
        SER["CqlNotebookSerializer"]
        CTL["CqlNotebookController"]
        ASM["notebookAssembler<br/>(pure)"]
        MAP["resultMapper<br/>(pure)"]
        LC["CqlLanguageClient"]
        SB["cellStatusBar<br/>+ statusStore"]
        DBG["cqlDebugAdapter<br/>(DAP)"]
        IG["src/ig/<br/>detect + test cases"]
    end

    subgraph Java
        LS["cql-ls-server"]
        EV["companion evaluator"]
    end

    NB --> SER
    NB --> CTL
    CTL --> ASM
    ASM --> CTL
    CTL --> LC
    CTL --> EV
    CTL --> SB
    CTL --> IG
    DBG --> LS
    LC -- "LSP + executeCql (fallback)" --> LS
    LS -- "results / versions" --> LC
    EV -- "NDJSON evaluate" --> CTL
    LC --> MAP
    MAP --> CTL
    CTL --> NB
```

### Serializer

`src/notebook/cqlNotebookSerializer.ts` maps nbformat 4 JSON to `vscode.NotebookData` and back.

- Markdown cells round-trip as `cell_type: "markdown"`.
- Code cells round-trip as `cell_type: "code"` with `metadata.cql.role` and language `cql`.
- Outputs round-trip as nbformat `execute_result` / `display_data` / `error` entries.
- Notebook metadata is preserved; `metadata.cql` drives FHIR version and library naming.

### Controller

`src/notebook/cqlNotebookController.ts` is registered once for the `cql-notebook` type. Its
execution handler:

1. Serializes executions per notebook (one run at a time).
2. Assembles the whole notebook into a CQL library (compile still sees every cell).
3. Writes it to `.cql-notebook/<notebook-hash>/<LibraryName>.cql` inside the workspace (or global
   storage when there is no workspace).
4. Plans a suffix of defines: the run cell's defines and every define later in notebook order.
5. Asks the companion evaluator to evaluate that suffix (engine cache keeps upstream defines).
   If the companion fails to start, falls back to `org.opencds.cqf.cql.ls.executeCql`.
6. Maps results onto suffix cells only; leaves upstream cell outputs alone.
7. Ends each cell execution with success/failure.

The temporary directory strategy is deliberate: CQL-LS resolves `include`s from the library root
and, when the root is inside a VS Code workspace folder, from that workspace's `input/cql`. A
global-storage root would work for bundled/npm libraries but not for the user's own libraries.

### IG detection and test data

`src/ig/` detects an Implementation Guide (or similar) root and lets the user pick a test-case
folder for the open notebook (quick pick; not stored in the `.cqlnb` file). Empty
`cqlNotebook.igRoot` means auto-detect (`ig.ini` or `input/cql`, plus one level of subdirectories);
a non-empty setting pins the root.

On execute, the controller passes that folder as `modelUri` (FHIR data), `input/vocabulary/valueset`
as terminology when present, `input/cql` as an extra include path, Patient context from the folder
name, and `input/tests/config.json(c)` parameters. See [ADR 0011](adr/0011-ig-repository-and-data.md).

The companion evaluator wires repositories itself: data =
`IgStandardRepository(FhirContext, modelUri)` on the test-case folder; terminology =
`IgStandardRepository` on the terminology dir via `ProxyRepository` (no `ig.ini` required).
`IgStandardConventions.autoDetect` accepts IG layouts and other category/flat / per-type/flat
roots. The CQL-LS `executeCql` fallback uses the same `rootDir` / `modelUri` / context / parameter
semantics as vscode-cql, except `libraryUri` stays the generated `.cql-notebook/<hash>/` dir.

### Assembly and result mapping

`notebookAssembler.ts` and `resultMapper.ts` are pure TypeScript with no `vscode` imports. They are
the primary unit-test surface.

Assembly produces:

- the library source text;
- one segment per cell with its starting line, role, and declared `define` names;
- the generated library name.

The mapper uses the segment table to answer "which cell declared this define?" and "which cell
does this diagnostic line belong to?".

### Language server client

`src/languageServer/` owns the process. It is lazy: the server starts on the first execution (or on
notebook open if `cqlNotebook.startLanguageServerOnOpen` is set).

- `lsLocator.ts` finds Java 17+, resolves a jar path, and downloads the pinned jar from Maven
  Central with SHA-256 verification.
- `languageServerStarter.ts` builds the `Executable` (java, memory, log file, `-jar`, workspace).
- `cqlLanguageClient.ts` owns the `LanguageClient`, exposes `executeCql`, and reports state to the
  status bar.

The client's document selector is currently `file` + `cql` and `untitled` + `cql`. Notebook cell
documents are intentionally excluded: a cell is a fragment, not a valid library, so sending it to
the server would produce noisy diagnostics.

### Cell status bar

The controller records each cell's last-run define values in a store
(`src/notebook/cellStatusStore.ts`) — `evaluated`, `reused` (companion cache hit), or `plain`
(CQL-LS fallback) — and `src/notebook/cellStatusBar.ts` renders them under the cell
(`Numerator = 5 · reused`). Failed runs clear the touched cells' status.

### Debugging

`src/debug/` wires the notebook to the CQL-LS debug server (see [ADR 0010](adr/0010-notebook-debugging.md)).
The cell action **Debug This Define** assembles and writes the library, translates the cell's
`define` lines into assembled-file lines, sets breakpoints there, and launches a DAP session
against the assembled library (`startDebugSession` returns a TCP port; the adapter factory
connects to it). Stepping happens in the assembled file; the Debug Console provides
evaluate/watch. Debug runs use CQL-LS's evaluator, not the companion cache, and pass the
selected test case (DAP `testCaseUri`) so retrieves see the same data as a normal run.

## Execution sequence

```mermaid
sequenceDiagram
    participant User
    participant Controller
    participant Assembler
    participant FS as ".cql-notebook/"
    participant EV as "companion evaluator"
    participant LS as "cql-ls-server"

    User->>Controller: Run cell / Run all
    Controller->>Assembler: assemble(cells, metadata)
    Assembler-->>Controller: source + segments
    Controller->>FS: write <Library>.cql
    Controller->>Controller: plan suffix of defines
    alt companion available
        Controller->>EV: evaluate(sessionId, expressions, invalidate)
        EV->>FS: read <Library>.cql and includes
        EV-->>Controller: evaluated + reused
    else companion failed to start
        Controller->>LS: executeCql(...)
        LS->>FS: read <Library>.cql and includes
        LS-->>Controller: results[].expressions[]
    end
    Controller->>Controller: map suffix defines -> cells
    Controller-->>User: outputs (upstream cells unchanged)
```

## Mapping rules

| Input                                    | Cell              | Output                                        |
| ---------------------------------------- | ----------------- | --------------------------------------------- |
| `define "Foo": ...` in a definition cell | that cell         | `Foo = <value>`                               |
| Bare expression in an expression cell    | that cell         | `__cell_<n>` shown as the value               |
| Compiler/runtime error                   | cell that was run | error output + notification                   |
| Define declared by an `include`d library | not displayed     | available to expressions, not a notebook cell |

A cell that declares multiple defines shows one line per define. A cell with no evaluated defines
shows no output.

## Current limitations

- **No per-cell language features.** Hover, go-to-definition, and diagnostics inside CQL cells are
  not wired to CQL-LS yet. Diagnostics are surfaced from execution, not incrementally.
- **Data is the selected test-case folder.** FHIR retrieves use `IgStandardRepository` on that
  folder (same granularity as vscode-cql). Companion terminology loads without `ig.ini`. If no
  test case is selected, evaluation is system-only (no retrieve source).
- **One FHIR version per notebook.** `metadata.cql.fhirVersion` is `R4` or `R5`; mixing models in
  one notebook is not supported.
- **Suffix evaluation.** Running a cell re-evaluates that cell's defines and every later define;
  earlier cell outputs and the engine expression cache are reused. Compile still uses the full
  assembled library. If an earlier define references a later one, editing the later define does not
  refresh the earlier cell (accepted for v1). A syntax error anywhere still blocks compile.
- **Breakpoints live in the assembled file.** Notebook cells have no breakpoint gutter, so
  debugging steps through the generated library; the Debug This Define action bridges the two by
  translating cell lines. Only one CQL debug session can be active at a time (CQL-LS limit).
- **No cell role UI.** Roles can be set through cell metadata, but there is no command/button yet.
- **No custom renderer.** Outputs are plain text/JSON. FHIR resources will get a dedicated renderer.

## Roadmap

1. **Diagnostics in cells.** Compile a virtual document, map diagnostics to cell ranges, and show
   them through a `DiagnosticCollection`.
2. **FHIR data sources (IG layouts delivered).** Selected test-case folders are the data
   repository for companion and CQL-LS fallback ([ADR 0011](adr/0011-ig-repository-and-data.md)).
   Authoring tooling (create/clone patients from the notebook) remains future work (item 6).
3. **CQL value renderer.** A notebook renderer for `application/vnd.cql.result+json`: resources,
   intervals, quantities, tuples, and lists.
4. **Cell role toggle.** Commands and cell status bar entries for definition vs expression.
5. **Per-cell language features.** The clean path is a CQL-LS notebook/virtual-document command that
   understands cell boundaries, so hover and definitions can work without pretending each cell is
   a library.
6. **Test data authoring.** Create/clone patients and resources from the notebook, reusing the
   conventions of `vscode-cql`.
7. **In-cell stepping.** Debug This Define steps through the assembled library today. Jupyter-style
   run-by-line inside cells would need a debug-capable kernel integration; the CQL-LS debug adapter
   already exists, so this is UI work, not engine work.

## Testing

- `src/test/notebookAssembler.test.ts` covers header generation, declaration detection, expression
  wrapping, line offsets, and define extraction.
- `src/test/resultMapper.test.ts` covers define-to-cell mapping, synthetic expression names, and
  error attribution.
- `src/test/incrementalPlan.test.ts` covers suffix evaluation (run-all vs run-middle).
- `src/test/cellStatusStore.test.ts` and `src/test/statusText.test.ts` cover the value status bar.
- `src/test/breakpointLines.test.ts` covers cell-to-assembly line translation for debug
  breakpoints.
- E2E lives under `e2e/` (see [ADR 0008](adr/0008-testing-strategy.md)).
