import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as dns from 'node:dns';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  formatBytes,
  formatDetailedError,
  formatDuration,
  formatRate,
  JarResolutionError,
  JarResolutionStage,
} from './jarProbe';

export interface DownloadLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface DownloadProgress {
  received: number;
  total: number;
  elapsedMs: number;
}

export type DownloadTransport = 'auto' | 'fetch' | 'curl' | 'node-http';

export interface DownloadOptions {
  url: string;
  destination: string;
  redirects?: number;
  /** Timeout waiting for TCP/TLS connection and HTTP response headers (ms). */
  connectTimeoutMs?: number;
  /** Timeout with zero bytes received while streaming the response body (ms). */
  idleTimeoutMs?: number;
  /** Interval after which a warning is logged if no bytes arrive (ms). */
  stallWarnMs?: number;
  /** Minimum interval between progress log lines (ms). */
  logIntervalMs?: number;
  /** Abort signal to cancel an in-flight download. */
  signal?: AbortSignal;
  logger?: DownloadLogger;
  onStatus?: (message: string) => void;
  onProgress?: (progress: DownloadProgress) => void;
  /** HTTP transport selection; defaults to `'auto'` (`fetch` with `curl` and direct IPv4 fallback). */
  transport?: DownloadTransport;
  /** Optional `fetch` implementation override (primarily for unit testing). */
  fetchImpl?: typeof fetch;
}

const DEFAULT_REDIRECTS = 5;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_STALL_WARN_MS = 15_000;
const DEFAULT_LOG_INTERVAL_MS = 10_000;
const DNS_PREFLIGHT_TIMEOUT_MS = 5_000;

/**
 * Errors marked here represent definitive protocol/URL/HTTP status rejections that must not
 * trigger a fallback retry on another transport.
 */
const nonFallbackErrors = new WeakSet<JarResolutionError>();

function markNoFallback(error: JarResolutionError): JarResolutionError {
  nonFallbackErrors.add(error);
  return error;
}

/**
 * Performs a non-fatal preflight DNS lookup for diagnostic logging before opening a connection.
 * Skipped for IP literals and capped at 5 seconds.
 */
