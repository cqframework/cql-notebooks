import { existsSync, mkdirSync } from 'node:fs';
import * as vscode from 'vscode';
import {
  CloseAction,
  CloseHandlerResult,
  ErrorAction,
  ErrorHandler,
  ErrorHandlerResult,
  ExecuteCommandRequest,
  LanguageClient,
  LanguageClientOptions,
  Message,
  RevealOutputChannelOn,
  State,
} from 'vscode-languageclient/node';
import { findJava } from '../java/javaEnvironment';
import { logger } from '../util/logger';
import { JarReadiness } from './jarProbe';
import { JarReadinessManager } from './jarReadiness';
import { prepareServer } from './languageServerStarter';
import {
  EXECUTE_CQL_COMMAND,
  ExecuteCqlRequest,
  ExecuteCqlResponse,
  GET_VERSION_INFO_COMMAND,
  VersionInfo,
} from './protocol';
import { resolveLanguageServerJar } from './lsLocator';

type ClientState = 'idle' | 'starting' | 'ready' | 'error';

/**
 * Owns the CQL Language Server process and the language client connection.
 *
 * The server is started lazily, the first time a notebook executes (or when the user runs the
 * restart command). Requests are plain `workspace/executeCommand` calls; see `protocol.ts`.
 */
export class CqlLanguageClient implements vscode.Disposable {
  private readonly outputChannel: vscode.OutputChannel;
  private readonly statusBar: vscode.StatusBarItem;
  private readonly jarListener: vscode.Disposable | undefined;
  private jarReadiness: JarReadiness | undefined;
  private client: LanguageClient | undefined;
  private launch: Promise<void> | undefined;
  private state: ClientState = 'idle';
  private logFile: string | undefined;
  private versionInfo: VersionInfo | undefined;
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly jarManager?: JarReadinessManager,
  ) {
    this.outputChannel = vscode.window.createOutputChannel('CQL Language Server');
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.jarReadiness = jarManager?.state;
    this.jarListener = jarManager?.onDidChangeState(readiness => {
      this.jarReadiness = readiness;
      this.updateStatusBar();
    });
    this.updateStatusBar();
    this.statusBar.show();
  }

  /** Starts the server if necessary and returns the connected client. */
  async ensureStarted(): Promise<void> {
    if (this.disposed) {
      throw new Error('The CQL Language Server client has been disposed.');
    }
    if (this.state === 'ready' && this.client) {
      return;
    }

    if (!this.launch) {
      this.launch = this.start().finally(() => {
        this.launch = undefined;
      });
    }
    await this.launch;
  }

  /** Sends an `executeCql` request and returns the server response. */
  async executeCql(request: ExecuteCqlRequest): Promise<ExecuteCqlResponse> {
    await this.ensureStarted();
    const client = this.requireClient();
    const response = (await client.sendRequest(ExecuteCommandRequest.type, {
      command: EXECUTE_CQL_COMMAND,
      arguments: [request],
    })) as ExecuteCqlResponse | null | undefined;

    if (!response || !Array.isArray(response.results)) {
      throw new Error('The CQL Language Server returned an empty response.');
    }

    if (response.versions) {
      this.versionInfo = response.versions;
      this.updateStatusBar();
    }

    return response;
  }

  /** Starts the CQL-LS debug server; resolves to the TCP port. */
  async startDebugSession(): Promise<number> {
    await this.ensureStarted();
    const client = this.requireClient();
    const response = await client.sendRequest(ExecuteCommandRequest.type, {
      command: 'org.opencds.cqf.cql.debug.startDebugSession',
      arguments: [],
    });

    if (typeof response !== 'number' || !Number.isInteger(response) || response <= 0) {
      throw new Error(
        'The CQL Language Server did not return a debug adapter port. ' +
          'Only one CQL debug session can be active at a time.',
      );
    }

    return response;
  }

  /** Restarts the server, for example after changing the jar or Java settings. */
  async restart(): Promise<void> {
    await this.stop();
    this.versionInfo = undefined;
    await this.ensureStarted();
  }

  /** Stops the server process if it is running. Safe to call more than once. */
  async stop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.setState('idle');
    if (!client) {
      return;
    }

    try {
      await client.stop();
      logger.info('CQL Language Server stopped.');
    } catch (error) {
      logger.warn('Failed to stop the CQL Language Server cleanly.', error);
    }
  }

  /** Reveals the language server log, preferring the server's file log when one exists. */
  async showLog(): Promise<void> {
    if (this.logFile && existsSync(this.logFile)) {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(this.logFile));
      await vscode.window.showTextDocument(document, { preview: true });
      return;
    }
    this.outputChannel.show(true);
  }

  dispose(): void {
    this.disposed = true;
    const client = this.client;
    this.client = undefined;
    this.jarListener?.dispose();
    this.statusBar.dispose();
    this.outputChannel.dispose();
    if (client) {
      void client
        .stop()
        .catch(error => logger.warn('Failed to stop the CQL Language Server.', error));
    }
  }

  private async start(): Promise<void> {
    this.setState('starting');

    try {
      const configuration = vscode.workspace.getConfiguration('cqlNotebook');
      const java = await findJava(configuration.get<string>('javaPath', ''));
      logger.info(`Using Java ${java.version} from ${java.source} (${java.executable})`);

      const jarPath = await resolveLanguageServerJar(this.context, 'language server');
      this.jarManager?.refresh();
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workspacePath = workspaceFolder?.uri.fsPath ?? this.getServerWorkspaceDirectory();
      const logDirectory = vscode.Uri.joinPath(this.context.logUri, 'cql-ls').fsPath;
      const prepared = prepareServer({
        javaExecutable: java.executable,
        jarPath,
        workspacePath,
        logDirectory,
      });
      this.logFile = prepared.logFile;

      const clientOptions: LanguageClientOptions = {
        // Notebook cell documents are intentionally excluded: a cell is a fragment of a library,
        // not a valid library, and sending it to the server produces misleading diagnostics.
        documentSelector: [
          { scheme: 'file', language: 'cql' },
          { scheme: 'untitled', language: 'cql' },
        ],
        workspaceFolder,
        outputChannel: this.outputChannel,
        revealOutputChannelOn: RevealOutputChannelOn.Never,
        errorHandler: new ServerErrorHandler(),
      };

      const client = new LanguageClient(
        'cql-notebook',
        'CQL Language Server',
        prepared.executable,
        clientOptions,
      );

      client.onDidChangeState(event => {
        logger.debug(`Language client state: ${State[event.oldState]} -> ${State[event.newState]}`);
        if (event.newState === State.Stopped && this.client === client && !this.disposed) {
          this.client = undefined;
          this.setState('idle');
        }
      });

      logger.info(`Starting CQL Language Server: ${prepared.executable.command}`);
      await client.start();
      this.client = client;
      logger.info('CQL Language Server is ready.');

      this.versionInfo = await this.fetchVersionInfo(client);
      this.setState('ready');
    } catch (error) {
      this.setState('error');
      logger.error('Failed to start the CQL Language Server.', error);
      throw error;
    }
  }

  private async fetchVersionInfo(client: LanguageClient): Promise<VersionInfo | undefined> {
    try {
      const info = (await client.sendRequest(ExecuteCommandRequest.type, {
        command: GET_VERSION_INFO_COMMAND,
        arguments: [],
      })) as VersionInfo | null | undefined;
      if (info) {
        logger.info(
          `CQL Language Server version: ${info.languageServer ?? 'unknown'}; ` +
            `translator: ${info.translator ?? 'unknown'}; engine: ${info.engine ?? 'unknown'}`,
        );
      }
      return info ?? undefined;
    } catch (error) {
      // Version information is cosmetic; an older server may not implement the command.
      logger.debug(`Could not read CQL Language Server version info: ${String(error)}`);
      return undefined;
    }
  }

  private requireClient(): LanguageClient {
    if (!this.client) {
      throw new Error('The CQL Language Server is not running.');
    }
    return this.client;
  }

  private getServerWorkspaceDirectory(): string {
    const directory = vscode.Uri.joinPath(this.context.globalStorageUri, 'ls-workspace').fsPath;
    mkdirSync(directory, { recursive: true });
    return directory;
  }

  private setState(state: ClientState): void {
    this.state = state;
    this.updateStatusBar();
  }

  private updateStatusBar(): void {
    if (this.jarReadiness && this.jarReadiness.state !== 'ready') {
      if (this.jarReadiness.state === 'downloading') {
        this.statusBar.command = 'cqlNotebook.showJarSetup';
        this.statusBar.text = '$(sync~spin) CQL: Downloading jar…';
        this.statusBar.tooltip =
          'Downloading the CQL Language Server jar. Notebook execution is disabled until it is ready. Click for options.';
        return;
      }
      this.statusBar.command = 'cqlNotebook.showJarSetup';
      this.statusBar.text = '$(warning) CQL: Jar required';
      this.statusBar.tooltip = new vscode.MarkdownString(
        [
          '**CQL Language Server jar is not ready**',
          '',
          this.jarReadiness.reason ?? 'No local CQL Language Server jar was found.',
          '',
          'Click to download the jar or select a local jar file.',
        ].join('\n\n'),
      );
      return;
    }

    this.statusBar.command = 'cqlNotebook.showLanguageServerLog';
    switch (this.state) {
      case 'starting':
        this.statusBar.text = '$(sync~spin) CQL';
        this.statusBar.tooltip = 'CQL Language Server is starting…';
        break;
      case 'ready': {
        this.statusBar.text = '$(beaker) CQL';
        const version = this.versionInfo?.languageServer;
        this.statusBar.tooltip = new vscode.MarkdownString(
          [
            '**CQL Language Server**',
            '',
            version ? `Server: ${version}` : undefined,
            this.versionInfo?.translator ? `Translator: ${this.versionInfo.translator}` : undefined,
            this.versionInfo?.engine ? `Engine: ${this.versionInfo.engine}` : undefined,
            '',
            'Click to show the log.',
          ]
            .filter(line => line !== undefined)
            .join('\n\n'),
        );
        break;
      }
      case 'error':
        this.statusBar.text = '$(error) CQL';
        this.statusBar.tooltip = 'CQL Language Server failed to start. Click to show the log.';
        break;
      default:
        this.statusBar.text = '$(beaker) CQL';
        this.statusBar.tooltip = 'CQL Language Server is idle. Click to show the log.';
        break;
    }
  }
}

