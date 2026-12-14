# 0010: Notebook debugging via the CQL-LS DAP server

- **Status:** Accepted
- **Date:** 2026-12-13
- **Deciders:** CQL Notebook maintainers

## Context

Notebook evaluation is incremental and cached in the companion JVM (ADR
[0009](0009-companion-incremental-evaluator.md)). Debugging needs the opposite: a full, fresh
evaluation of the assembled library, with breakpoints, stepping, and the Debug Console. CQL-LS 5.1.0
already hosts a Debug Adapter Protocol (DAP) server, started with the LSP command
`org.opencds.cqf.cql.debug.startDebugSession` (no arguments), which returns a TCP port.

VS Code notebook cells have no breakpoint gutter, so the usual “click the line” flow cannot work on
the cell itself. The assembled library file under `.cql-notebook/<sessionHash>/<LibraryName>.cql`
does.

## Decision

Reuse the CQL-LS built-in DAP debug server rather than adding debug to the companion evaluator.

- The extension registers a `DebugAdapterDescriptorFactory` for its own debug type
  `cql-notebook` (amended 2026-12-14: not `cql`, which the CQF CQL extension already registers —
  VS Code allows one factory per type, and sharing the name broke activation when both
  extensions were installed). On each session it calls `startDebugSession` and connects with
  `vscode.DebugAdapterServer(port)`. A failed factory registration disables Debug This Define
  without failing extension activation.
- Debug always evaluates the **whole assembled library** from scratch. It must not reuse the
  companion expression cache.
- Launch is DAP `launch` (not `attach`). Arguments match CQL-LS `DebugLaunchArgs`: `libraryUri` (the
  **file** URI of the assembled `.cql`, not the directory URI used by `executeCql`), `libraryName`,
  `fhirVersion`, and `rootDir`. There is no `noDebug` flag.
- `setBreakpoints` identifies sources by filesystem `source.path`. The server matches that path to
  the launch `libraryUri` with `Path.equals()` (case-insensitive on Windows). Breakpoints must
  therefore be set on the assembled library file, not on the notebook cell document.
- Evaluation starts on `launch` after `configurationDone` (the server gates `launch` until
  configuration is done). The server then runs the library and emits DAP `stopped` at breakpoints
  (streaming) or at each expression snapshot (non-streaming).

v1 UX: a cell action (“Debug This Define”) scans the cell for `define` lines, maps them onto the
assembled file (`segment.startLine + local line`), adds `SourceBreakpoint`s there, and starts
debugging. The user steps through the assembly; the Debug Console provides evaluate/watch.

## Consequences

- One CQL-LS debug session may be active at a time. A second `startDebugSession` fails until the
  first session terminates.
- The assembled file is regenerated per notebook hash. Breakpoints are placed on that generated
  file, which may change when cells are edited and the notebook is re-assembled.
- Cells have no gutter; only defines present in the cell source get breakpoints. Expression cells
  (wrapped as `define "__cell_<n>"` in the assembly) have no define in the cell text, so v1 does
  not stop on them unless the user sets a breakpoint in the assembled file.
- Debugging is independent of companion cache state, which is what we want, but it is slower than
  an incremental cell run.
- We would revisit this if CQL-LS exposed a notebook-aware debug source map, or if we needed to
  debug without writing the assembled file.

## Alternatives considered

- **Debug inside the companion evaluator:** rejected. The companion is an incremental cache; debug
  must evaluate the library fresh. Duplicating DAP there would fork CQL-LS’s adapter.
- **Implement a client-side DAP adapter:** rejected. CQL-LS already implements launch, breakpoints,
  stepping, variables, and evaluate.
- **Breakpoints on notebook cell documents:** rejected. The server keys breakpoints by
  `source.path` of the library file it compiles; cell URIs would never match.

## Related

- [0003](0003-execution-model.md)
- [0004](0004-language-server-integration.md)
- [0009](0009-companion-incremental-evaluator.md)