export async function logDnsLookup(
  url: string,
  logger?: DownloadLogger,
  signal?: AbortSignal,
): Promise<void> {
  if (!logger || signal?.aborted) {
    return;
  }
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return;
  }
  const cleanHost = hostname.replace(/^\[|\]$/g, '');
  if (!cleanHost || net.isIP(cleanHost) !== 0) {
    return;
  }

  const start = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const lookupPromise = dns.promises.lookup(cleanHost, { all: true });
    // Prevent unhandled rejection if timeout/abort wins the race and lookup rejects later.
    lookupPromise.catch(() => undefined);

    const timeoutOrAbortPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`DNS lookup timed out after ${formatDuration(DNS_PREFLIGHT_TIMEOUT_MS)}`));
      }, DNS_PREFLIGHT_TIMEOUT_MS);
      if (signal) {
        onAbort = () => reject(new Error('DNS lookup aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    const addresses = await Promise.race([lookupPromise, timeoutOrAbortPromise]);
    const elapsed = formatDuration(Date.now() - start);
    if (addresses.length === 0) {
      logger.warn(`[jar] DNS lookup for ${cleanHost} returned no addresses (${elapsed})`);
      return;
    }
    const formatted = addresses.map(entry => `${entry.address} (IPv${entry.family})`).join(', ');
    logger.info(`[jar] DNS lookup ${cleanHost} -> ${formatted} in ${elapsed}`);
  } catch (error) {
    if (signal?.aborted) {
      return;
    }
    logger.warn(
      `[jar] DNS lookup for ${cleanHost} failed (${formatDuration(Date.now() - start)}): ${formatDetailedError(error)}`,
    );
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (onAbort && signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

const AUTO_FETCH_CONNECT_CAP_MS = 10_000;
const CURL_POLL_INTERVAL_MS = 500;
const MAX_CURL_STDERR_BYTES = 16 * 1024;

class CurlNotFoundError extends Error {
  constructor(binary: string, cause?: unknown) {
    super(`System curl binary '${binary}' was not found (ENOENT).`, { cause });
    this.name = 'CurlNotFoundError';
  }
}

/** Fetches a small UTF-8 text payload (such as a `.sha256` sidecar) with timeout and logging. */
export async function fetchTextWithDiagnostics(options: {
  url: string;
  redirects?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  logger?: DownloadLogger;
  transport?: DownloadTransport;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const transport = options.transport ?? 'auto';
  const redirects = options.redirects ?? DEFAULT_REDIRECTS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const allowHttp = options.url.startsWith('http://');

  await logDnsLookup(options.url, options.logger, options.signal);

  if (options.signal?.aborted) {
    throw new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled');
  }

  if (transport === 'curl') {
    try {
      return await fetchTextWithCurl({
        url: options.url,
        redirects,
        connectTimeoutMs,
        idleTimeoutMs,
        signal: options.signal,
        logger: options.logger,
        allowHttp,
      });
    } catch (error) {
      if (error instanceof CurlNotFoundError) {
        throw new JarResolutionError(error.message, 'checksum-fetch', { cause: error });
      }
      throw error;
    }
  }

  let connection: ConnectedResponse;
  if (transport === 'node-http') {
    connection = await nodeHttpConnectWithDiagnostics({
      url: options.url,
      redirects,
      connectTimeoutMs,
      signal: options.signal,
      logger: options.logger,
      stage: 'checksum-fetch',
      allowHttp,
    });
  } else {
    const fetchImpl =
      options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined);

    if (transport === 'fetch') {
      if (!fetchImpl) {
        throw markNoFallback(
          new JarResolutionError('Fetch API is not available in this runtime.', 'checksum-fetch'),
        );
      }
      connection = await fetchGetWithDiagnostics({
        url: options.url,
        connectTimeoutMs,
        signal: options.signal,
        logger: options.logger,
        stage: 'checksum-fetch',
        allowHttp,
        fetchImpl,
      });
    } else if (fetchImpl) {
      try {
        connection = await fetchGetWithDiagnostics({
          url: options.url,
          connectTimeoutMs: Math.min(connectTimeoutMs, AUTO_FETCH_CONNECT_CAP_MS),
          signal: options.signal,
          logger: options.logger,
          stage: 'checksum-fetch',
          allowHttp,
          fetchImpl,
        });
      } catch (error) {
        const canFallback =
          error instanceof JarResolutionError &&
          error.stage === 'checksum-fetch' &&
          !nonFallbackErrors.has(error) &&
          !options.signal?.aborted;
        if (!canFallback) {
          throw error;
        }
        options.logger?.warn(
          `[jar] fetch failed (${error.message}); retrying via system curl to bypass VS Code proxy-agent…`,
        );
        try {
          return await fetchTextWithCurl({
            url: options.url,
            redirects,
            connectTimeoutMs,
            idleTimeoutMs,
            signal: options.signal,
            logger: options.logger,
            allowHttp,
          });
        } catch (curlError) {
          if (!(curlError instanceof CurlNotFoundError)) {
            throw curlError;
          }
          options.logger?.warn(`[jar] ${curlError.message} Retrying via direct IPv4 node:http(s)…`);
          connection = await nodeHttpConnectWithDiagnostics({
            url: options.url,
            redirects,
            connectTimeoutMs,
            signal: options.signal,
            logger: options.logger,
            stage: 'checksum-fetch',
            allowHttp,
            agent: false,
            forceIpv4: true,
          });
        }
      }
    } else {
      try {
        return await fetchTextWithCurl({
          url: options.url,
          redirects,
          connectTimeoutMs,
          idleTimeoutMs,
          signal: options.signal,
          logger: options.logger,
          allowHttp,
        });
      } catch (curlError) {
        if (!(curlError instanceof CurlNotFoundError)) {
          throw curlError;
        }
        options.logger?.warn(`[jar] ${curlError.message} Retrying via direct IPv4 node:http(s)…`);
        connection = await nodeHttpConnectWithDiagnostics({
          url: options.url,
          redirects,
          connectTimeoutMs,
          signal: options.signal,
          logger: options.logger,
          stage: 'checksum-fetch',
          allowHttp,
          agent: false,
          forceIpv4: true,
        });
      }
    }
  }

  return readConnectedText(connection, idleTimeoutMs, options.signal);
}

async function readConnectedText(
  connection: ConnectedResponse,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const { stream, finalUrl, abortStream } = connection;
  let failure: Error | undefined;
  const idleTimer = setTimeout(() => {
    failure = new JarResolutionError(
      `Timed out after ${formatDuration(idleTimeoutMs)} reading checksum body from ${finalUrl}.`,
      'checksum-fetch',
    );
    abortStream(failure);
  }, idleTimeoutMs);

  const onAbort = () => {
    failure = new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled');
    abortStream(failure);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) {
    stream.on('error', () => undefined);
    onAbort();
    clearTimeout(idleTimer);
    signal.removeEventListener('abort', onAbort);
    throw failure!;
  }

  try {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    if (failure) {
      throw failure;
    }
    if (signal?.aborted) {
      throw new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled', {
        cause: error,
      });
    }
    throw new JarResolutionError(
      `Failed while reading checksum from ${finalUrl}: ${formatDetailedError(error)}`,
      'checksum-fetch',
      { cause: error },
    );
  } finally {
    clearTimeout(idleTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Downloads a URL to `destination` with backpressure-safe streaming, connect and idle stall
 * timeouts, periodic log output, and cancellation support.
 */
export async function downloadFileWithDiagnostics(options: DownloadOptions): Promise<{
  bytes: number;
  elapsedMs: number;
  finalUrl: string;
}> {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const stallWarnMs = options.stallWarnMs ?? DEFAULT_STALL_WARN_MS;
  const logIntervalMs = options.logIntervalMs ?? DEFAULT_LOG_INTERVAL_MS;
  const redirects = options.redirects ?? DEFAULT_REDIRECTS;
  const transport = options.transport ?? 'auto';
  const allowHttp = options.url.startsWith('http://');

  const host = safeHostname(options.url);
  options.onStatus?.(`Connecting to ${host}…`);

  await logDnsLookup(options.url, options.logger, options.signal);

  if (options.signal?.aborted) {
    throw new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled');
  }

  if (transport === 'curl') {
    try {
      return await downloadFileWithCurl({
        ...options,
        redirects,
        connectTimeoutMs,
        idleTimeoutMs,
        logIntervalMs,
        allowHttp,
      });
    } catch (error) {
      if (error instanceof CurlNotFoundError) {
        throw new JarResolutionError(error.message, 'connecting', { cause: error });
      }
      throw error;
    }
  }

  const connectStart = Date.now();
  let connection: ConnectedResponse;

  if (transport === 'node-http') {
    connection = await nodeHttpConnectWithDiagnostics({
      url: options.url,
      redirects,
      connectTimeoutMs,
      signal: options.signal,
      logger: options.logger,
      stage: 'connecting',
      allowHttp,
    });
  } else {
    const fetchImpl =
      options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined);

    if (transport === 'fetch') {
      if (!fetchImpl) {
        throw markNoFallback(
          new JarResolutionError('Fetch API is not available in this runtime.', 'connecting'),
        );
      }
      connection = await fetchGetWithDiagnostics({
        url: options.url,
        connectTimeoutMs,
        signal: options.signal,
        logger: options.logger,
        stage: 'connecting',
        allowHttp,
        fetchImpl,
      });
    } else if (fetchImpl) {
      try {
        connection = await fetchGetWithDiagnostics({
          url: options.url,
          connectTimeoutMs: Math.min(connectTimeoutMs, AUTO_FETCH_CONNECT_CAP_MS),
          signal: options.signal,
          logger: options.logger,
          stage: 'connecting',
          allowHttp,
          fetchImpl,
        });
      } catch (error) {
        const canFallback =
          error instanceof JarResolutionError &&
          error.stage === 'connecting' &&
          !nonFallbackErrors.has(error) &&
          !options.signal?.aborted;
        if (!canFallback) {
          throw error;
        }
        options.logger?.warn(
          `[jar] fetch failed (${error.message}); retrying via system curl to bypass VS Code proxy-agent…`,
        );
        try {
          return await downloadFileWithCurl({
            ...options,
            redirects,
            connectTimeoutMs,
            idleTimeoutMs,
            logIntervalMs,
            allowHttp,
          });
        } catch (curlError) {
          if (!(curlError instanceof CurlNotFoundError)) {
            throw curlError;
          }
          options.logger?.warn(`[jar] ${curlError.message} Retrying via direct IPv4 node:http(s)…`);
          connection = await nodeHttpConnectWithDiagnostics({
            url: options.url,
            redirects,
            connectTimeoutMs,
            signal: options.signal,
            logger: options.logger,
            stage: 'connecting',
            allowHttp,
            agent: false,
            forceIpv4: true,
          });
        }
      }
    } else {
      try {
        return await downloadFileWithCurl({
          ...options,
          redirects,
          connectTimeoutMs,
          idleTimeoutMs,
          logIntervalMs,
          allowHttp,
        });
      } catch (curlError) {
        if (!(curlError instanceof CurlNotFoundError)) {
          throw curlError;
        }
        options.logger?.warn(`[jar] ${curlError.message} Retrying via direct IPv4 node:http(s)…`);
        connection = await nodeHttpConnectWithDiagnostics({
          url: options.url,
          redirects,
          connectTimeoutMs,
          signal: options.signal,
          logger: options.logger,
          stage: 'connecting',
          allowHttp,
          agent: false,
          forceIpv4: true,
        });
      }
    }
  }

  return streamConnectedFile(connection, {
    destination: options.destination,
    connectStart,
    idleTimeoutMs,
    stallWarnMs,
    logIntervalMs,
    signal: options.signal,
    logger: options.logger,
    onStatus: options.onStatus,
    onProgress: options.onProgress,
  });
}

async function streamConnectedFile(
  connection: ConnectedResponse,
  options: {
    destination: string;
    connectStart: number;
    idleTimeoutMs: number;
    stallWarnMs: number;
    logIntervalMs: number;
    signal?: AbortSignal;
    logger?: DownloadLogger;
    onStatus?: (message: string) => void;
    onProgress?: (progress: DownloadProgress) => void;
  },
): Promise<{
  bytes: number;
  elapsedMs: number;
  finalUrl: string;
}> {
  const {
    stream,
    finalUrl,
    statusCode,
    totalBytes: total,
    abortStream,
    transportUsed,
  } = connection;
  const contentLengthLabel = total > 0 ? formatBytes(total) : 'unknown size';
  const connectedPrefix = transportUsed === 'fetch' ? 'Connected (fetch)' : 'Connected';
  options.logger?.info(
    `[jar] ${connectedPrefix} to ${finalUrl} in ${formatDuration(
      Date.now() - options.connectStart,
    )} (HTTP ${statusCode}, ${contentLengthLabel})`,
  );

  const downloadStart = Date.now();
  let received = 0;
  let lastDataAt = downloadStart;
  let lastLogAt = downloadStart;
  let lastLoggedDecile = 0;
  let stallWarned = false;
  let failure: Error | undefined;

  const armTimers = () => {
    clearTimers();
    if (options.stallWarnMs > 0 && options.stallWarnMs < options.idleTimeoutMs) {
      stallTimer = setTimeout(() => {
        stallWarned = true;
        const stalledFor = Date.now() - lastDataAt;
        const progressLabel =
          total > 0 ? `${formatBytes(received)} of ${formatBytes(total)}` : formatBytes(received);
        options.logger?.warn(
          `[jar] Download stalled: no data received for ${formatDuration(
            stalledFor,
          )} (${progressLabel} received from ${finalUrl})`,
        );
        options.onStatus?.(
          `Stalled (${progressLabel} received, waiting for ${safeHostname(finalUrl)}…)`,
        );
      }, options.stallWarnMs);
    }

    idleTimer = setTimeout(() => {
      const stalledFor = Date.now() - lastDataAt;
      const progressLabel =
        total > 0 ? `${formatBytes(received)} of ${formatBytes(total)}` : formatBytes(received);
      failure = new JarResolutionError(
        `Download stalled and timed out after ${formatDuration(
          stalledFor,
        )} with no data (${progressLabel} received from ${finalUrl}).`,
        'downloading',
      );
      abortStream(failure);
    }, options.idleTimeoutMs);
  };

  let stallTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  const clearTimers = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const onAbort = () => {
    failure = new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled');
    abortStream(failure);
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) {
    stream.on('error', () => undefined);
    onAbort();
    options.signal.removeEventListener('abort', onAbort);
    throw failure!;
  }

  armTimers();

  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const now = Date.now();
      received += chunk.length;
      lastDataAt = now;
      if (stallWarned) {
        stallWarned = false;
        options.logger?.info(`[jar] Download resumed at ${formatBytes(received)}.`);
      }
      armTimers();

      const elapsedMs = now - downloadStart;
      options.onProgress?.({ received, total, elapsedMs });

      const decile = total > 0 ? Math.floor((received / total) * 10) : 0;
      const shouldLog =
        (total > 0 && decile > lastLoggedDecile && decile < 10) ||
        now - lastLogAt >= options.logIntervalMs;
      if (shouldLog) {
        lastLogAt = now;
        if (decile > lastLoggedDecile) {
          lastLoggedDecile = decile;
        }
        const pct = total > 0 ? ` (${Math.min(100, Math.round((received / total) * 100))}%)` : '';
        const ofTotal = total > 0 ? ` / ${formatBytes(total)}` : '';
        options.logger?.info(
          `[jar] Download progress: ${formatBytes(received)}${ofTotal}${pct} in ${formatDuration(
            elapsedMs,
          )} (${formatRate(received, elapsedMs)})`,
        );
      }

      callback(null, chunk);
    },
  });

  try {
    await pipeline(stream, meter, fs.createWriteStream(options.destination), {
      signal: options.signal,
    });
    const elapsedMs = Date.now() - downloadStart;
    if (total > 0 && received !== total) {
      throw new JarResolutionError(
        `Incomplete download from ${finalUrl}: received ${formatBytes(
          received,
        )} (${received} B), expected ${formatBytes(total)} (${total} B).`,
        'downloading',
      );
    }
    options.logger?.info(
      `[jar] Downloaded ${formatBytes(received)} in ${formatDuration(elapsedMs)} (${formatRate(
        received,
        elapsedMs,
      )})`,
    );
    return { bytes: received, elapsedMs, finalUrl };
  } catch (error) {
    if (failure) {
      throw failure;
    }
    if (error instanceof JarResolutionError) {
      throw error;
    }
    if (options.signal?.aborted) {
      throw new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled', {
        cause: error,
      });
    }
    const progressLabel =
      total > 0 ? `${formatBytes(received)} of ${formatBytes(total)}` : formatBytes(received);
    throw new JarResolutionError(
      `Download failed after ${progressLabel} (${formatDuration(
        Date.now() - downloadStart,
      )}) from ${finalUrl}: ${formatDetailedError(error)}`,
      'downloading',
      { cause: error },
    );
  } finally {
    clearTimers();
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/** Computes the lowercase hex SHA-256 hash of a file on disk, supporting cancellation. */
export async function hashFileWithSignal(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = crypto.createHash('sha256');
  try {
    await pipeline(fs.createReadStream(filePath), hash, { signal });
    return hash.digest('hex');
  } catch (error) {
    if (signal?.aborted) {
      throw new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled', {
        cause: error,
      });
    }
    throw new JarResolutionError(
      `Failed to compute SHA-256 for ${filePath}: ${formatDetailedError(error)}`,
      'verifying',
      { cause: error },
    );
  }
}

