import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as vscode from 'vscode';
import { logger } from '../util/logger';
import {
  downloadFileWithDiagnostics,
  fetchTextWithDiagnostics,
  hashFileWithSignal,
  removeQuietly,
} from './jarDownloader';
import {
  formatBytes,
  formatDetailedError,
  formatDuration,
  formatJarResolutionReport,
  formatRate,
  JarCoordinates,
  JarResolutionError,
  JarResolutionReport,
  probeJarLocations,
} from './jarProbe';

// Prevent concurrent callers (language client + companion) from downloading the same jar to the
// same .part file at once, which would corrupt the download.
const inFlightDownloads = new Map<string, Promise<string>>();

const PROGRESS_THROTTLE_MS = 200;

/** Returns true while a download for `cachePath` (or any jar) is currently in flight. */
export function isJarDownloadInProgress(cachePath?: string): boolean {
  if (cachePath) {
    return inFlightDownloads.has(cachePath);
  }
  return inFlightDownloads.size > 0;
}

/**
 * Probes configured and cached jar locations without triggering a download. Useful for diagnostic
 * commands and startup inspection.
 */
export function inspectLanguageServerJar(context: vscode.ExtensionContext): JarResolutionReport {
  const configuration = vscode.workspace.getConfiguration('cqlNotebook');
  const configuredJar = configuration.get<string>('languageServerJar', '');
  const coordinates = readCoordinates(context);
  const requestedVersion = configuration.get<string>('languageServerVersion', coordinates.version);
  const jarDir = vscode.Uri.joinPath(context.globalStorageUri, 'jars').fsPath;
  const httpConfig = vscode.workspace.getConfiguration('http');
  const vscodeProxy = httpConfig.get<string>('proxy', '');
  const vscodeProxySupport = httpConfig.get<string>('proxySupport', '');

  return probeJarLocations({
    configuredJar,
    coordinates,
    requestedVersion,
    jarDir,
    vscodeProxy,
    vscodeProxySupport,
  });
}

/**
 * Resolves a usable `cql-ls-server` jar.
 *
 * Order:
 * 1. `cqlNotebook.languageServerJar`
 * 2. a cached download in extension global storage
 * 3. a fresh download from Maven Central, verified against the pinned SHA-256
 */
export async function resolveLanguageServerJar(
  context: vscode.ExtensionContext,
  caller?: string,
): Promise<string> {
  const coordinates = readCoordinates(context);
  const report = inspectLanguageServerJar(context);

  for (const line of formatJarResolutionReport(report, caller)) {
    if (line.includes('proxy settings detected')) {
      logger.warn(line);
    } else {
      logger.info(line);
    }
  }

  if (report.resolvedPath) {
    return report.resolvedPath;
  }

  if (report.error) {
    throw new JarResolutionError(report.error, 'setting');
  }

  try {
    await fsp.mkdir(report.jarDir, { recursive: true });
  } catch (error) {
    throw new JarResolutionError(
      `Could not create jar cache directory ${report.jarDir}: ${formatDetailedError(error)}`,
      'cache',
      { cause: error },
    );
  }

  const inflight = inFlightDownloads.get(report.cachePath);
  if (inflight) {
    logger.info(
      `[jar] Download already in progress for ${report.cachePath}` +
        (caller ? ` (${caller} waiting on in-flight download)` : ''),
    );
    return inflight;
  }

  const download = downloadLanguageServerJar({ report, coordinates }).finally(() =>
    inFlightDownloads.delete(report.cachePath),
  );
  inFlightDownloads.set(report.cachePath, download);
  return download;
}

