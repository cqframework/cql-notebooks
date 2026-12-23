import * as vscode from 'vscode';
import { CqlLanguageClient } from '../languageServer/cqlLanguageClient';
import { logger } from '../util/logger';
import { CQL_DEBUG_TYPE, CqlDebugTarget } from './cqlDebugTarget';
import { debugDefine, releaseDebugDefineBreakpoints } from './debugDefineCommand';

export {
  CQL_DEBUG_TYPE,
  launchArgsFromTarget,
  type CqlDebugCellSegment,
  type CqlDebugLaunchArgs,
  type CqlDebugTarget,
} from './cqlDebugTarget';

/**
 * Registers the CQL debug adapter (TCP server started via CQL-LS `startDebugSession`) and the
 * notebook "Debug This Define" command.
 */
export function registerCqlDebugSupport(args: {
  client: CqlLanguageClient;
  resolveTarget: (notebook: vscode.NotebookDocument) => Promise<CqlDebugTarget | undefined>;
  ensureJarReady?: () => boolean;
}): vscode.Disposable {
  const disposables: vscode.Disposable[] = [];
  const factory: vscode.DebugAdapterDescriptorFactory = {
    async createDebugAdapterDescriptor(): Promise<vscode.DebugAdapterDescriptor> {
      const port = await args.client.startDebugSession();
      return new vscode.DebugAdapterServer(port);
    },
  };

  // A registration failure (for example another extension owns the type) must not take down
  // extension activation: notebook execution still works, only Debug This Define becomes
  // unavailable and says so.
  try {
    disposables.push(vscode.debug.registerDebugAdapterDescriptorFactory(CQL_DEBUG_TYPE, factory));
  } catch (error) {
    logger.warn(
      `Could not register the ${CQL_DEBUG_TYPE} debug adapter factory; Debug This Define will not work.`,
      error,
    );
  }

  disposables.push(
    vscode.debug.onDidTerminateDebugSession(session => {
      if (session.type === CQL_DEBUG_TYPE) {
        releaseDebugDefineBreakpoints();
      }
    }),
    vscode.commands.registerCommand('cqlNotebook.debugDefine', (cell: vscode.NotebookCell) => {
      if (args.ensureJarReady && !args.ensureJarReady()) {
        return;
      }
      return debugDefine(cell, args.resolveTarget);
    }),
  );

  return vscode.Disposable.from(...disposables);
}