/** Safely removes a file if present without throwing on ENOENT. */
export async function removeQuietly(filePath: string): Promise<void> {
  await fsp.rm(filePath, { force: true }).catch(() => undefined);
}

interface ConnectedResponse {
  stream: Readable;
  finalUrl: string;
  statusCode: number;
  totalBytes: number;
  abortStream: (error: Error) => void;
  transportUsed: 'fetch' | 'node-http';
}

function validateUrlOrThrow(url: string, stage: JarResolutionStage, allowHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw markNoFallback(
      new JarResolutionError(`Invalid download URL: ${url}`, stage, {
        cause: error,
      }),
    );
  }

  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw markNoFallback(new JarResolutionError(`Refusing to fetch non-HTTPS URL: ${url}`, stage));
  }
  return parsed;
}

function curlBinary(): string {
  return process.platform === 'win32' ? 'curl.exe' : 'curl';
}

function parseLastContentLength(headerText: string): number {
  const matches = headerText.matchAll(/^content-length:\s*(\d+)/gim);
  let last = 0;
  for (const match of matches) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > 0) {
      last = value;
    }
  }
  return last;
}

async function fetchTextWithCurl(options: {
  url: string;
  redirects: number;
  connectTimeoutMs: number;
  idleTimeoutMs: number;
  signal?: AbortSignal;
  logger?: DownloadLogger;
  allowHttp: boolean;
}): Promise<string> {
  validateUrlOrThrow(options.url, 'checksum-fetch', options.allowHttp);

  if (options.signal?.aborted) {
    throw new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled');
  }

  const binary = curlBinary();
  const connectTimeoutSec = Math.max(1, Math.ceil(options.connectTimeoutMs / 1000));
  const maxTimeSec = Math.max(
    connectTimeoutSec,
    Math.ceil((options.connectTimeoutMs + options.idleTimeoutMs) / 1000),
  );
  const args = [
    '--fail',
    '--location',
    '--max-redirs',
    String(options.redirects),
    '--silent',
    '--show-error',
    '--connect-timeout',
    String(connectTimeoutSec),
    '--max-time',
    String(maxTimeSec),
    '--user-agent',
    'cql-notebook-vscode-extension',
    options.url,
  ];

  options.logger?.info(
    `[jar] HTTP GET (curl) ${options.url} (connect timeout ${connectTimeoutSec}s, max time ${maxTimeSec}s)`,
  );

  return new Promise<string>((resolve, reject) => {
    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let cancelled = false;
    let settled = false;

    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort);
    };

    const finishReject = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const finishResolve = (text: string) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(text);
    };

    const onAbort = () => {
      cancelled = true;
      child.kill();
      finishReject(
        new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled'),
      );
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', chunk => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.stderr.on('data', chunk => {
      if (stderrBytes >= MAX_CURL_STDERR_BYTES) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrBytes += buf.length;
      stderrChunks.push(buf);
    });

    child.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        finishReject(new CurlNotFoundError(binary, error));
        return;
      }
      finishReject(
        new JarResolutionError(
          `Failed to run ${binary} while fetching ${options.url}: ${formatDetailedError(error)}`,
          'checksum-fetch',
          { cause: error },
        ),
      );
    });

    child.on('close', code => {
      if (cancelled || options.signal?.aborted) {
        finishReject(
          new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled'),
        );
        return;
      }
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        finishReject(
          new JarResolutionError(
            `${binary} failed (exit ${code ?? 'unknown'}) while fetching ${options.url}${
              stderrText ? `: ${stderrText}` : '.'
            }`,
            'checksum-fetch',
          ),
        );
        return;
      }
      finishResolve(Buffer.concat(stdoutChunks).toString('utf8'));
    });
  });
}

