/** FHIR model versions supported by the CQL Language Server's evaluator. */
export type FhirVersion = 'R4' | 'R5';

/** How a code cell is interpreted during assembly. */
export type CellRole = 'auto' | 'definition' | 'expression';

/** A code cell as seen by the assembler. `index` is the notebook cell index. */
export interface NotebookCellInput {
  index: number;
  value: string;
  /** Explicit role from cell metadata. `auto` or undefined uses the declaration heuristic. */
  role?: CellRole;
}

/** CQL-specific notebook metadata stored at `metadata.cql` in the `.cqlnb` file. */
export interface CqlNotebookMetadata {
  fhirVersion?: FhirVersion;
  libraryName?: string;
  libraryVersion?: string;
  /** Reserved for a future evaluation context (for example a patient id). */
  contextName?: string;
  contextValue?: string;
}

export type ResolvedCellRole = 'definition' | 'expression';

/** Where one source cell landed in the assembled library. All lines are 0-based. */
export interface AssembledSegment {
  cellIndex: number;
  role: ResolvedCellRole;
  /** First line of the cell's source in the assembled library. */
  startLine: number;
  /** First line after the cell's source in the assembled library (exclusive). */
  endLine: number;
  /** `define` names declared by this cell. For expression cells this is the synthetic name. */
  defineNames: string[];
}

/** A CQL library ordering problem detected in notebook cell layout (ADR 0007 / CQL grammar). */
export interface CellOrderViolation {
  cellIndex: number;
  /** The declaration/statement keyword that makes this cell misplaced, when known. */
  keyword?: string;
  message: string;
}

export interface NotebookAssembly {
  libraryName: string;
  libraryVersion: string;
  librarySource: string;
  segments: AssembledSegment[];
}

/** A render-independent description of one cell output. */
export type MappedOutput =
  | { type: 'text'; text: string; mime?: string }
  | { type: 'json'; value: unknown; mime: string }
  | { type: 'error'; error: Error };
