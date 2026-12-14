import * as vscode from 'vscode';

/** DAP debugger type contributed in `package.json`. */
export const CQL_DEBUG_TYPE = 'cql-notebook';

/**
 * Why not `cql`: VS Code allows one DebugAdapterDescriptorFactory per debug type, and the
 * CQF CQL extension registers one for `cql`. Sharing the name made this extension's
 * activation fail with both extensions installed, so we own a distinct type.
 */
export const CQL_DEBUG_TYPE_RATIONALE =
  'The CQF CQL extension already registers the cql debug type; cql-notebook avoids that collision.';

/** Where one notebook cell landed in the assembled library. `startLine` is 0-based. */
export interface CqlDebugCellSegment {
  cellIndex: number;
  startLine: number;
}

/**
 * Everything needed to launch CQL-LS debugging against an assembled notebook library.
 *
 * DAP `launch` arguments (see CQL-LS `DebugLaunchArgs`): `libraryUri` is the **file** URI of the
 * `.cql` library (not the parent directory used by `executeCql`), plus `libraryName`,
 * `fhirVersion`, and optional `rootDir`. There is no `noDebug` flag and no `libraries[]` array.
 */
export interface CqlDebugTarget {
  /** Assembled `<LibraryName>.cql` written under `.cql-notebook/<hash>/`. */
  assembledFile: vscode.Uri;
  libraryName: string;
  fhirVersion: string;
  /** URI string of the assembled-library directory; DAP `rootDir`. */
  rootDir: string | null;
  /**
   * File URI of the selected test-case folder, when the notebook has IG data. Sent as DAP
   * `testCaseUri` so debug retrieves see the same patient as a normal run (ADR 0011).
   */
  testCaseUri?: string;
  segments: readonly CqlDebugCellSegment[];
}

/** Fields sent on the DAP `launch` request (CQL-LS `DebugLaunchArgs`). */
export interface CqlDebugLaunchArgs {
  type: typeof CQL_DEBUG_TYPE;
  request: 'launch';
  name: string;
  libraryUri: string;
  libraryName: string;
  fhirVersion: string;
  rootDir?: string;
  testCaseUri?: string;
}

export function launchArgsFromTarget(target: CqlDebugTarget): CqlDebugLaunchArgs {
  const args: CqlDebugLaunchArgs = {
    type: CQL_DEBUG_TYPE,
    request: 'launch',
    name: `CQL: ${target.libraryName}`,
    libraryUri: target.assembledFile.toString(),
    libraryName: target.libraryName,
    fhirVersion: target.fhirVersion,
  };
  if (target.rootDir) {
    args.rootDir = target.rootDir;
  }
  if (target.testCaseUri) {
    args.testCaseUri = target.testCaseUri;
  }
  return args;
}
