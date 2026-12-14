# 0005: Use the VS Code Notebook API

- **Status:** Accepted
- **Date:** 2026-12-12
- **Deciders:** CQL Notebook maintainers

## Context

We need a notebook-style authoring surface for CQL. VS Code offers the stable Notebook API
(`NotebookSerializer`, `NotebookController`, `NotebookCellOutput`, optional renderers) and the
older custom-editor/Webview approach. A Webview gives total control but reimplements editing,
Markdown rendering, find, undo, accessibility, and the extension host boundary.

## Decision

Build on the stable VS Code Notebook API, targeting VS Code 1.90+.

- `contributes.notebooks` registers the `cql-notebook` type for `*.cqlnb`.
- A `NotebookSerializer` reads and writes nbformat JSON.
- A `NotebookController` with `supportedLanguages = ['cql']` executes cells.
- Outputs use core-renderable MIME types (`text/plain`, `application/json`, error outputs) plus a
  namespaced `application/vnd.cql.result+json` payload for a future custom renderer.
- We do not use proposed APIs. Features that require proposed APIs wait.

## Consequences

- We inherit VS Code's cell editing, Markdown rendering, diffing, accessibility, and keyboard UX.
- The controller/serializer boundary is a natural test seam: assembly and result mapping are pure
  TypeScript and unit-testable without VS Code.
- We cannot customize the notebook chrome as freely as a Webview.
- Notebook cell documents are not sent to CQL-LS in the MVP, because a fragment is not a valid
  library and would produce misleading diagnostics. Editor features (hover, diagnostics) inside
  cells are a follow-up; see the roadmap in `docs/architecture.md`.
- A custom renderer for CQL values (FHIR resources, intervals, quantities) will be added as a
  separate notebook renderer contribution without changing this decision.

## Alternatives considered

- **Custom editor + Webview:** rejected for the amount of editor infrastructure we would have to
  rebuild and maintain.
- **Markdown preview with code fences:** rejected because execution, outputs, and per-cell state
  are first-class requirements.
- **Jupyter extension + CQL kernel:** rejected for now; it would mean implementing a Jupyter kernel
  protocol server in Java/Kotlin and does not use the CQL-LS command surface directly.

## Related

- [0002](0002-notebook-file-format.md)
- [0003](0003-execution-model.md)
