/**
 * Types for the companion evaluator NDJSON protocol. See `evaluator/PROTOCOL.md`.
 */

export type FhirVersion = 'R4' | 'R5';

export interface EvaluateRequest {
  id: string;
  op: 'evaluate';
  sessionId: string;
  libraryDir: string;
  libraryName: string;
  libraryVersion: string;
  /** Names to evaluate. Empty or omitted = all top-level expression defs. */
  expressions?: string[];
  /** Names to evict from the expression cache before evaluate. */
  invalidate?: string[];
  /** If true, drop the session engine (new compile + empty cache). */
  reset?: boolean;
  fhirVersion?: FhirVersion;
  /** File URI of the selected test-case folder (FHIR data root). */
  modelUri?: string;
  /** Directory used as the terminology root (typically `{igRoot}/input`). */
  terminologyDir?: string;
  /** Extra CQL library source directories (typically `{igRoot}/input/cql`). */
  includePaths?: string[];
  /** Evaluation context, usually `{ contextName: 'Patient', contextValue: <folder name> }`. */
  context?: { contextName: string; contextValue: string };
  /** Parameter overrides as CQL literal expressions. */
  parameters?: { name: string; type?: string; value: string }[];
}

export interface CloseRequest {
  id: string;
  op: 'close';
  sessionId: string;
}

export type CompanionRequest = EvaluateRequest | CloseRequest;

export interface ExpressionValue {
  name: string;
  value: string;
  /** True when the value came from the engine expression cache. */
  cached?: boolean;
}

export interface EvaluateSuccessResponse {
  id: string;
  ok: true;
  libraryName: string;
  expressions: ExpressionValue[];
  evaluated?: string[];
  reused?: string[];
  logs?: string[];
}

export interface EvaluateErrorResponse {
  id: string;
  ok: false;
  error: string;
  logs?: string[];
}

export type EvaluateResponse = EvaluateSuccessResponse | EvaluateErrorResponse;
