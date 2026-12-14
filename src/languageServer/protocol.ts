/**
 * Types for the custom CQL Language Server commands used by CQL Notebook.
 *
 * The wire format mirrors the Kotlin data classes in
 * `org.opencds.cqf.cql.ls.server.command` in cqframework/cql-language-server. Keep field names and
 * nullability in sync with `ExecuteCqlRequest`, `LibraryRequest`, and `ExecuteCqlResponse`.
 */

export const EXECUTE_CQL_COMMAND = 'org.opencds.cqf.cql.ls.executeCql';
export const GET_VERSION_INFO_COMMAND = 'org.opencds.cqf.cql.ls.getVersionInfo';

export interface ParameterRequest {
  parameterName: string;
  parameterType?: string | null;
  parameterValue: string;
}

export interface ModelRequest {
  modelName: string;
  modelUri: string;
}

export interface ContextRequest {
  contextName: string;
  contextValue: string;
}

export interface LibraryRequest {
  libraryName: string;
  libraryUri: string;
  libraryVersion?: string | null;
  terminologyUri?: string | null;
  model?: ModelRequest | null;
  context?: ContextRequest | null;
  parameters: ParameterRequest[];
}

export interface ExecuteCqlRequest {
  fhirVersion: string;
  rootDir: string | null;
  optionsPath: string | null;
  libraries: LibraryRequest[];
}

export interface ExpressionResult {
  name: string;
  value: string;
}

export interface DefaultParameterResult {
  name: string;
  value: string;
}

export interface LibraryResult {
  libraryName: string;
  expressions: ExpressionResult[];
  usedDefaultParameters?: DefaultParameterResult[];
}

export interface VersionInfo {
  translator?: string;
  engine?: string;
  clinicalReasoning?: string;
  languageServer?: string;
}

export interface ExecuteCqlResponse {
  results: LibraryResult[];
  logs: string[];
  versions?: VersionInfo;
}
