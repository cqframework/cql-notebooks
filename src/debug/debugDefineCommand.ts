import * as vscode from 'vscode';
import { defineBreakpointLines } from './breakpointLines';
import { CqlDebugTarget, launchArgsFromTarget } from './cqlDebugTarget';

const trackedBreakpoints: vscode.Breakpoint[] = [];

/** Removes SourceBreakpoints this command added for the last debug launch. */
export function releaseDebugDefineBreakpoints(): void {
  if (trackedBreakpoints.length === 0) {
    return;
  }
  vscode.debug.removeBreakpoints(trackedBreakpoints.splice(0));
}

/**
 * Cell-title command: set breakpoints on this cell's `define`s in the assembled library and
 * launch the CQL-LS DAP debug server against that file.
 */
export async function debugDefine(
  cell: vscode.NotebookCell,
  resolveTarget: (notebook: vscode.NotebookDocument) => Promise<CqlDebugTarget | undefined>,
): Promise<void> {
  if (!cell || cell.kind !== vscode.NotebookCellKind.Code) {
    return;
  }

  try {
    const target = await resolveTarget(cell.notebook);
    if (!target) {
      void vscode.window.showErrorMessage('Could not assemble the notebook for debugging.');
      return;
    }

    const segment = target.segments.find(entry => entry.cellIndex === cell.index);
    if (!segment) {
      void vscode.window.showErrorMessage('This cell is not part of the assembled library.');
      return;
    }

    const defines = defineBreakpointLines({
      cellSource: cell.document.getText(),
      cellStartLine: segment.startLine,
    });

    releaseDebugDefineBreakpoints();
    const breakpoints = defines.map(
      define =>
        new vscode.SourceBreakpoint(
          new vscode.Location(target.assembledFile, new vscode.Position(define.line, 0)),
        ),
    );
    if (breakpoints.length > 0) {
      vscode.debug.addBreakpoints(breakpoints);
      trackedBreakpoints.push(...breakpoints);
    }

    const folder =
      vscode.workspace.getWorkspaceFolder(cell.notebook.uri) ??
      vscode.workspace.getWorkspaceFolder(target.assembledFile);
    const started = await vscode.debug.startDebugging(folder, launchArgsFromTarget(target));
    if (!started) {
      releaseDebugDefineBreakpoints();
      void vscode.window.showErrorMessage('Could not start the CQL debug session.');
    }
  } catch (error) {
    releaseDebugDefineBreakpoints();
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`Could not start CQL debugging: ${message}`);
  }
}
