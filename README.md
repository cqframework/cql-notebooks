# CQL Notebook

Jupyter-style notebooks for **HL7 Clinical Quality Language (CQL)**, inside VS Code, powered by
the [CQL Language Server](https://github.com/cqframework/cql-language-server).

A `.cqlnb` notebook mixes Markdown prose with CQL cells. Code cells share one logical CQL library,
so you can write a `using`/`include`/`parameter` preamble, define expressions, and then run
small expression cells to inspect values — all without leaving the notebook.

> **Status: early MVP.** Notebooks open, edit, save, and execute. Rich diagnostics, per-cell
> language features, FHIR test data, and a value renderer are on the roadmap. See
> [`docs/architecture.md`](docs/architecture.md#roadmap).

## Requirements

- VS Code 1.90 or newer
- Java 17 or newer (the CQL Language Server is a Java process)

The extension downloads a pinned `cql-ls-server` jar from Maven Central on first execution, or
uses a local jar if `cqlNotebook.languageServerJar` is set.

## Install

VS Code Marketplace publishing is not set up yet. In the meantime, download a `.vsix` package from [GitHub Releases](https://github.com/cqframework/cql-notebooks/releases) (versioned releases and pre-releases) or grab the rolling [dev snapshot](https://github.com/cqframework/cql-notebooks/releases/tag/dev) built automatically from `main`.

Install the downloaded `.vsix` using either method:

- **VS Code UI:** Open the **Extensions** view (`Ctrl+Shift+X` / `Cmd+Shift+X`), click the **⋯** (Views and More Actions) menu, choose **Install from VSIX...**, and select the downloaded `.vsix` file.
- **CLI:** Run `code --install-extension cql-notebook-<version>.vsix` (or `cql-notebook-dev.vsix` for the dev snapshot).

## Quick start

```bash
git clone https://github.com/cqframework/cql-notebooks.git
cd cql-notebooks
npm install
npm run compile
```

Press `F5` in VS Code to launch an Extension Development Host, then run **CQL Notebook: New CQL
Notebook** from the Command Palette.

A minimal notebook looks like this:

| Cell | Type     | Content                               |
| ---- | -------- | ------------------------------------- |
| 1    | Markdown | `# My first CQL notebook`             |
| 2    | CQL      | `using FHIR version '4.0.1'`          |
| 3    | CQL      | `define "Greeting": 'Hello from CQL'` |
| 4    | CQL      | `"Greeting"`                          |

Run the last cell (or **Run All**) to see the value.

## How execution works

A notebook is **one CQL library**:

1. The controller generates `library <NotebookName> version '<version>'` from notebook metadata.
2. Code cells are concatenated in notebook order.
3. A cell that starts with a CQL declaration (`using`, `include`, `parameter`, `context`,
   `define`, ...) is inserted as a library fragment.
4. Any other cell is treated as an expression and wrapped as
   `define "__cell_<n>": <expression>`.
5. The assembled library is written to a disposable `.cql-notebook/` directory inside the
   workspace and evaluated with the CQL-LS `executeCql` command.
6. Results are mapped back to the cell that declared each `define` and rendered as cell output.

Running a cell evaluates the whole notebook. CQL is declarative, so definitions can reference
definitions that appear later; truncating the library at the selected cell would make valid code
fail depending on where you clicked.

## Notebook format

`.cqlnb` files are Jupyter `nbformat` 4 JSON with CQL metadata:

```json
{
  "nbformat": 4,
  "nbformat_minor": 5,
  "metadata": {
    "kernelspec": { "name": "cql", "display_name": "CQL", "language": "cql" },
    "language_info": { "name": "cql", "file_extension": ".cql" },
    "cql": { "fhirVersion": "R4", "libraryVersion": "1.0.0" }
  },
  "cells": []
}
```

`metadata.cql` is optional. `fhirVersion` defaults to the `cqlNotebook.defaultFhirVersion`
setting. Unknown metadata is preserved.

## Settings

| Setting                                 | Default | Purpose                                                           |
| --------------------------------------- | ------- | ----------------------------------------------------------------- |
| `cqlNotebook.javaPath`                  | `""`    | Java executable or JDK home. Empty uses `JAVA_HOME`, then `PATH`. |
| `cqlNotebook.languageServerJar`         | `""`    | Local `cql-ls-server` jar. Empty downloads the pinned version.    |
| `cqlNotebook.languageServerVersion`     | `5.1.0` | Server version to download.                                       |
| `cqlNotebook.defaultFhirVersion`        | `R4`    | FHIR model used when a notebook does not specify one.             |
| `cqlNotebook.startLanguageServerOnOpen` | `false` | Start Java when a notebook opens.                                 |
| `cqlNotebook.logLevel`                  | `info`  | Extension log verbosity.                                          |

## Project layout

```
src/
  extension.ts                 activation and command wiring
  notebook/
    cqlNotebookSerializer.ts   nbformat <-> NotebookData
    cqlNotebookController.ts   execution lifecycle and output
    notebookAssembler.ts       pure cell -> library assembly (unit-tested)
    resultMapper.ts            results/diagnostics -> cells (unit-tested)
    notebookTypes.ts           protocol and metadata types
  languageServer/
    cqlLanguageClient.ts       LanguageClient lifecycle
    languageServerStarter.ts   Java + jar -> executable
    lsLocator.ts               jar download/cache and Java discovery
    protocol.ts                CQL-LS custom command types
  util/logger.ts
docs/
  architecture.md
  adr/                         architecture decision records
```

## Development

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Useful commands:

```bash
npm run compile       # TypeScript -> dist
npm run watch         # incremental compile
npm test              # unit tests (Node test runner)
npm run package       # build a .vsix
```

Architecture decisions are recorded in [`docs/adr/`](docs/adr/README.md).

## Versioning & Releases

This extension follows the VS Code Marketplace SemVer convention in `package.json`: only numeric `MAJOR.MINOR.PATCH` versions are used, where an **even minor** number indicates a stable release (for example, `0.2.0`) and an **odd minor** number indicates a pre-release (for example, `0.1.0`).

- **Versioned releases (`release.yml`):** Pushing a `vX.Y.Z` tag matching `package.json` validates the version, builds and tests the extension (including the companion JVM evaluator), and creates a draft GitHub Release with the `.vsix` and `SHA256SUMS.txt` attached (marked as a pre-release when `Y` is odd).
- **Dev snapshots (`dev-release.yml`):** Every push to `main` (or manual workflow dispatch) builds a GitHub-only `dev` pre-release snapshot (`cql-notebook-dev.vsix` with version `<base>-dev.<run_number>`) and overwrites the rolling `dev` tag and release.

## Related Projects

CQL Notebook, `vscode-cql`, and `cql-mcp` are independent tools that complement each other as part of a CQL authoring tooling suite for CQL/FHIR developers — you can use any of them on its own, or together across interactive exploration, full library authoring, and AI-assisted workflows.

- [vscode-cql](https://github.com/cqframework/vscode-cql) — The VS Code extension for full CQL library authoring, execution, and debugging, which complements CQL Notebook.
- [cql-mcp](https://github.com/cqframework/cql-mcp) — The Model Context Protocol (MCP) server for agent-driven CQL evaluation and debugging.
- [cql-language-server](https://github.com/cqframework/cql-language-server) — The Java and Language Server Protocol based server that powers this extension.
- [cql-translator](https://github.com/cqframework/clinical_quality_language) — The ELM generation component used in this project.
- [clinical-reasoning](https://github.com/cqframework/clinical-reasoning) — The Java CQL runtime environment used in the extension.

## License

Apache-2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). CQL Notebook builds on the
Clinical Quality Framework ecosystem; upstream attribution is in `NOTICE`.
