# Architecture Decision Records

This directory records the significant decisions made while building CQL Notebook. We use the
[Architecture Decision Record](https://adr.github.io/) format: short, immutable records of a
decision, the context in which it was made, and its consequences.

## Conventions

- One decision per file, named `NNNN-short-title.md`.
- `Status` is one of `Proposed`, `Accepted`, `Superseded by NNNN`, or `Deprecated`.
- Do not rewrite the history of an accepted decision. Supersede it with a new ADR instead.
- Link related ADRs from the `Related` section.
- Keep the decision text specific enough that a future contributor can tell whether a proposed
  change contradicts it.

## Index

| ADR                                              | Title                                              | Status                                |
| ------------------------------------------------ | -------------------------------------------------- | ------------------------------------- |
| [0001](0001-record-architecture-decisions.md)    | Record architecture decisions                      | Accepted                              |
| [0002](0002-notebook-file-format.md)             | Notebook file format                               | Accepted                              |
| [0003](0003-execution-model.md)                  | Execution model                                    | Accepted (evaluation amended by 0009) |
| [0004](0004-language-server-integration.md)      | CQL Language Server integration                    | Accepted                              |
| [0005](0005-use-vscode-notebook-api.md)          | Use the VS Code Notebook API                       | Accepted                              |
| [0006](0006-licensing-and-upstream-reuse.md)     | Licensing and upstream reuse                       | Accepted                              |
| [0007](0007-cell-roles.md)                       | Cell roles: fragments and expressions              | Accepted                              |
| [0008](0008-testing-strategy.md)                 | Testing strategy                                   | Accepted                              |
| [0009](0009-companion-incremental-evaluator.md)  | Companion incremental evaluator                    | Accepted                              |
| [0010](0010-notebook-debugging.md)               | Notebook debugging via CQL-LS DAP                  | Accepted                              |
| [0011](0011-ig-repository-and-data.md)           | IG repository layout and FHIR data                 | Accepted                              |
| [0012](0012-product-role-and-agent-boundary.md)  | Product role and agent boundary                    | Proposed                              |
| [0013](0013-inline-data-cells-and-precedence.md) | Inline data cells, precedence, and Standalone Mode | Proposed                              |
| [0014](0014-layered-overlay-staging.md)          | Layered per-notebook overlay staging               | Proposed                              |
