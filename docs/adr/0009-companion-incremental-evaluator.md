# 0009: Companion incremental evaluator

- **Status:** Accepted
- **Date:** 2026-12-12
- **Deciders:** CQL Notebook maintainers

## Context

ADR [0003](0003-execution-model.md) treats a notebook as one CQL library: cells are concatenated,
written under `.cql-notebook/<hash>/<Name>.cql`, and evaluated as a unit. That assembly model still
holds. What no longer holds is **whole-library evaluation on every cell run**.

CQL-LS `executeCql` is a stateless command: each call compiles and evaluates the named library with
no session or expression cache the client can reuse. Asking CQL-LS to grow session/cache APIs would
couple this extension to a language-server change we do not own and would make the server stateful.

The engine already caches expression results (`CqlEngine` with expression caching enabled). There is
no public evict API; eviction is done by mutating `CqlEngine.getCache().getExpressions()`. Incremental
runs need a long-lived engine that keeps that map.

Compile still needs the **full** assembled library so forward references type-check. Only
**evaluation** should be a suffix of notebook order: the run cell's defines and every define that
appears later; earlier (upstream) defines stay in the cache and their cell outputs are left alone.

## Decision

Keep CQL-LS **stateless**. Do not add session or cache APIs to CQL-LS.

Incremental notebook execution lives in a **companion JVM process** owned by this extension. The
companion reuses the pinned `cql-ls-server` 5.1.0 fat jar as classpath (the same engine CQL-LS
uses). The wire protocol is NDJSON over stdin/stdout, documented in
[`evaluator/PROTOCOL.md`](../../evaluator/PROTOCOL.md).

A notebook remains **one CQL library**. ADR 0003 assembly is unchanged: concatenate cells, write
`.cql-notebook/<hash>/<Name>.cql`. Compile always uses that full library.

When the user runs a cell:

1. Assemble and write the full library (forward references still compile).
2. Plan a **suffix** of notebook-order defines: the run cell's defines and every define that
   appears later.
3. Ask the companion to evaluate those names, invalidating them in the expression cache first
   (`CqlEngine.getCache().getExpressions()`). Do **not** re-evaluate earlier defines; reuse previous
   cell outputs and the engine cache.
4. Map results onto the suffix cells only. Leave upstream cell outputs alone.

If the companion fails to start, fall back to CQL-LS `executeCql` (full-library evaluation).

**Caveat (accepted for v1):** if an earlier define references a later one, editing the later define
and re-running that later cell will not refresh the earlier cell. That matches the suffix rule.

This ADR amends **evaluation**, not assembly. Do not treat it as a rewrite of 0003.

## Consequences

- Cell runs stay fast when only a suffix of defines changes; upstream outputs stay on screen.
- The extension owns a second JVM (companion) in addition to CQL-LS. Both share the same fat jar.
- Cache eviction is an internal engine map mutation until CQL-LS/engine expose a public API.
- Syntax errors still fail compile of the whole library; evaluation of a suffix cannot proceed if
  the assembled source does not compile.
- Forward-reference cells that depend on later defines can go stale under the suffix rule (v1).
- We would revisit this if CQL-LS later offered a supported session/cache command, or if the
  forward-ref caveat becomes a product requirement.

## Alternatives considered

- **Make CQL-LS stateful (session/cache APIs):** rejected. The language server stays a stateless
  LSP process; incremental evaluation is this extension's problem.
- **@cqframework/cql (CQL.js) for v1:** rejected. A second engine would diverge from CQL-LS
  semantics and the pinned 5.1.0 jar.
- **fqm-execution / cql-execution (MADiE):** rejected. Different runtime, different FHIR/model
  wiring, not the engine CQL-LS uses.
- **Extension-only output cache without an engine cache:** rejected. Reusing displayed text without
  keeping `CqlEngine` expression results would re-evaluate upstream work or show values the engine
  did not reuse.

## Related

- [0003](0003-execution-model.md) (assembly; evaluation amended here)
- [0004](0004-language-server-integration.md)
- [0007](0007-cell-roles.md)
- [0008](0008-testing-strategy.md)
- [`evaluator/PROTOCOL.md`](../../evaluator/PROTOCOL.md)
