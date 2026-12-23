import * as fs from 'node:fs';
import * as path from 'node:path';
import { expandHome } from '../util/paths';

export const MAVEN_CENTRAL = 'https://repo1.maven.org/maven2';

export interface JarCoordinates {
  groupId: string;
  artifactId: string;
  version: string;
  sha256?: string;
}

export type ProbeStatus =
  'found' | 'missing' | 'not-a-file' | 'empty' | 'unreadable' | 'not-configured';

export interface JarCandidateProbe {
  source: string;
  path?: string;
  status: ProbeStatus;
  sizeBytes?: number;
  detail: string;
}

export interface ProxyDiagnostic {
  source: string;
  value: string;
}

export interface JarResolutionReport {
  requestedVersion: string;
  pinnedVersion: string;
  fileName: string;
  jarDir: string;
  cachePath: string;
  partialPath: string;
  partialSizeBytes?: number;
  downloadUrl: string;
  probes: JarCandidateProbe[];
  localHints: JarCandidateProbe[];
  /** Value of VS Code's `http.proxySupport` setting, if available. */
  vscodeProxySupport?: string;
  proxySettings: ProxyDiagnostic[];
  resolvedPath?: string;
  resolvedSource?: 'setting' | 'cache';
  /** Populated when a configured path is invalid and resolution must stop. */
  error?: string;
}

export type JarResolutionStage =
  | 'setting'
  | 'cache'
  | 'checksum-fetch'
  | 'connecting'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'cancelled';

export class JarResolutionError extends Error {
  constructor(
    message: string,
    readonly stage: JarResolutionStage,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'JarResolutionError';
  }
}

export type JarReadinessState = 'ready' | 'downloading' | 'missing' | 'error';

export interface JarReadiness {
  state: JarReadinessState;
  jarPath?: string;
  source?: 'setting' | 'cache';
  reason?: string;
  report: JarResolutionReport;
}

/**
 * Pure state-machine evaluation of whether the CQL Language Server jar is ready for notebook
 * execution.
 */
export function evaluateJarReadiness(args: {
  report: JarResolutionReport;
  downloading: boolean;
  lastError?: string;
}): JarReadiness {
  if (args.report.resolvedPath) {
    return {
      state: 'ready',
      jarPath: args.report.resolvedPath,
      source: args.report.resolvedSource,
      report: args.report,
    };
  }
  if (args.downloading) {
    return {
      state: 'downloading',
      reason: `Downloading ${args.report.fileName} from ${args.report.downloadUrl}`,
      report: args.report,
    };
  }
  if (args.report.error) {
    return {
      state: 'error',
      reason: args.report.error,
      report: args.report,
    };
  }
  if (args.lastError) {
    return {
      state: 'error',
      reason: args.lastError,
      report: args.report,
    };
  }
  return {
    state: 'missing',
    reason: `${args.report.fileName} is not installed locally yet.`,
    report: args.report,
  };
}

export interface ProbeJarInput {
  configuredJar: string;
  coordinates: JarCoordinates;
  requestedVersion: string;
  jarDir: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  vscodeProxy?: string;
  vscodeProxySupport?: string;
}

/**
 * Inspects all jar resolution inputs and produces a structured diagnostic report without
 * performing any network I/O or mutating disk state.
 */
export function probeJarLocations(input: ProbeJarInput): JarResolutionReport {
  const version = input.requestedVersion.trim() || input.coordinates.version;
  const fileName = `${input.coordinates.artifactId}-${version}.jar`;
  const cachePath = path.join(input.jarDir, fileName);
  const partialPath = `${cachePath}.part`;
  const downloadUrl = mavenArtifactUrl(input.coordinates, version);
  const env = input.env ?? process.env;
  const probes: JarCandidateProbe[] = [];

  let resolvedPath: string | undefined;
  let resolvedSource: 'setting' | 'cache' | undefined;
  let error: string | undefined;

  const configured = input.configuredJar.trim();
  if (!configured) {
    probes.push({
      source: 'cqlNotebook.languageServerJar',
      status: 'not-configured',
      detail: 'not set',
    });
  } else {
    const expanded = expandHomeWithBase(configured, input.homeDir);
    const probe = probeFile('cqlNotebook.languageServerJar', expanded);
    probes.push(probe);
    if (probe.status === 'found') {
      resolvedPath = expanded;
      resolvedSource = 'setting';
    } else {
      error =
        `cqlNotebook.languageServerJar (${configured}) is not a usable jar file: ${probe.detail}. ` +
        'Update or clear cqlNotebook.languageServerJar in settings.';
    }
  }

  const cacheProbe = probeFile('global storage cache', cachePath);
  probes.push(cacheProbe);
  if (!resolvedPath && !error && cacheProbe.status === 'found') {
    resolvedPath = cachePath;
    resolvedSource = 'cache';
  }

  const partialProbe = probeFile('partial download', partialPath);
  const partialSizeBytes =
    partialProbe.status === 'found' || partialProbe.status === 'empty'
      ? partialProbe.sizeBytes
      : undefined;

  const localHints = collectLocalHints({
    coordinates: input.coordinates,
    version,
    fileName,
    env,
    homeDir: input.homeDir,
    excludePaths: new Set([resolvedPath, cachePath].filter((p): p is string => Boolean(p))),
  });

  const proxySettings = detectProxySettings(env, input.vscodeProxy);

  return {
    requestedVersion: version,
    pinnedVersion: input.coordinates.version,
    fileName,
    jarDir: input.jarDir,
    cachePath,
    partialPath,
    partialSizeBytes,
    downloadUrl,
    probes,
    localHints,
    vscodeProxySupport: input.vscodeProxySupport?.trim() || undefined,
    proxySettings,
    resolvedPath,
    resolvedSource,
    error,
  };
}

