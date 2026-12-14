# 0004: CQL Language Server integration

- **Status:** Accepted
- **Date:** 2026-12-12
- **Deciders:** CQL Notebook maintainers

## Context

CQL Notebook needs parsing, diagnostics, and evaluation. The `cqframework/cql-language-server`
project (CQL-LS) already provides these through the Language Server Protocol plus custom
`workspace/executeCommand` commands. The existing `cqframework/vscode-cql` extension is the
reference client, but it is built as a full-featured editor extension, not as a reusable library.

We must decide whether to depend on that extension, require a user-managed server, or own the
client integration.

## Decision

CQL Notebook owns a small CQL-LS client and bundles a pinned server version.

- We implement the client with `vscode-languageclient`.
- At activation time (lazily, on first execution by default) we locate Java 17+ and a
  `cql-ls-server` jar:
  1. `cqlNotebook.languageServerJar`, if set;
  2. otherwise download the version from `cqlNotebook.languageServerVersion` (default `5.1.0`)
     from Maven Central into extension global storage, with SHA-256 verification.
- We start the server over stdio with a workspace argument and a dedicated log file.
- We use only public, documented CQL-LS commands. The notebook MVP uses
  `org.opencds.cqf.cql.ls.executeCql` and `org.opencds.cqf.cql.ls.getVersionInfo`.
- We do **not** depend on `cqframework.cql`. Depending on it would force its activation model,
  couple us to its internal singleton, and could start two language servers for one workspace.

## Consequences

- The extension controls its own lifecycle, logging, version pinning, and error UX.
- Users do not need to install a separate CQL extension, but they do need Java 17+.
- The first execution can be slow while the jar downloads and Java starts. We mitigate with a
  status bar item and progress reporting.
- We must track CQL-LS releases and test against the pinned version.
- Sharing a workspace with `cqframework.cql` is supported but means two servers may run. We do not
  prevent this; the servers operate independently and both watch the same files.
- We reuse Apache-2.0 code patterns from `vscode-cql` (Java discovery, executable preparation) with
  attribution in `NOTICE` (see [0006](0006-licensing-and-upstream-reuse.md)).

## Alternatives considered

- **Depend on `cqframework.cql`:** less code, but its public API is only an enum, its activation
  event is `workspaceContains:**/*.cql`, and its language client is a private singleton. Reaching
  into its implementation is fragile.
- **Require a user-provided jar:** trivial to implement, but unacceptable onboarding.
- **Invoke the CQL translator/engine as a library from Node:** no Java process, but reimplements a
  large, evolving stack and abandons the language server's diagnostics.

## Related

- [0003](0003-execution-model.md)
- [0006](0006-licensing-and-upstream-reuse.md)
