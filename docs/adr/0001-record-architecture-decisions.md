# 0001: Record architecture decisions

- **Status:** Accepted
- **Date:** 2026-12-12
- **Deciders:** CQL Notebook maintainers

## Context

CQL Notebook is a new open-source project with several architectural choices that are expensive to
reverse: the on-disk file format, how cells are executed, how the CQL Language Server (CQL-LS) is
integrated, and how upstream code is reused. Contributors and downstream users need to understand
why the project works the way it does.

## Decision

Use Architecture Decision Records in `docs/adr/`. Every significant, hard-to-reverse decision gets
an ADR. Accepted ADRs are not rewritten; they are superseded by a new ADR that references the old
one.

## Consequences

- The rationale behind the architecture is reviewable in pull requests.
- Decision-making has a small documentation cost. We accept it.
- ADRs must be updated when a decision changes, which makes drift visible.

## Alternatives considered

- **No ADRs, rely on commit messages and issues:** rejected because decisions would be scattered
  and hard to find for new contributors.
- **A single living architecture document:** rejected because it tends to be rewritten and loses
  the historical "why".

## Related

- [`docs/adr/README.md`](README.md)
