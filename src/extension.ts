import * as vscode from 'vscode';
import { registerCqlDebugSupport } from './debug/cqlDebugAdapter';
import { CqlLanguageClient } from './languageServer/cqlLanguageClient';
import { CqlNotebookController } from './notebook/cqlNotebookController';
import { registerCellStatusBarProvider } from './notebook/cellStatusBar';
import { registerTestCaseCommands } from './ig/testCaseSelection';
import {
  createEmptyNotebookData,
  CqlNotebookSerializer,
  NOTEBOOK_TYPE,
} from './notebook/cqlNotebookSerializer';
import { FhirVersion } from './notebook/notebookTypes';
import { logger } from './util/logger';

let languageClient: CqlLanguageClient | undefined;
let controller: CqlNotebookController | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel('CQL Notebook');
  logger.initialize(outputChannel);
  context.subscriptions.push(outputChannel);

  logger.info(`Activating CQL Notebook ${context.extension.packageJSON.version}.`);

  languageClient = new CqlLanguageClient(context);
  controller = new CqlNotebookController(context, languageClient);
  const notebookController = controller;

  context.subscriptions.push(
    languageClient,
    controller,
    registerCellStatusBarProvider(controller.cellStatusStore),
    registerCqlDebugSupport({
      client: languageClient,
      resolveTarget: notebook => notebookController.resolveDebugTarget(notebook),
    }),
    registerTestCaseCommands(context),
    vscode.workspace.registerNotebookSerializer(NOTEBOOK_TYPE, new CqlNotebookSerializer(), {
      transientOutputs: false,
    }),
    vscode.commands.registerCommand('cqlNotebook.create', createNotebook),
    vscode.commands.registerCommand('cqlNotebook.restartLanguageServer', restartLanguageServer),
    vscode.commands.registerCommand('cqlNotebook.showLanguageServerLog', showLanguageServerLog),
    vscode.commands.registerCommand('cqlNotebook.showOutput', () => logger.show()),
    vscode.commands.registerCommand('cqlNotebook.openSettings', () =>
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        '@ext:cql-notebook.cql-notebook',
      ),
    ),
    vscode.workspace.onDidOpenNotebookDocument(maybeStartOnOpen),
  );

  for (const notebook of vscode.workspace.notebookDocuments) {
    maybeStartOnOpen(notebook);
  }
}

export async function deactivate(): Promise<void> {
  logger.info('Deactivating CQL Notebook.');
  await languageClient?.stop();
  languageClient = undefined;
  controller = undefined;
}

function maybeStartOnOpen(notebook: vscode.NotebookDocument): void {
  if (notebook.notebookType !== NOTEBOOK_TYPE) {
    return;
  }
  if (
    !vscode.workspace
      .getConfiguration('cqlNotebook')
      .get<boolean>('startLanguageServerOnOpen', false)
  ) {
    return;
  }

  void languageClient?.ensureStarted().catch(error => {
    logger.error('Failed to start the CQL Language Server on notebook open.', error);
  });
}

async function createNotebook(): Promise<void> {
  const fhirVersion = vscode.workspace
    .getConfiguration('cqlNotebook')
    .get<FhirVersion>('defaultFhirVersion', 'R4');

  try {
    const data = createEmptyNotebookData(fhirVersion);
    const notebook = await vscode.workspace.openNotebookDocument(NOTEBOOK_TYPE, data);
    await vscode.window.showNotebookDocument(notebook);
  } catch (error) {
    logger.error('Could not create a CQL notebook.', error);
    void vscode.window.showErrorMessage(
      `Could not create a CQL notebook: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function restartLanguageServer(): Promise<void> {
  if (!languageClient) {
    return;
  }

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Restarting the CQL Language Server',
        cancellable: false,
      },
      () => languageClient!.restart(),
    );
    void vscode.window.showInformationMessage('The CQL Language Server has been restarted.');
  } catch (error) {
    logger.error('Could not restart the CQL Language Server.', error);
    void vscode.window
      .showErrorMessage(
        `Could not restart the CQL Language Server: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'Show Log',
      )
      .then(selection => {
        if (selection === 'Show Log') {
          void vscode.commands.executeCommand('cqlNotebook.showLanguageServerLog');
        }
      });
  }
}

async function showLanguageServerLog(): Promise<void> {
  await languageClient?.showLog();
}
