# 0006: Licensing and upstream reuse

- **Status:** Accepted
- **Date:** 2026-12-12
- **Deciders:** CQL Notebook maintainers

## Context

CQL Notebook reuses ideas and, in places, adapted source from `cqframework/vscode-cql` and depends
on `cqframework/cql-language-server`. Both are Apache-2.0. The project will be released
open-source.

## Decision

- License CQL Notebook under Apache-2.0.
- Keep the upstream copyright and license notices for adapted code.
- Maintain a `NOTICE` file that names the upstream projects, the license, and what was adapted.
- New files carry the project's standard Apache-2.0 header only where the project convention calls
  for it; the repository-level `LICENSE` and `NOTICE` govern otherwise.
- Do not copy code from projects with incompatible licenses.
- Contributed changes to CQL-LS are made upstream under CQL-LS's own Apache-2.0 terms, not vendored
  into this repository.

## Consequences

- The project can be used and redistributed commercially, consistent with the CQL ecosystem.
- Attribution is a review checklist item when adapting upstream code.
- The `NOTICE` file must be kept current as reuse grows.

## Alternatives considered

- **MIT:** simpler, but diverges from the surrounding ecosystem and complicates adapting
  Apache-2.0 code.
- **No explicit license:** incompatible with open-source release.

## Related

- [`LICENSE`](../../LICENSE)
- [`NOTICE`](../../NOTICE)