/** Builds the Maven Central URL for a jar coordinate and version. */
export function mavenArtifactUrl(coordinates: JarCoordinates, version: string): string {
  const fileName = `${coordinates.artifactId}-${version}.jar`;
  return `${MAVEN_CENTRAL}/${coordinates.groupId.replace(/\./g, '/')}/${
    coordinates.artifactId
  }/${version}/${fileName}`;
}

/** Formats a resolution report as human-readable diagnostic lines for the output channel. */
export function formatJarResolutionReport(report: JarResolutionReport, caller?: string): string[] {
  const header = caller
    ? `Resolving CQL Language Server jar (requested by ${caller}, version=${report.requestedVersion}, pinned=${report.pinnedVersion})`
    : `Resolving CQL Language Server jar (version=${report.requestedVersion}, pinned=${report.pinnedVersion})`;
  const lines: string[] = [header];

  for (const probe of report.probes) {
    const location = probe.path ? ` (${probe.path})` : '';
    lines.push(`  [jar] ${probe.source}${location}: ${probe.status} — ${probe.detail}`);
  }

  if (report.partialSizeBytes !== undefined) {
    lines.push(
      `  [jar] leftover partial download present (${report.partialPath}, ${formatBytes(
        report.partialSizeBytes,
      )}); will be cleaned up before retrying`,
    );
  }

  if (report.resolvedPath) {
    lines.push(`  [jar] selected (${report.resolvedSource}): ${report.resolvedPath}`);
    return lines;
  }

  if (report.error) {
    lines.push(`  [jar] resolution stopped: ${report.error}`);
    return lines;
  }

  for (const hint of report.localHints) {
    lines.push(
      `  [jar] hint: found local jar via ${hint.source} at ${hint.path} (${hint.detail}) — set cqlNotebook.languageServerJar to reuse it without downloading`,
    );
  }

  if (report.proxySettings.length > 0) {
    const summary = report.proxySettings.map(p => `${p.source}=${p.value}`).join(', ');
    lines.push(
      `  [jar] proxy settings detected (${summary}); Node https.get does not tunnel through HTTP proxies automatically — if download hangs or fails, download manually or set cqlNotebook.languageServerJar`,
    );
  }
  if (report.vscodeProxySupport) {
    lines.push(`  [jar] vscode http.proxySupport=${report.vscodeProxySupport}`);
  }

  lines.push(`  [jar] no local jar selected; will download from ${report.downloadUrl}`);
  return lines;
}

export function detectProxySettings(
  env: NodeJS.ProcessEnv,
  vscodeProxy?: string,
): ProxyDiagnostic[] {
  const found: ProxyDiagnostic[] = [];
  const keys = [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
    'NO_PROXY',
    'no_proxy',
  ];
  for (const key of keys) {
    const raw = env[key]?.trim();
    if (raw) {
      found.push({ source: `env:${key}`, value: redactProxyCredentials(raw) });
    }
  }
  const trimmedVscode = vscodeProxy?.trim();
  if (trimmedVscode) {
    found.push({ source: 'vscode:http.proxy', value: redactProxyCredentials(trimmedVscode) });
  }
  return found;
}

