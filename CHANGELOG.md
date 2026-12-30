# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `.cqlnb` notebook type with a Jupyter nbformat 4 serializer.
- CQL and Markdown cells with syntax highlighting.
- Single-library execution of the whole notebook through the CQL Language Server's `executeCql`
  command.
- Automatic Java 17+ discovery and pinned `cql-ls-server` download with SHA-256 verification.
- Expression cells and definition cells, with results mapped back to the declaring cell.
- Commands to create a notebook, restart the language server, and inspect logs.
- ADR system with initial architecture decisions.
- Unit tests for notebook assembly and result mapping.

[Unreleased]: https://github.com/cqframework/cql-notebooks/commits/main
