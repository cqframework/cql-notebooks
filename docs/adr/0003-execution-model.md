# 0003: Execution model

- **Status:** Accepted (evaluation amended by 0009)
- **Date:** 2026-12-12
- **Deciders:** CQL Notebook maintainers

## Context

CQL is a declarative, library-oriented language. A library declares its model, includes,
parameters, context, and named expressions (`define`). The CQL Language Server evaluates a
_library_, not an arbitrary snippet: `org.opencds.cqf.cql.ls.executeCql` takes a library name, a
library root URI, and returns the evaluated top-level expressions.

Notebooks, by contrast, are usually experienced as a sequence of cells with shared state. We need
an execution model that is useful for authoring while fitting CQL's semantics and the current
CQL-LS command surface.

## Decision

A notebook is one logical CQL library. Code cells are concatenated, in notebook order, into a
single synthetic library and evaluated as a unit.

- The serializer/controller generates a library header (`library <Name> version '<Version>'`)
  from notebook metadata.
- Cells whose first meaningful token is a CQL declaration (`using`, `include`, `parameter`,
  `context`, `define`, `codesystem`, `valueset`, `code`, `concept`, `library`) are inserted
  verbatim as fragments.
- Other cells are treated as expressions and wrapped as
  `define "__cell_<n>": <expression>` (see [0007](0007-cell-roles.md)).
- The assembled source is written to a per-notebook file in a generated `.cql-notebook/`
  directory, then evaluated with `executeCql`.
- Results are mapped back to the declaring cell by `define` name. Synthetic expression defines are
  mapped to their cell and rendered as the cell's value.
- A run always evaluates the whole notebook. Running one cell updates that cell's output; it does
  not truncate the library, because CQL definitions may freely reference definitions that appear
  later in the document.

## Consequences

- The model matches CQL: no hidden state, no ordering-dependent REPL semantics.
- Full-notebook evaluation is simpler and more predictable than incremental kernels.
- Cells cannot be evaluated in isolation; a syntax error anywhere prevents the whole run.
- Cell order matters for declarations (`using`/`include`/`parameter` must precede `define`s), which
  mirrors the CQL grammar.
- The generated library needs a workspace-relative temporary directory for include resolution. The
  directory is disposable and git-ignored by convention (see below).
- Local `include` resolution works when the notebook lives inside a workspace folder, because the
  generated root is inside that folder. Notebooks outside a workspace fall back to global storage
  and can still resolve bundled/npm libraries but not workspace-local ones.
- We will revisit this if incremental evaluation becomes a requirement; that likely needs a new
  CQL-LS command rather than client-side tricks.

## Alternatives considered

- **One library per cell:** clean isolation, but sharing definitions requires qualified references
  (`Cell_0.Foo`) and boilerplate in every cell. It does not feel like a notebook.
- **Sequential implicit includes:** each cell includes all previous cells. CQL requires qualified
  references for included definitions, so unqualified use of earlier definitions would not work.
- **Evaluate only up to the selected cell:** breaks forward references and produces surprising
  failures for a declarative language.

## Related

- [0002](0002-notebook-file-format.md)
- [0004](0004-language-server-integration.md)
- [0007](0007-cell-roles.md)
- [0009](0009-companion-incremental-evaluator.md) amends evaluation (suffix of notebook order);
  assembly in this ADR is unchanged.