async function downloadFileWithCurl(options: {
  url: string;
  destination: string;
  redirects: number;
  connectTimeoutMs: number;
  idleTimeoutMs: number;
  logIntervalMs: number;
  signal?: AbortSignal;
  logger?: DownloadLogger;
  onStatus?: (message: string) => void;
  onProgress?: (progress: DownloadProgress) => void;
  allowHttp: boolean;
}): Promise<{
  bytes: number;
  elapsedMs: number;
  finalUrl: string;
}> {
  validateUrlOrThrow(options.url, 'connecting', options.allowHttp);

  if (options.signal?.aborted) {
    throw new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled');
  }

  const binary = curlBinary();
  const headerPath = `${options.destination}.headers`;
  const connectTimeoutSec = Math.max(1, Math.ceil(options.connectTimeoutMs / 1000));
  const idleTimeoutSec = Math.max(1, Math.ceil(options.idleTimeoutMs / 1000));
  const args = [
    '--fail',
    '--location',
    '--max-redirs',
    String(options.redirects),
    '--silent',
    '--show-error',
    '--connect-timeout',
    String(connectTimeoutSec),
    '--speed-time',
    String(idleTimeoutSec),
    '--speed-limit',
    '1',
    '--user-agent',
    'cql-notebook-vscode-extension',
    '--dump-header',
    headerPath,
    '--output',
    options.destination,
    options.url,
  ];

  options.logger?.info(
    `[jar] HTTP GET (curl) ${options.url} (connect timeout ${connectTimeoutSec}s, idle timeout ${idleTimeoutSec}s)`,
  );

  const start = Date.now();
  let lastLogAt = start;
  let lastTotal = 0;
  let lastReceived = 0;
  let polling = false;
  let pollTimer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  const pollProgress = async () => {
    if (polling) {
      return;
    }
    polling = true;
    try {
      const headerText = await fsp.readFile(headerPath, 'utf8').catch(() => '');
      if (headerText) {
        const parsedTotal = parseLastContentLength(headerText);
        if (parsedTotal > 0) {
          lastTotal = parsedTotal;
        }
      }
      const stat = await fsp.stat(options.destination).catch(() => undefined);
      if (stat) {
        lastReceived = stat.size;
        const now = Date.now();
        const elapsedMs = now - start;
        options.onProgress?.({ received: lastReceived, total: lastTotal, elapsedMs });
        if (now - lastLogAt >= options.logIntervalMs) {
          lastLogAt = now;
          const pct =
            lastTotal > 0
              ? ` (${Math.min(100, Math.round((lastReceived / lastTotal) * 100))}%)`
              : '';
          const ofTotal = lastTotal > 0 ? ` / ${formatBytes(lastTotal)}` : '';
          options.logger?.info(
            `[jar] Download progress (curl): ${formatBytes(lastReceived)}${ofTotal}${pct} in ${formatDuration(
              elapsedMs,
            )} (${formatRate(lastReceived, elapsedMs)})`,
          );
        }
      }
    } finally {
      polling = false;
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(binary, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });

      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;
      let cancelled = false;
      let settled = false;

      const finishReject = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        reject(err);
      };

      const finishResolve = () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve();
      };

      pollTimer = setInterval(() => {
        void pollProgress();
      }, CURL_POLL_INTERVAL_MS);

      onAbort = () => {
        cancelled = true;
        child.kill();
        finishReject(
          new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled'),
        );
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.stderr.on('data', chunk => {
        if (stderrBytes >= MAX_CURL_STDERR_BYTES) {
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stderrBytes += buf.length;
        stderrChunks.push(buf);
      });

      child.on('error', error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          finishReject(new CurlNotFoundError(binary, error));
          return;
        }
        finishReject(
          new JarResolutionError(
            `Failed to run ${binary} while downloading ${options.url}: ${formatDetailedError(error)}`,
            'connecting',
            { cause: error },
          ),
        );
      });

      child.on('close', code => {
        if (cancelled || options.signal?.aborted) {
          finishReject(
            new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled'),
          );
          return;
        }
        if (code !== 0) {
          const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
          const stage: JarResolutionStage = lastReceived > 0 ? 'downloading' : 'connecting';
          finishReject(
            new JarResolutionError(
              `${binary} failed (exit ${code ?? 'unknown'}) while downloading ${options.url}${
                stderrText ? `: ${stderrText}` : '.'
              }`,
              stage,
            ),
          );
          return;
        }
        finishResolve();
      });
    });

    const headerText = await fsp.readFile(headerPath, 'utf8').catch(() => '');
    if (headerText) {
      const parsedTotal = parseLastContentLength(headerText);
      if (parsedTotal > 0) {
        lastTotal = parsedTotal;
      }
    }
    const stat = await fsp.stat(options.destination);
    const bytes = stat.size;
    const elapsedMs = Date.now() - start;
    options.onProgress?.({ received: bytes, total: lastTotal || bytes, elapsedMs });
    options.logger?.info(
      `[jar] Downloaded ${formatBytes(bytes)} via curl in ${formatDuration(elapsedMs)} (${formatRate(
        bytes,
        elapsedMs,
      )})`,
    );
    return { bytes, elapsedMs, finalUrl: options.url };
  } finally {
    if (pollTimer) {
      clearInterval(pollTimer);
    }
    if (onAbort) {
      options.signal?.removeEventListener('abort', onAbort);
    }
    await removeQuietly(headerPath);
  }
}

