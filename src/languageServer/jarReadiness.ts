import * as path from 'node:path';
import * as vscode from 'vscode';
import { logger } from '../util/logger';
import {
  evaluateJarReadiness,
  formatDetailedError,
  JarReadiness,
  JarResolutionError,
  probeFile,
} from './jarProbe';
import {
  inspectLanguageServerJar,
  isJarDownloadInProgress,
  resolveLanguageServerJar,
} from './lsLocator';

const NOTIFY_COOLDOWN_MS = 2_000;

/**
 * Tracks whether the `cql-ls-server` jar is ready on disk, coordinates background downloads when a
 * notebook opens, and provides setup prompts when a user attempts to run before the jar is ready.
 */
export class JarReadinessManager implements vscode.Disposable {
  private readonly onDidChangeStateEmitter = new vscode.EventEmitter<JarReadiness>();
  readonly onDidChangeState: vscode.Event<JarReadiness> = this.onDidChangeStateEmitter.event;

  private readonly disposables: vscode.Disposable[] = [];
  private current: JarReadiness;
  private lastError: string | undefined;
  private activeDownload: Promise<string | undefined> | undefined;
  private lastBlockedNoticeAt = 0;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.current = this.computeReadiness();
    this.disposables.push(
      this.onDidChangeStateEmitter,
      vscode.workspace.onDidChangeConfiguration(event => {
        if (
          event.affectsConfiguration('cqlNotebook.languageServerJar') ||
          event.affectsConfiguration('cqlNotebook.languageServerVersion')
        ) {
          this.lastError = undefined;
          this.refresh();
        }
      }),
    );
  }

  /** Latest computed jar readiness snapshot. */
  get state(): JarReadiness {
    return this.current;
  }

  /** Re-probes disk state and emits an event if readiness changed. */
  refresh(): JarReadiness {
    const next = this.computeReadiness();
    if (hasReadinessChanged(this.current, next)) {
      this.current = next;
      this.onDidChangeStateEmitter.fire(next);
    } else {
      this.current = next;
    }
    return next;
  }

  /**
   * Prepares the jar when a CQL notebook opens. Starts a background download if the jar is missing;
   * never blocks notebook opening. Resolves to `true` once the jar is ready.
   */
  async prepareForNotebook(): Promise<boolean> {
    const readiness = this.refresh();
    if (readiness.state === 'ready') {
      return true;
    }
    if (readiness.state === 'downloading' && this.activeDownload) {
      return (await this.activeDownload) !== undefined;
    }
    if (readiness.report.error) {
      logger.warn(
        `[jar] Notebook opened while configured jar is invalid: ${readiness.report.error}`,
      );
      this.promptConfiguredJarInvalid(readiness.report.error);
      return false;
    }
    if (readiness.state === 'error') {
      // A download already failed in this session; don't auto-retry on every open notebook.
      return false;
    }

    return (await this.download('notebook open')) !== undefined;
  }

  /** Starts (or joins) downloading the pinned CQL-LS jar into global storage. */
  async download(caller = 'user request'): Promise<string | undefined> {
    const readiness = this.refresh();
    if (readiness.state === 'ready') {
      return readiness.jarPath;
    }
    if (readiness.report.error) {
      this.promptConfiguredJarInvalid(readiness.report.error);
      return undefined;
    }
    if (this.activeDownload) {
      return this.activeDownload;
    }

    this.lastError = undefined;
    const promise = this.runDownload(caller).finally(() => {
      if (this.activeDownload === promise) {
        this.activeDownload = undefined;
      }
      this.refresh();
    });
    this.activeDownload = promise;
    this.refresh();
    return promise;
  }

  /** Lets the user pick an existing local `cql-ls-server` jar and saves it to settings. */
  async selectLocalJar(): Promise<string | undefined> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      openLabel: 'Use CQL Language Server Jar',
      title: 'Select a local cql-ls-server JAR file',
      filters: { 'JAR files': ['jar'] },
    });
    const selected = picked?.[0]?.fsPath;
    if (!selected) {
      return undefined;
    }

    const probe = probeFile('selected jar', selected);
    if (probe.status !== 'found') {
      void vscode.window.showErrorMessage(`Selected jar is not usable: ${probe.detail}`);
      return undefined;
    }

    await vscode.workspace
      .getConfiguration('cqlNotebook')
      .update('languageServerJar', selected, vscode.ConfigurationTarget.Global);
    this.lastError = undefined;
    const updated = this.refresh();
    logger.info(`[jar] User selected local jar: ${selected} (${probe.detail})`);

    if (updated.state === 'ready') {
      void vscode.window.showInformationMessage(
        `CQL Language Server jar is ready (${path.basename(selected)}). You can now run notebook cells.`,
      );
      return updated.jarPath;
    }
    return undefined;
  }

  /**
   * Informs the user that a notebook run or debug launch was blocked because the jar is not ready,
   * with direct actions to resolve it.
   */
  notifyNotReady(action: 'run' | 'debug'): void {
    const readiness = this.refresh();
    const verb = action === 'debug' ? 'debug' : 'run';
    logger.warn(
      `[jar] Blocked notebook ${verb}: jar is not ready (state=${readiness.state}` +
        (readiness.reason ? `, reason=${readiness.reason}` : '') +
        ').',
    );

    const now = Date.now();
    if (now - this.lastBlockedNoticeAt < NOTIFY_COOLDOWN_MS) {
      return;
    }
    this.lastBlockedNoticeAt = now;

    if (readiness.state === 'downloading') {
      void vscode.window
        .showInformationMessage(
          `CQL Notebook cannot ${verb} yet: the CQL Language Server jar is still downloading. Wait for it to finish, or select a local jar.`,
          'Select Local Jar…',
          'Show Log',
        )
        .then(selection => this.handleActionSelection(selection));
      return;
    }

    if (readiness.report.error) {
      this.promptConfiguredJarInvalid(readiness.report.error);
      return;
    }

    const detail = readiness.reason ? ` (${readiness.reason})` : '';
    void vscode.window
      .showWarningMessage(
        `CQL Notebook cannot ${verb} until the CQL Language Server jar is ready${detail}`,
        'Download Jar',
        'Select Local Jar…',
        'Show Log',
      )
      .then(selection => this.handleActionSelection(selection));
  }

  /** Shows a quick pick for jar setup actions (triggered from the status bar when not ready). */
  async showSetupQuickPick(): Promise<void> {
    const readiness = this.refresh();
    const items: Array<vscode.QuickPickItem & { action: string }> = [];

    if (readiness.state !== 'downloading') {
      items.push({
        label: '$(cloud-download) Download CQL Language Server Jar',
        description: `v${readiness.report.requestedVersion}`,
        detail: readiness.report.downloadUrl,
        action: 'Download Jar',
      });
    }
    items.push(
      {
        label: '$(folder-opened) Select Local Jar…',
        description: 'Set cqlNotebook.languageServerJar',
        detail:
          readiness.report.localHints[0]?.path !== undefined
            ? `Hint: detected ${readiness.report.localHints[0].path}`
            : 'Choose an already-downloaded cql-ls-server .jar file on disk',
        action: 'Select Local Jar…',
      },
      {
        label: '$(pulse) Diagnose Language Server Setup',
        description: 'Inspect Java, jar paths, and proxy settings',
        action: 'Diagnose',
      },
      {
        label: '$(output) Show Extension Log',
        description: 'Open the CQL Notebook output channel',
        action: 'Show Log',
      },
      {
        label: '$(gear) Open Settings',
        description: 'Configure cqlNotebook.languageServerJar',
        action: 'Open Settings',
      },
    );

    const chosen = await vscode.window.showQuickPick(items, {
      title: 'CQL Language Server Jar Setup',
      placeHolder:
        readiness.state === 'downloading'
          ? 'Jar download is currently in progress…'
          : 'The notebook cannot run until a CQL Language Server jar is ready',
    });
    if (chosen) {
      await this.handleActionSelection(chosen.action);
    }
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  private async runDownload(caller: string): Promise<string | undefined> {
    try {
      const jarPath = await resolveLanguageServerJar(this.context, caller);
      this.lastError = undefined;
      this.refresh();
      void vscode.window.showInformationMessage(
        `CQL Language Server jar is ready (${path.basename(jarPath)}). You can now run notebook cells.`,
      );
      return jarPath;
    } catch (error) {
      const cancelled = error instanceof JarResolutionError && error.stage === 'cancelled';
      const message = error instanceof Error ? error.message : formatDetailedError(error);
      this.lastError = message;
      this.refresh();

      if (cancelled) {
        void vscode.window
          .showInformationMessage(
            'CQL Language Server jar download was cancelled. Select a local jar or retry before running cells.',
            'Download Jar',
            'Select Local Jar…',
          )
          .then(selection => this.handleActionSelection(selection));
      } else {
        void vscode.window
          .showErrorMessage(
            `Could not download the CQL Language Server jar: ${message}`,
            'Retry Download',
            'Select Local Jar…',
            'Show Log',
          )
          .then(selection => this.handleActionSelection(selection));
      }
      return undefined;
    }
  }

  private promptConfiguredJarInvalid(error: string): void {
    void vscode.window
      .showErrorMessage(
        `CQL Notebook cannot run: ${error}`,
        'Select Local Jar…',
        'Open Settings',
        'Show Log',
      )
      .then(selection => this.handleActionSelection(selection));
  }

  private async handleActionSelection(selection: string | undefined): Promise<void> {
    switch (selection) {
      case 'Download Jar':
      case 'Retry Download':
        await this.download('user retry');
        break;
      case 'Select Local Jar…':
        await this.selectLocalJar();
        break;
      case 'Diagnose':
        await vscode.commands.executeCommand('cqlNotebook.diagnoseLanguageServer');
        break;
      case 'Show Log':
        await vscode.commands.executeCommand('cqlNotebook.showOutput');
        break;
      case 'Open Settings':
        await vscode.commands.executeCommand('cqlNotebook.openSettings');
        break;
    }
  }

  private computeReadiness(): JarReadiness {
    const report = inspectLanguageServerJar(this.context);
    const downloading =
      this.activeDownload !== undefined || isJarDownloadInProgress(report.cachePath);
    return evaluateJarReadiness({
      report,
      downloading,
      lastError: this.lastError,
    });
  }
}

function hasReadinessChanged(prev: JarReadiness, next: JarReadiness): boolean {
  return prev.state !== next.state || prev.jarPath !== next.jarPath || prev.reason !== next.reason;
}
