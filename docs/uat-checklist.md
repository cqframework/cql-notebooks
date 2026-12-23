# UAT checklist

How to acceptance-test a CQL Notebook build before publishing it. Run the automated smoke
first; the manual walk-through covers the user-facing behaviors automation cannot see.

Record VS Code version, Java version, jar path, and pass/fail per scenario. Anything under
"Known limits" is expected behavior, not a bug.

## Prerequisites

- Java 17+ (`java -version`).
- A local `cql-ls-server` 5.1.0 jar (the extension's cached download, or fetch
  `org.opencds.cqf.cql.ls:cql-ls-server:5.1.0` from Maven Central). Export its path as
  `CQL_NOTEBOOK_TEST_JAR` for the build steps below.
- VS Code matching the supported engine (`^1.90.0`).

## 0. Automated smoke

```powershell
npm test
$env:CQL_NOTEBOOK_TEST_JAR = "<path-to-cql-ls-server-5.1.0.jar>"
npm run test:e2e
```

`npm test` compiles the extension and companion and runs the unit suite. `npm run test:e2e`
launches a real Extension Host, opens `samples/hello.cqlnb`, executes it, and asserts the
outputs. Both must be green before manual UAT.

## 1. Package with the companion included

```powershell
$env:CQL_NOTEBOOK_TEST_JAR = "<path-to-cql-ls-server-5.1.0.jar>"
npm run package
```

Check the build log for:

```
[compile:evaluator] Compiled evaluator\src\...\CompanionEvaluator.java -> evaluator\classes
```

**If that line is missing the VSIX has no companion** and every run will silently fall back to
whole-library CQL-LS evaluation (it still works, but incremental reuse never happens).

Install and reload:

```powershell
code --install-extension cql-notebook.vsix
```

The first notebook run takes a few seconds while the companion JVM starts.

## 2. Manual walk-through

| #   | Action                                                                                             | Pass when                                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Command palette → **New CQL Notebook**; add a markdown cell and two define cells                   | Markdown renders; the `.cqlnb` reopens with cells and outputs intact                                                                                                      |
| 2   | **Run All**                                                                                        | Every cell shows `Name = value`; the status bar under each cell shows the value with `· ↻` (evaluated)                                                                    |
| 3   | Edit a downstream define (e.g. `Numerator`), then run **only that cell**                           | The cell refreshes with `· ↻`; later cells also refresh (suffix rule); upstream cells keep their previous output **and now show `· reused`** — this is the headline check |
| 4   | **Run All** again                                                                                  | Everything recomputes; statuses reset to `· ↻`                                                                                                                            |
| 5   | Rename `evaluator/classes` away, reload the window, run a cell                                     | Still executes (CQL-LS fallback), no error message, value badges disappear (plain status)                                                                                 |
| 6   | In an IG project (fixture below): **Select Test Case** from the notebook toolbar                   | Quick pick lists `input/tests/**/{LibraryName}/` folders; the choice survives a window reload (workspace state)                                                           |
| 7   | Run a notebook with `using FHIR`, `context Patient`, and `define "PatientCount": Count([Patient])` | `PatientCount = 1` against the selected patient's folder; **Clear Test Case** → the retrieve fails with a clean error output                                              |
| 8   | Cell action **Debug This Define** on a define cell                                                 | The debug session starts, stops at that define in the assembled file, F10/F11 stepping works, Variables and Debug Console populate, breakpoints are removed after Stop    |
| 9   | **Restart Language Server**, then re-run                                                           | Runs continue to work; the CQL Notebook output channel shows activity (`[companion]` lines are the evaluator's stderr)                                                    |

## IG fixture for scenarios 6–7

```
<root>/ig.ini                                   # igRoot also auto-detects via input/cql
<root>/input/cql/Dep-1.0.0.cql                  # library Dep version '1.0.0'
                                                # define "DepValue": 40
<root>/input/tests/Notebook/pat1/Patient-1.json # R4 Patient, id "pat1"
<root>/input/vocabulary/valueset/               # optional value sets
```

Notebook cells:

```
using FHIR version '4.0.1'
include Dep version '1.0.0'
context Patient
```

```cql
define "Base": Dep."DepValue"
```

```cql
define "PatientCount": Count([Patient])
```

Expected: `Base = 40` (include resolved from `input/cql`) and `PatientCount = 1`
(retrieve served from the selected test-case folder).

## Known limits (expected, not bugs)

- No `· reused` badge after editing a downstream define → the companion is not running; check
  the output channel and that the packaging step compiled it.
- Value sets resolve in companion runs but not in CQL-LS fallback runs → CQL-LS 5.1.0 ignores
  `terminologyUri` without an `ig.ini`-indexed workspace (ADR
  [0011](adr/0011-ig-repository-and-data.md)).
- Debug does not stop on expression cells → no `define` line in the cell to break on (ADR
  [0010](adr/0010-notebook-debugging.md)).
- Editing a later define does not refresh an earlier define that references it → accepted
  suffix-rule caveat (ADR [0009](adr/0009-companion-incremental-evaluator.md)).
- `config.json` parameters currently merge at the global level only.

## 3. UAT feedback tracking

During UAT sessions with clinical informaticists (CIs), capture observations across two tracks to
guide roadmap prioritization:

- **Authoring friction (feeds `cql-mcp` / agent skills):** Note where CIs stall on CQL syntax,
  FHIR resource structure, profile constraints, or test-case setup.
- **Verification & sharing value (feeds `cql-notebook`):** Note where CIs get the most value from
  tweaking inputs, inspecting live cell outputs, debugging defines, or sharing runnable notebooks
  (guiding renderer, inline data, and sign-off snapshot priorities).
