# 0002: Notebook file format

- **Status:** Accepted
- **Date:** 2026-12-12
- **Deciders:** CQL Notebook maintainers

## Context

A notebook needs a durable on-disk format. Options include a bespoke JSON schema, the Jupyter
`nbformat` schema, or opening real `.ipynb` files. The format must:

- store Markdown and CQL cells plus their outputs;
- have a place for CQL-specific metadata (FHIR version, library name/version, data paths, future
  kernel options);
- be readable and diffable in source control;
- avoid surprising collisions with the Jupyter extension.

## Decision

Use Jupyter `nbformat` 4 JSON as the internal representation, exposed through the `.cqlnb` file
extension. The notebook document type is `cql-notebook`.

CQL-specific metadata lives under `metadata.cql`. Example:

```json
{
  "nbformat": 4,
  "nbformat_minor": 5,
  "metadata": {
    "kernelspec": { "name": "cql", "display_name": "CQL", "language": "cql" },
    "language_info": { "name": "cql", "file_extension": ".cql" },
    "cql": { "fhirVersion": "R4", "libraryVersion": "1.0.0" }
  },
  "cells": []
}
```

Unknown metadata and cell metadata are preserved across a load/save cycle.

## Consequences

- We get a well-specified schema and a familiar shape for contributors and tooling.
- `.cqlnb` does not collide with `.ipynb`, so the Jupyter extension is not drawn into our files.
- We still need a serializer; nbformat is not a free implementation.
- Users cannot simply rename `.ipynb` to `.cqlnb` and expect a CQL kernel to exist. The format is
  compatible in shape, not in kernel availability.
- Jupyter's `execution_count`, `outputs`, `id`, and cell metadata are mapped to and from the VS Code
  Notebook API.

## Alternatives considered

- **Custom minimal JSON:** simpler to author, but we would own a schema with no ecosystem and no
  precedent for outputs.
- **Open `.ipynb` directly:** maximum compatibility, but it collides with the Jupyter extension,
  which also claims `.ipynb`, and implies a CQL Jupyter kernel that does not exist.
- **`.cql` files with cell markers:** diff-friendly, but loses the notebook model and rich outputs.

## Related

- [0003](0003-execution-model.md)
- [0005](0005-use-vscode-notebook-api.md)