async function downloadLanguageServerJar(args: {
  report: JarResolutionReport;
  coordinates: JarCoordinates;
}): Promise<string> {
  const { report, coordinates } = args;
  const { cachePath: jarPath, partialPath: partial, fileName, requestedVersion: version } = report;
  const url = report.downloadUrl;

  if (report.partialSizeBytes !== undefined) {
    logger.info(`[jar] Removing leftover partial file ${partial}`);
  }
  await removeQuietly(partial);

  const abortController = new AbortController();

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `CQL Notebook: downloading CQL Language Server ${version}`,
        cancellable: true,
      },
      async (progress, token) => {
        const cancelListener = token.onCancellationRequested(() => {
          logger.warn('[jar] CQL Language Server download cancelled by user.');
          abortController.abort();
        });

        try {
          let expectedSha256: string;
          if (version === coordinates.version && coordinates.sha256) {
            expectedSha256 = coordinates.sha256;
          } else {
            progress.report({ message: 'Fetching SHA-256 checksum…' });
            logger.info(`[jar] Fetching checksum from ${url}.sha256`);
            expectedSha256 = await fetchTextWithDiagnostics({
              url: `${url}.sha256`,
              signal: abortController.signal,
              logger,
            });
          }

          let lastPercent = 0;
          let lastUiReportAt = 0;

          await downloadFileWithDiagnostics({
            url,
            destination: partial,
            signal: abortController.signal,
            logger,
            onStatus: message => progress.report({ message }),
            onProgress: ({ received, total, elapsedMs }) => {
              const now = Date.now();
              const isComplete = total > 0 && received >= total;
              if (!isComplete && now - lastUiReportAt < PROGRESS_THROTTLE_MS) {
                return;
              }
              lastUiReportAt = now;

              const rate = elapsedMs >= 500 ? `, ${formatRate(received, elapsedMs)}` : '';
              if (total > 0) {
                const percent = Math.min(100, (100 * received) / total);
                const message = `${formatBytes(received)} of ${formatBytes(total)} (${Math.round(
                  percent,
                )}%${rate})`;
                const increment = percent - lastPercent;
                if (increment > 0) {
                  lastPercent = percent;
                  progress.report({ message, increment });
                } else {
                  progress.report({ message });
                }
              } else {
                progress.report({ message: `${formatBytes(received)}${rate}` });
              }
            },
          });

          progress.report({ message: 'Verifying SHA-256 checksum…' });
          logger.info(`[jar] Verifying SHA-256 checksum for ${partial}…`);
          const hashStart = Date.now();
          const actual = await hashFileWithSignal(partial, abortController.signal);
          const expected = expectedSha256.trim().toLowerCase();
          logger.info(
            `[jar] Computed SHA-256 in ${formatDuration(Date.now() - hashStart)}: ${actual}`,
          );
          if (actual.toLowerCase() !== expected) {
            throw new JarResolutionError(
              `Checksum mismatch for ${fileName}: expected ${expected}, got ${actual}.`,
              'verifying',
            );
          }

          progress.report({ message: 'Installing jar…' });
          // Another caller may have won the race; keep the first verified jar.
          if (!isFile(jarPath)) {
            try {
              await fsp.rename(partial, jarPath);
              await fsp.writeFile(`${jarPath}.sha256`, `${actual}\n`, 'utf8');
              logger.info(`[jar] CQL Language Server jar ready: ${jarPath}`);
            } catch (error) {
              throw new JarResolutionError(
                `Failed to install downloaded jar to ${jarPath}: ${formatDetailedError(error)}`,
                'installing',
                { cause: error },
              );
            }
          } else {
            await removeQuietly(partial);
            logger.info(`[jar] CQL Language Server jar already present after download: ${jarPath}`);
          }
        } finally {
          cancelListener.dispose();
        }
      },
    );

    return jarPath;
  } catch (error) {
    await removeQuietly(partial);
    const wrapped = enrichDownloadError(error, report);
    logger.error(
      `[jar] Failed to obtain CQL Language Server jar (stage=${wrapped.stage}).`,
      wrapped,
    );
    throw wrapped;
  }
}

function enrichDownloadError(error: unknown, report: JarResolutionReport): JarResolutionError {
  const base =
    error instanceof JarResolutionError
      ? error
      : new JarResolutionError(
          `Failed to download ${report.fileName} from ${report.downloadUrl}: ${formatDetailedError(
            error,
          )}`,
          'downloading',
          { cause: error },
        );

  if (base.stage === 'cancelled') {
    return base;
  }

  const hints: string[] = [];
  if (report.proxySettings.length > 0) {
    hints.push(
      'Proxy settings were detected, and Node https.get does not tunnel through HTTP proxies automatically.',
    );
  }
  if (report.localHints.length > 0) {
    hints.push(`A local jar was detected at ${report.localHints[0].path}.`);
  }
  hints.push(
    'Set cqlNotebook.languageServerJar to a local cql-ls-server jar, or check the "CQL Notebook" Output channel for details.',
  );

  return new JarResolutionError(
    `${base.message} ${hints.join(' ')}`,
    base.stage,
    base.cause !== undefined ? { cause: base.cause } : undefined,
  );
}

function readCoordinates(context: vscode.ExtensionContext): JarCoordinates {
  const dependency = context.extension.packageJSON?.javaDependencies?.['cql-language-server'];
  if (
    !dependency ||
    typeof dependency.groupId !== 'string' ||
    typeof dependency.artifactId !== 'string' ||
    typeof dependency.version !== 'string'
  ) {
    throw new Error('package.json is missing the cql-language-server javaDependencies entry.');
  }
  return {
    groupId: dependency.groupId,
    artifactId: dependency.artifactId,
    version: dependency.version,
    sha256: typeof dependency.sha256 === 'string' ? dependency.sha256 : undefined,
  };
}

function isFile(filePath: string): boolean {
  try {
    const stats = fs.statSync(filePath);
    return stats.isFile() && stats.size > 0;
  } catch {
    return false;
  }
}