export function redactProxyCredentials(value: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '';
      return parsed.toString().replace('***@', '***@');
    }
    return value;
  } catch {
    return value.replace(/\/\/[^/@\s]+@/, '//***@');
  }
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${bytes} B`;
}

export function formatDuration(ms: number): string {
  if (ms >= 60_000) {
    const minutes = Math.floor(ms / 60_000);
    const seconds = ((ms % 60_000) / 1000).toFixed(1);
    return `${minutes}m ${seconds}s`;
  }
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  return `${Math.max(0, Math.round(ms))}ms`;
}

export function formatRate(bytes: number, elapsedMs: number): string {
  if (elapsedMs <= 0 || bytes <= 0) {
    return '0 B/s';
  }
  const bytesPerSecond = (bytes * 1000) / elapsedMs;
  return `${formatBytes(bytesPerSecond)}/s`;
}

/**
 * Formats an error with Node network metadata (`code`, `syscall`, `hostname`, `address`, `port`),
 * nested `cause`, and `AggregateError.errors` so network failures never appear blank.
 */
export function formatDetailedError(error: unknown, depth = 0): string {
  if (depth > 3) {
    return String(error);
  }
  if (error instanceof Error) {
    const extras: string[] = [];
    const sys = error as NodeJS.ErrnoException & {
      hostname?: string;
      address?: string;
      port?: number | string;
    };
    if (sys.code) {
      extras.push(`code=${sys.code}`);
    }
    if (sys.syscall) {
      extras.push(`syscall=${sys.syscall}`);
    }
    if (sys.hostname) {
      extras.push(`hostname=${sys.hostname}`);
    }
    if (sys.address) {
      extras.push(`address=${sys.address}${sys.port !== undefined ? `:${sys.port}` : ''}`);
    }

    const baseMessage = error.message ? `${error.name}: ${error.message}` : error.name;
    const header = extras.length > 0 ? `${baseMessage} (${extras.join(', ')})` : baseMessage;
    const parts = [header];

    if (error instanceof AggregateError && Array.isArray(error.errors) && error.errors.length > 0) {
      const sub = error.errors.map(item => formatDetailedError(item, depth + 1)).join('; ');
      parts.push(`errors=[${sub}]`);
    }

    const cause = (error as { cause?: unknown }).cause;
    if (cause !== undefined) {
      parts.push(`caused by ${formatDetailedError(cause, depth + 1)}`);
    }

    return parts.join(' — ');
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function probeFile(source: string, filePath: string): JarCandidateProbe {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) {
      const kind = stats.isDirectory() ? 'directory' : 'non-regular file';
      return {
        source,
        path: filePath,
        status: 'not-a-file',
        detail: `path exists but is a ${kind}`,
      };
    }
    if (stats.size === 0) {
      return {
        source,
        path: filePath,
        status: 'empty',
        sizeBytes: 0,
        detail: 'file exists but is empty (0 B)',
      };
    }
    return {
      source,
      path: filePath,
      status: 'found',
      sizeBytes: stats.size,
      detail: `${formatBytes(stats.size)}`,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        source,
        path: filePath,
        status: 'missing',
        detail: `not found (${code})`,
      };
    }
    return {
      source,
      path: filePath,
      status: 'unreadable',
      detail: formatDetailedError(error),
    };
  }
}

function collectLocalHints(args: {
  coordinates: JarCoordinates;
  version: string;
  fileName: string;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  excludePaths: Set<string>;
}): JarCandidateProbe[] {
  const candidates: Array<{ source: string; filePath: string }> = [];

  const envJar = args.env.CQL_NOTEBOOK_TEST_JAR?.trim();
  if (envJar) {
    candidates.push({
      source: 'env:CQL_NOTEBOOK_TEST_JAR',
      filePath: expandHomeWithBase(envJar, args.homeDir),
    });
  }

  const home = args.homeDir ?? expandHome('~');
  if (home) {
    const m2Path = path.join(
      home,
      '.m2',
      'repository',
      ...args.coordinates.groupId.split('.'),
      args.coordinates.artifactId,
      args.version,
      args.fileName,
    );
    candidates.push({ source: 'local Maven repository (~/.m2)', filePath: m2Path });
  }

  const hints: JarCandidateProbe[] = [];
  for (const candidate of candidates) {
    if (args.excludePaths.has(candidate.filePath)) {
      continue;
    }
    const probe = probeFile(candidate.source, candidate.filePath);
    if (probe.status === 'found') {
      hints.push(probe);
    }
  }
  return hints;
}

function expandHomeWithBase(value: string, homeDir?: string): string {
  if (!homeDir) {
    return expandHome(value);
  }
  if (value === '~') {
    return homeDir;
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(homeDir, value.slice(2));
  }
  return value;
}
