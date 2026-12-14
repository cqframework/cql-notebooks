# 0008: Testing strategy

- **Status:** Accepted
- **Date:** 2026-12-12
- **Deciders:** CQL Notebook maintainers

## Context

The notebook logic has two kinds of behavior:

- pure transformations: assembling cells into a library, mapping results/diagnostics back to cells,
  and serializing nbformat; and
- VS Code and CQL-LS integration: controller lifecycle, language client, Java/jar discovery.

Testing both at the same level would make the suite slow and flaky.

## Decision

- Unit-test pure logic with Node's built-in test runner (`node --test`) after TypeScript
  compilation. No VS Code instance is required.
- Keep assembly and mapping in modules that do not import `vscode`.
- Treat end-to-end tests (Extension Host + a real CQL-LS process) as a later, separate suite. When
  added, they will use `@vscode/test-cli` and be run in CI on Linux with a JDK.
- CI runs `npm ci`, `npm run compile`, `npm test`, and a packaging smoke test.

## Consequences

- Fast feedback for the parts most likely to change.
- Integration regressions are initially caught manually or by type-checking, not tests. We accept
  this for the MVP and track the gap explicitly.
- The module boundary (pure core vs `vscode` adapters) is enforced by convention and review.

## Alternatives considered

- **Only end-to-end tests:** high confidence, but slow, environment-sensitive, and hard to debug.
- **Mocha + VS Code test harness from day one:** matches `vscode-cql`, but adds infrastructure
  before there is an integration surface worth testing.

## Related

- [`CONTRIBUTING.md`](../../CONTRIBUTING.md)
