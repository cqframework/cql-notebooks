import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { registerCqlDebugSupport } from './debug/cqlDebugAdapter';
import { findJava } from './java/javaEnvironment';
import { CqlLanguageClient } from './languageServer/cqlLanguageClient';
import { formatDetailedError, formatJarResolutionReport } from './languageServer/jarProbe';
import { JarReadinessManager } from './languageServer/jarReadiness';
import { inspectLanguageServerJar } from './languageServer/lsLocator';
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

let jarManager: JarReadinessManager | undefined;
let languageClient: CqlLanguageClient | undefined;
let controller: CqlNotebookController | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel('CQL Notebook');
  logger.initialize(outputChannel);
  context.subscriptions.push(outputChannel);

  logger.info(`Activating CQL Notebook ${context.extension.packageJSON.version}.`);

  jarManager = new JarReadinessManager(context);
  languageClient = new CqlLanguageClient(context, jarManager);
  controller = new CqlNotebookController(context, languageClient, jarManager);
  const notebookController = controller;
  const activeJarManager = jarManager;

  context.subscriptions.push(
    jarManager,
    languageClient,
    controller,
    registerCellStatusBarProvider(controller.cellStatusStore),
    registerCqlDebugSupport({
      client: languageClient,
      resolveTarget: notebook => notebookController.resolveDebugTarget(notebook),
      ensureJarReady: () => {
        const readiness = activeJarManager.refresh();
        if (readiness.state !== 'ready') {
          activeJarManager.notifyNotReady('debug');
          return false;
        }
        return true;
      },
    }),
    registerTestCaseCommands(context),
    vscode.workspace.registerNotebookSerializer(NOTEBOOK_TYPE, new CqlNotebookSerializer(), {
      transientOutputs: false,
    }),
    vscode.commands.registerCommand('cqlNotebook.create', createNotebook),
    vscode.commands.registerCommand('cqlNotebook.restartLanguageServer', restartLanguageServer),
    vscode.commands.registerCommand('cqlNotebook.showLanguageServerLog', showLanguageServerLog),
    vscode.commands.registerCommand('cqlNotebook.showOutput', () => logger.show()),
    vscode.commands.registerCommand('cqlNotebook.diagnoseLanguageServer', () =>
      diagnoseLanguageServer(context),
    ),
    vscode.commands.registerCommand('cqlNotebook.downloadLanguageServerJar', () =>
      activeJarManager.download('command'),
    ),
    vscode.commands.registerCommand('cqlNotebook.selectLanguageServerJar', () =>
      activeJarManager.selectLocalJar(),
    ),
    vscode.commands.registerCommand('cqlNotebook.showJarSetup', () =>
      activeJarManager.showSetupQuickPick(),
    ),
    vscode.commands.registerCommand('cqlNotebook.openSettings', () =>
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        '@ext:cql-notebook.cql-notebook',
      ),
    ),
    vscode.workspace.onDidOpenNotebookDocument(onNotebookOpened),
  );

  for (const notebook of vscode.workspace.notebookDocuments) {
    onNotebookOpened(notebook);
  }
}

export async function deactivate(): Promise<void> {
  logger.info('Deactivating CQL Notebook.');
  await languageClient?.stop();
  languageClient = undefined;
  controller = undefined;
  jarManager = undefined;
}

function onNotebookOpened(notebook: vscode.NotebookDocument): void {
  if (notebook.notebookType !== NOTEBOOK_TYPE) {
    return;
  }

  const activeJarManager = jarManager;
  if (!activeJarManager) {
    return;
  }

  void activeJarManager.prepareForNotebook().then(ready => {
    if (!ready) {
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

async function diagnoseLanguageServer(context: vscode.ExtensionContext): Promise<void> {
  logger.info('=== CQL Notebook: Language Server Diagnostics ===');
  const configuration = vscode.workspace.getConfiguration('cqlNotebook');

  const javaPath = configuration.get<string>('javaPath', '').trim();
  logger.info(`  [java] cqlNotebook.javaPath: ${javaPath || '(not set)'}`);
  logger.info(`  [java] JAVA_HOME: ${process.env.JAVA_HOME?.trim() || '(not set)'}`);
  try {
    const java = await findJava(javaPath);
    logger.info(`  [java] resolved: Java ${java.version} via ${java.source} (${java.executable})`);
  } catch (error) {
    logger.error(`  [java] failed: ${formatDetailedError(error)}`);
  }

  try {
    const report = inspectLanguageServerJar(context);
    for (const line of formatJarResolutionReport(report, 'diagnostics')) {
      if (line.includes('proxy settings detected')) {
        logger.warn(line);
      } else {
        logger.info(line);
      }
    }
  } catch (error) {
    logger.error(`  [jar] diagnostic probe failed: ${formatDetailedError(error)}`);
  }

  const classesDir = path.join(context.extensionPath, 'evaluator', 'classes');
  logger.info(
    `  [companion] classes directory (${classesDir}): ${existsSync(classesDir) ? 'present' : 'missing (CQL-LS fallback will be used)'}`,
  );
  logger.info('=== End Diagnostics ===');
  logger.show();
}
