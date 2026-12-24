# Companion evaluator protocol

NDJSON over stdin/stdout. One JSON object per line. stderr is logs only.

The companion is a **stateful** JVM process owned by this extension. CQL-LS stays **stateless**.

## Request

```json
{
  "id": "1",
  "op": "evaluate",
  "sessionId": "notebook-hash",
  "libraryDir": "C:/path/to/.cql-notebook/abc",
  "libraryName": "Hello",
  "libraryVersion": "1.0.0",
  "expressions": ["Numerator", "Ratio"],
  "invalidate": ["Numerator", "Ratio"],
  "reset": false,
  "fhirVersion": "R4"
}
```

| Field                            | Meaning                                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                             | Correlation id; echoed on the response.                                                                                                                                                                                                                                                                                       |
| `op`                             | `evaluate` or `close`.                                                                                                                                                                                                                                                                                                        |
| `sessionId`                      | One session per notebook. Same id reuses the engine and expression cache.                                                                                                                                                                                                                                                     |
| `libraryDir`                     | Directory containing `<libraryName>.cql` (already written by the extension).                                                                                                                                                                                                                                                  |
| `libraryName` / `libraryVersion` | CQL library identifier.                                                                                                                                                                                                                                                                                                       |
| `expressions`                    | Names to evaluate. Empty or omitted = all top-level expression defs (not functions).                                                                                                                                                                                                                                          |
| `invalidate`                     | Names to evict from the expression cache **before** evaluate.                                                                                                                                                                                                                                                                 |
| `reset`                          | If true, drop the session engine (new compile + empty cache).                                                                                                                                                                                                                                                                 |
| `clearCache`                     | Optional. If true (and `reset` is false), clear expression and function caches on the warm session without rebuilding the engine or repositories.                                                                                                                                                                             |
| `fhirVersion`                    | `R4` or `R5`. Used for the FHIR context when data is requested.                                                                                                                                                                                                                                                               |
| `igRoot`                         | Optional. IG root directory or file URI. When `<igRoot>/ig.ini` exists, initializes `IGContext` and `NpmProcessor` for NPM package models, libraries, and namespaces.                                                                                                                                                         |
| `modelUri`                       | Optional. **File URI of the data root** (IG Publisher: the test-case folder, e.g. `input/tests/{Lib}/{patientId}`). Present → the engine is built with `IgStandardRepository(FhirContext, modelUri)` so `[Retrieve]` works. Absent → system-only engine (retrieves fail).                                                     |
| `terminologyDir`                 | Optional. Directory whose `vocabulary/` subfolder serves ValueSet/CodeSystem searches (IG Publisher: the `input` dir). Served through `ProxyRepository` terminology routing, mirroring CQL-LS `CqlEvaluator.createRepository`.                                                                                                |
| `includePaths`                   | Optional. Extra directories to register as library source providers (IG Publisher: `input/cql`), so `include`s resolve beyond the generated dir.                                                                                                                                                                              |
| `context`                        | Optional `{ contextName, contextValue }`, e.g. `Patient` / a test-case id.                                                                                                                                                                                                                                                    |
| `parameters`                     | Optional list of `{ name, type?, value }`. `value` is a **CQL literal expression** (same convention as CQL-LS `ParameterRequest`); `type` containing `DateTime` triggers date-literal coercion (`@2024-01-01` → `@2024-01-01T`). Evaluated with a throwaway `__ParamEval__` library, mirroring CQL-LS `parseParameterValues`. |

`close` only needs `id`, `op`, `sessionId`.

## Response

```json
{
  "id": "1",
  "ok": true,
  "libraryName": "Hello",
  "expressions": [{ "name": "Numerator", "value": "5", "cached": false }],
  "evaluated": ["Numerator"],
  "reused": ["IPop", "Denominator"],
  "logs": [],
  "timingsMs": {
    "session": 0.12,
    "hash": 0.35,
    "compile": 1.24,
    "evict": 0.04,
    "params": 0.01,
    "evaluate": 3.45,
    "total": 5.31
  }
}
```

On failure:

```json
{ "id": "1", "ok": false, "error": "message", "logs": [] }
```

- `cached: true` means the value came from the engine expression cache without re-running that define.
- `reused` is names that were still cached after invalidation (typically upstream defines).
- `evaluated` is names actually computed this request.
- `timingsMs` reports phase durations in milliseconds (`session`, `hash`, `compile`, `evict`, `params`, `evaluate`, `total`).

## Session rules

1. First `evaluate` for a `sessionId` creates `LibraryManager` + `CqlEngine` with **expression caching enabled**.
2. The CQL file is the source of truth. If its bytes change, clear that library from `LibraryManager.compiledLibraries` and re-resolve.
3. Evict `invalidate` names from `engine.getCache().getExpressions()` for this library, or clear both `expressions` and `functionResults` on the existing warm session when `clearCache` is true (and `reset` is false). Also clear `functionResults` when `reset` is true or when any invalidated name is a function.
4. Then `engine.evaluate` with `EvaluationParams.LibraryParams.Builder.expressions(names)`.
5. Keep the same engine across requests so upstream defines remain cached.
6. The engine is rebuilt when `fhirVersion`, `igRoot`, `modelUri`, `terminologyDir`, `libraryDir`, `libraryName`, `libraryVersion`, or `includePaths` changes. `context` and `parameters` are per-request: the engine clears cached expressions itself when evaluation inputs change.
7. `close` or process exit drops the session.

## Classpath

```
java -cp <classesDir>;<cql-ls-server-5.1.0.jar> org.cqlnotebook.evaluator.CompanionEvaluator
```

`cql-ls-server` is the fat jar already used by the language client. Do not add other Java dependencies.

## Library source

Register a `LibrarySourceProvider` that loads `<libraryDir>/<libraryName>.cql` (unversioned filename, matching the extension). Fall back to `<libraryName>-<version>.cql`. Convert file text with `org.opencds.cqf.cql.ls.core.utility.Converters.stringToSource` if needed.

Path type for `DefaultLibrarySourceProvider` is `kotlinx.io.files.Path`, which on JVM is constructed from `java.io.File`.
