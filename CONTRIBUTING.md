# Contributing to CQL Notebook

Thanks for helping make CQL notebooks better. This guide covers the development loop and the
project conventions.

## Prerequisites

- Node.js 20+
- VS Code 1.90+
- Java 17+ (only needed to run the real language server; compilation and unit tests do not need it)

## Set up

```bash
npm install
npm run compile
```

Run the extension:

1. Open this repository in VS Code.
2. Press `F5` (or **Run > Start Debugging**). This launches an Extension Development Host.
3. In the new window, run **CQL Notebook: New CQL Notebook** from the Command Palette.
4. Execute a cell.

The extension resolves Java and downloads `cql-ls-server` into global storage on first execution.
To use a locally built server, set `cqlNotebook.languageServerJar` to the jar path.

## Checks

```bash
npm run compile
npm test
npm run format:check
```

`npm test` compiles TypeScript and runs the pure-logic unit tests with Node's test runner. Tests
must not import `vscode`; keep assembly and mapping code in modules free of the VS Code API.

## Architecture decisions

Significant, hard-to-reverse decisions are recorded as ADRs in [`docs/adr/`](docs/adr/README.md).

- If your change implements a new decision, add an ADR.
- If it contradicts an accepted ADR, add a new ADR that supersedes it; do not rewrite history.
- Reviewers should ask for an ADR when a PR changes the file format, execution semantics, the
  CQL-LS contract, or the licensing/attribution story.

## Code conventions

- Strict TypeScript. Avoid `any` at module boundaries.
- Keep pure logic (`src/notebook/notebookAssembler.ts`, `src/notebook/resultMapper.ts`) free of
  `vscode` imports so it stays unit-testable.
- Prefer the stable VS Code API; do not add proposed APIs without an ADR.
- Keep CQL-LS usage limited to documented commands. If a notebook feature needs a new server
  command, propose it upstream and record the decision here.

## Commits and pull requests

- Keep commits focused and explain the "why" in the message.
- Update `CHANGELOG.md` for user-visible changes.
- Link the relevant ADR or issue in the PR description.
- By contributing, you agree that your contribution is licensed under Apache-2.0.

## Reporting bugs

Include:

- VS Code version and OS;
- extension version;
- the CQL Language Server version (status bar tooltip or **CQL Notebook: Show Language Server
  Log**);
- a minimal `.cqlnb` or the assembled library, if the bug is execution-related;
- the extension log (**CQL Notebook: Show Extension Log**).