/**
 * Restarts the server a bounded number of times when it crashes. A server that keeps crashing
 * within a short window is left stopped so the user can inspect the log.
 */
class ServerErrorHandler implements ErrorHandler {
  private restartTimes: number[] = [];

  error(error: Error, message: Message | undefined, count: number | undefined): ErrorHandlerResult {
    logger.error(
      `CQL Language Server error: ${error.message}` +
        (message ? ` (message: ${JSON.stringify(message)})` : '') +
        ` (count: ${count ?? 0}).`,
    );
    return {
      action: count !== undefined && count > 3 ? ErrorAction.Shutdown : ErrorAction.Continue,
    };
  }

  closed(): CloseHandlerResult {
    const now = Date.now();
    this.restartTimes = this.restartTimes.filter(time => now - time < 3 * 60 * 1000);
    this.restartTimes.push(now);

    if (this.restartTimes.length > 5) {
      logger.error('CQL Language Server crashed repeatedly; not restarting.');
      void vscode.window
        .showErrorMessage(
          'The CQL Language Server crashed repeatedly and will not be restarted.',
          'Show Log',
        )
        .then(selection => {
          if (selection === 'Show Log') {
            void vscode.commands.executeCommand('cqlNotebook.showLanguageServerLog');
          }
        });
      return { action: CloseAction.DoNotRestart };
    }

    logger.warn('CQL Language Server stopped unexpectedly; restarting.');
    return { action: CloseAction.Restart };
  }
}