async function fetchGetWithDiagnostics(options: {
  url: string;
  connectTimeoutMs: number;
  signal?: AbortSignal;
  logger?: DownloadLogger;
  stage: JarResolutionStage;
  allowHttp: boolean;
  fetchImpl: typeof fetch;
}): Promise<ConnectedResponse> {
  if (options.signal?.aborted) {
    throw new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled');
  }

  validateUrlOrThrow(options.url, options.stage, options.allowHttp);

  options.logger?.info(
    `[jar] HTTP GET (fetch) ${options.url} (connect timeout ${formatDuration(
      options.connectTimeoutMs,
    )})`,
  );

  const internalController = new AbortController();
  let connectFailure: JarResolutionError | undefined;
  let timedOutOrAborted = false;
  let connectTimer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  let response: Response;
  try {
    const fetchPromise = options.fetchImpl(options.url, {
      headers: { 'User-Agent': 'cql-notebook-vscode-extension' },
      redirect: 'follow',
      signal: internalController.signal,
    });
    // Ensure late settlement after timeout/abort never causes an unhandled rejection or leaks body.
    fetchPromise.then(
      res => {
        if (timedOutOrAborted) {
          return res.body?.cancel().catch(() => undefined);
        }
        return undefined;
      },
      () => undefined,
    );

    const timeoutOrAbortPromise = new Promise<never>((_, reject) => {
      connectTimer = setTimeout(() => {
        timedOutOrAborted = true;
        options.logger?.warn(
          `[jar] fetch connect timed out after ${formatDuration(
            options.connectTimeoutMs,
          )}; aborting request`,
        );
        connectFailure = new JarResolutionError(
          `Timed out after ${formatDuration(
            options.connectTimeoutMs,
          )} waiting for HTTP response from ${options.url}.`,
          options.stage,
        );
        internalController.abort(connectFailure);
        reject(connectFailure);
      }, options.connectTimeoutMs);

      onAbort = () => {
        timedOutOrAborted = true;
        connectFailure = new JarResolutionError(
          'CQL Language Server download was cancelled.',
          'cancelled',
        );
        internalController.abort(connectFailure);
        reject(connectFailure);
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });

    response = await Promise.race([fetchPromise, timeoutOrAbortPromise]);
  } catch (error) {
    if (connectFailure) {
      throw connectFailure;
    }
    if (options.signal?.aborted) {
      throw new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled', {
        cause: error,
      });
    }
    throw new JarResolutionError(
      `Network error while connecting to ${options.url}: ${formatDetailedError(error)}`,
      options.stage,
      { cause: error },
    );
  } finally {
    if (connectTimer) {
      clearTimeout(connectTimer);
    }
    if (onAbort) {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  if (options.signal?.aborted || connectFailure?.stage === 'cancelled') {
    await response.body?.cancel().catch(() => undefined);
    throw (
      connectFailure ??
      new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled')
    );
  }

  const finalUrl = response.url || options.url;
  let finalParsed: URL;
  try {
    finalParsed = new URL(finalUrl);
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw markNoFallback(
      new JarResolutionError(`Invalid final URL after redirect: ${finalUrl}`, options.stage, {
        cause: error,
      }),
    );
  }

  if (
    finalParsed.protocol !== 'https:' &&
    !(options.allowHttp && finalParsed.protocol === 'http:')
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw markNoFallback(
      new JarResolutionError(`Refusing redirect to non-HTTPS URL: ${finalUrl}`, options.stage),
    );
  }

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw markNoFallback(
      new JarResolutionError(
        `HTTP ${response.status} (${response.statusText || 'unexpected status'}) while fetching ${finalUrl}.`,
        options.stage,
      ),
    );
  }

  const bodyStream = response.body
    ? Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
    : Readable.from([]);
  const rawLength = Number(response.headers.get('content-length') ?? 0);
  const totalBytes = Number.isFinite(rawLength) && rawLength > 0 ? rawLength : 0;

  return {
    stream: bodyStream,
    finalUrl,
    statusCode: response.status,
    totalBytes,
    abortStream: (err: Error) => {
      internalController.abort(err);
      bodyStream.destroy(err);
    },
    transportUsed: 'fetch',
  };
}

