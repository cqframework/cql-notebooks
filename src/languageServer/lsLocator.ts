import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as https from 'node:https';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as vscode from 'vscode';
import { logger } from '../util/logger';
import { expandHome } from '../util/paths';

const MAVEN_CENTRAL = 'https://repo1.maven.org/maven2';

interface Coordinates {
  groupId: string;
  artifactId: string;
  version: string;
  sha256?: string;
}

/**
 * Resolves a usable `cql-ls-server` jar.
 *
 * Order:
 * 1. `cqlNotebook.languageServerJar`
 * 2. a cached download in extension global storage
 * 3. a fresh download from Maven Central, verified against the pinned SHA-256
 */
export async function resolveLanguageServerJar(context: vscode.ExtensionContext): Promise<string> {
  const configuration = vscode.workspace.getConfiguration('cqlNotebook');
  const configured = configuration.get<string>('languageServerJar', '').trim();
  if (configured) {
    const jarPath = expandHome(configured);
    if (!isFile(jarPath)) {
      throw new Error(`cqlNotebook.languageServerJar does not point to a file: ${configured}`);
    }
    logger.info(`Using CQL Language Server jar from setting: ${jarPath}`);
    return jarPath;
  }

  const coordinates = readCoordinates(context);
  const requestedVersion = configuration
    .get<string>('languageServerVersion', coordinates.version)
    .trim();
  const version = requestedVersion || coordinates.version;
  const fileName = `${coordinates.artifactId}-${version}.jar`;
  const jarDir = vscode.Uri.joinPath(context.globalStorageUri, 'jars').fsPath;
  const jarPath = path.join(jarDir, fileName);

  await fsp.mkdir(jarDir, { recursive: true });
  if (isFile(jarPath)) {
    logger.info(`Using cached CQL Language Server jar: ${jarPath}`);
    return jarPath;
  }

  const url = `${MAVEN_CENTRAL}/${coordinates.groupId.replace(/\./g, '/')}/${
    coordinates.artifactId
  }/${version}/${fileName}`;
  const expectedSha256 =
    version === coordinates.version && coordinates.sha256
      ? coordinates.sha256
      : await fetchText(`${url}.sha256`);

  logger.info(`Downloading CQL Language Server ${version} from ${url}`);
  const partial = `${jarPath}.part`;
  await fsp.rm(partial, { force: true });

  try {
    // The first run downloads a large jar; without a visible notification it looks frozen.
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `CQL Notebook: downloading CQL Language Server ${version}`,
        cancellable: false,
      },
      async progress => {
        await downloadFile(url, partial, 5, (received, total) => {
          const message =
            total > 0 ? `${formatSize(received)} of ${formatSize(total)}` : formatSize(received);
          const increment = total > 0 ? (100 * received) / total : undefined;
          if (increment === undefined || increment <= 100) {
            progress.report(increment === undefined ? { message } : { message, increment });
          }
        });
      },
    );
    const actual = await hashFile(partial);
    if (actual.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
      throw new Error(
        `Checksum mismatch for ${fileName}: expected ${expectedSha256.trim()}, got ${actual}`,
      );
    }
    await fsp.rename(partial, jarPath);
    await fsp.writeFile(`${jarPath}.sha256`, `${actual}\n`, 'utf8');
    logger.info(`CQL Language Server jar ready: ${jarPath}`);
    return jarPath;
  } catch (error) {
    await fsp.rm(partial, { force: true });
    throw error;
  }
}

function readCoordinates(context: vscode.ExtensionContext): Coordinates {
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
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

async function fetchText(url: string, redirects = 5): Promise<string> {
  const response = await httpsGet(url, redirects);
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function downloadFile(
  url: string,
  destination: string,
  redirects = 5,
  onProgress?: (received: number, total: number) => void,
): Promise<void> {
  const response = await httpsGet(url, redirects);
  const total = Number(response.headers['content-length'] ?? 0);
  let received = 0;
  if (onProgress) {
    response.on('data', (chunk: Buffer) => {
      received += chunk.length;
      onProgress(received, total);
    });
  }
  await pipeline(response, fs.createWriteStream(destination));
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${bytes} B`;
}

function httpsGet(url: string, redirects: number): Promise<import('node:http').IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { 'User-Agent': 'cql-notebook-vscode-extension' } },
      response => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          if (redirects <= 0) {
            reject(new Error(`Too many redirects while fetching ${url}`));
            return;
          }
          const next = new URL(response.headers.location, url).toString();
          httpsGet(next, redirects - 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new Error(`HTTP ${status} while fetching ${url}`));
          return;
        }
        resolve(response);
      },
    );
    request.on('error', reject);
    request.setTimeout(60_000, () => {
      request.destroy(new Error(`Timed out while fetching ${url}`));
    });
  });
}