async function nodeHttpConnectWithDiagnostics(options: {
  url: string;
  redirects: number;
  connectTimeoutMs: number;
  signal?: AbortSignal;
  logger?: DownloadLogger;
  stage: JarResolutionStage;
  allowHttp: boolean;
  agent?: http.Agent | false;
  forceIpv4?: boolean;
}): Promise<ConnectedResponse> {
  const { response, request, finalUrl } = await httpGetWithDiagnostics(options);
  const rawLength = Number(response.headers['content-length'] ?? 0);
  const totalBytes = Number.isFinite(rawLength) && rawLength > 0 ? rawLength : 0;
  return {
    stream: response,
    finalUrl,
    statusCode: response.statusCode ?? 200,
    totalBytes,
    abortStream: (err: Error) => {
      request.destroy(err);
      response.destroy(err);
    },
    transportUsed: 'node-http',
  };
}

interface HttpGetResult {
  response: http.IncomingMessage;
  request: http.ClientRequest;
  finalUrl: string;
}

function httpGetWithDiagnostics(options: {
  url: string;
  redirects: number;
  connectTimeoutMs: number;
  signal?: AbortSignal;
  logger?: DownloadLogger;
  stage: JarResolutionStage;
  allowHttp: boolean;
  agent?: http.Agent | false;
  forceIpv4?: boolean;
}): Promise<HttpGetResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new JarResolutionError('CQL Language Server download was cancelled.', 'cancelled'));
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(options.url);
    } catch (error) {
      reject(
        new JarResolutionError(`Invalid download URL: ${options.url}`, options.stage, {
          cause: error,
        }),
      );
      return;
    }

    if (parsed.protocol !== 'https:' && !(options.allowHttp && parsed.protocol === 'http:')) {
      reject(
        new JarResolutionError(`Refusing to fetch non-HTTPS URL: ${options.url}`, options.stage),
      );
      return;
    }

    const transport = parsed.protocol === 'http:' ? http : https;
    const agentName =
      options.agent === false
        ? 'direct (agent=false)'
        : options.agent
          ? (options.agent.constructor?.name ?? 'custom')
          : parsed.protocol === 'http:'
            ? (http.globalAgent?.constructor?.name ?? 'unknown')
            : (https.globalAgent?.constructor?.name ?? 'unknown');
    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const useIpv4 = Boolean(options.forceIpv4) && net.isIP(cleanHost) !== 6;
    const requestOptions: https.RequestOptions = {
      headers: { 'User-Agent': 'cql-notebook-vscode-extension' },
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
      ...(useIpv4 ? { family: 4 } : {}),
    };
    const requestStart = Date.now();
    let socketPhase = 'waiting for socket assignment';
    let settled = false;

    const finishReject = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const finishResolve = (result: HttpGetResult) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    options.logger?.info(
      `[jar] HTTP GET ${options.url} (connect timeout ${formatDuration(
        options.connectTimeoutMs,
      )}, agent=${agentName}${useIpv4 ? ', family=4' : ''})`,
    );

    const request = transport.get(parsed, requestOptions, response => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        if (options.redirects <= 0) {
          finishReject(
            new JarResolutionError(
              `Too many redirects while fetching ${options.url}.`,
              options.stage,
            ),
          );
          return;
        }
        const next = new URL(response.headers.location, options.url).toString();
        options.logger?.info(`[jar] Redirect HTTP ${status} -> ${next}`);
        cleanup();
        settled = true;
        httpGetWithDiagnostics({
          ...options,
          url: next,
          redirects: options.redirects - 1,
        }).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        finishReject(
          new JarResolutionError(
            `HTTP ${status} (${response.statusMessage ?? 'unexpected status'}) while fetching ${
              options.url
            }.`,
            options.stage,
          ),
        );
        return;
      }
      finishResolve({ response, request, finalUrl: options.url });
    });

    request.on('socket', socket => {
      const elapsed = formatDuration(Date.now() - requestStart);
      if (socket.connecting) {
        socketPhase = 'waiting for DNS lookup';
        options.logger?.info(`[jar] Socket assigned after ${elapsed}; starting DNS lookup…`);
      } else {
        socketPhase = `reused socket (${socket.remoteAddress ?? 'unknown'}:${
          socket.remotePort ?? '?'
        }), waiting for HTTP headers`;
        options.logger?.info(`[jar] Reusing existing socket after ${elapsed} (${socketPhase})`);
      }

      socket.once('lookup', (err, address, family) => {
        const lookupElapsed = formatDuration(Date.now() - requestStart);
        if (err) {
          socketPhase = `DNS lookup failed (${formatDetailedError(err)})`;
          options.logger?.warn(`[jar] DNS lookup failed after ${lookupElapsed}: ${socketPhase}`);
          return;
        }
        const ipFamily = family ? `IPv${family}` : 'unknown family';
        socketPhase = `DNS resolved ${address} (${ipFamily}), waiting for TCP connect`;
        options.logger?.info(
          `[jar] DNS resolved ${parsed.hostname} -> ${address} (${ipFamily}) in ${lookupElapsed}`,
        );
      });

      socket.once('connect', () => {
        const tcpElapsed = formatDuration(Date.now() - requestStart);
        const remote = `${socket.remoteAddress ?? 'unknown'}:${socket.remotePort ?? parsed.port ?? (parsed.protocol === 'https:' ? 443 : 80)}`;
        socketPhase =
          parsed.protocol === 'https:'
            ? `TCP connected to ${remote}, waiting for TLS handshake`
            : `TCP connected to ${remote}, waiting for HTTP headers`;
        options.logger?.info(`[jar] TCP connected to ${remote} in ${tcpElapsed}`);
      });

      socket.once('secureConnect', () => {
        const tlsElapsed = formatDuration(Date.now() - requestStart);
        const tlsSocket = socket as import('node:tls').TLSSocket;
        const protocol =
          typeof tlsSocket.getProtocol === 'function' ? tlsSocket.getProtocol() : 'TLS';
        const auth = tlsSocket.authorized
          ? 'authorized'
          : `unauthorized (${String(tlsSocket.authorizationError ?? 'unknown')})`;
        socketPhase = `TLS connected (${protocol ?? 'TLS'}, ${auth}), waiting for HTTP headers`;
        options.logger?.info(
          `[jar] TLS handshake complete (${protocol ?? 'TLS'}, ${auth}) in ${tlsElapsed}`,
        );
      });
    });

    const connectTimer = setTimeout(() => {
      const err = new JarResolutionError(
        `Timed out after ${formatDuration(
          options.connectTimeoutMs,
        )} waiting for HTTP response from ${options.url} (last phase: ${socketPhase}).`,
        options.stage,
      );
      request.destroy(err);
      finishReject(err);
    }, options.connectTimeoutMs);

    const onAbort = () => {
      const err = new JarResolutionError(
        'CQL Language Server download was cancelled.',
        'cancelled',
      );
      request.destroy(err);
      finishReject(err);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const onError = (error: Error) => {
      if (settled) {
        return;
      }
      if (error instanceof JarResolutionError) {
        finishReject(error);
        return;
      }
      finishReject(
        new JarResolutionError(
          `Network error while connecting to ${options.url}: ${formatDetailedError(error)}`,
          options.stage,
          { cause: error },
        ),
      );
    };
    request.on('error', onError);

    const cleanup = () => {
      clearTimeout(connectTimer);
      options.signal?.removeEventListener('abort', onAbort);
      // Intentionally keep `onError` attached (it is a no-op once `settled` is true) so
      // asynchronous `request.destroy(err)` emissions never become uncaught exceptions.
    };
  });
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}
