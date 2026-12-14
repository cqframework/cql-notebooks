import { ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as readline from 'node:readline';
import { logger } from '../util/logger';
import { CloseRequest, EvaluateRequest, EvaluateResponse } from './protocol';

const EVALUATE_TIMEOUT_MS = 120_000;
const MAIN_CLASS = 'org.cqlnotebook.evaluator.CompanionEvaluator';

export interface CompanionLaunchOptions {
  javaExecutable: string;
  jarPath: string;
  classesDir: string;
}

export type EvaluateParams = Omit<EvaluateRequest, 'id' | 'op'>;

interface PendingRequest {
  resolve: (response: EvaluateResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Owns the companion evaluator JVM and speaks NDJSON on stdin/stdout.
 *
 * Requests are queued so only one is in flight. The process is started lazily and restarted if it
 * exits. Callers must compile the companion (`npm run compile:evaluator`) so `classesDir` exists.
 */
export class CompanionClient {
  private child: ChildProcess | undefined;
  private stdout: readline.Interface | undefined;
  private stderr: readline.Interface | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private disposed = false;

  constructor(private readonly options: CompanionLaunchOptions) {
    if (!existsSync(options.classesDir)) {
      throw new Error(
        `Companion evaluator classes were not found at ${options.classesDir}. ` +
          'Compile the companion with `npm run compile:evaluator` ' +
          '(requires javac and the CQL-LS jar), then reload the window. ' +
          'Until then the extension falls back to CQL-LS.',
      );
    }
    if (!existsSync(options.jarPath)) {
      throw new Error(`CQL Language Server jar does not exist: ${options.jarPath}`);
    }
  }

  async evaluate(req: EvaluateParams): Promise<EvaluateResponse> {
    return this.enqueue(() => this.send({ ...req, op: 'evaluate' }));
  }

  async close(sessionId: string): Promise<EvaluateResponse> {
    return this.enqueue(() => this.send({ op: 'close', sessionId }));
  }

  dispose(): void {
    this.disposed = true;
    this.failAll(new Error('Companion evaluator has been disposed.'));
    this.killProcess();
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async send(
    body: Omit<EvaluateRequest, 'id'> | Omit<CloseRequest, 'id'>,
  ): Promise<EvaluateResponse> {
    if (this.disposed) {
      throw new Error('Companion evaluator has been disposed.');
    }

    const child = this.ensureProcess();
    const stdin = child.stdin;
    if (!stdin) {
      throw new Error('Companion evaluator stdin is not available.');
    }

    const id = String(this.nextId++);
    const payload = { ...body, id };
    const line = `${JSON.stringify(payload)}\n`;

    return new Promise<EvaluateResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.killProcess();
        reject(new Error(`Companion evaluator timed out after ${EVALUATE_TIMEOUT_MS / 1000}s.`));
      }, EVALUATE_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });
      stdin.write(line, 'utf8');
    });
  }

  private ensureProcess(): ChildProcess {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }

    this.killProcess();

    const separator = process.platform === 'win32' ? ';' : ':';
    const classpath = `${this.options.classesDir}${separator}${this.options.jarPath}`;
    const child = spawn(this.options.javaExecutable, ['-cp', classpath, MAIN_CLASS], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env },
    });

    if (!child.stdout || !child.stderr) {
      child.kill();
      throw new Error('Companion evaluator did not expose stdout/stderr.');
    }

    this.stdout = readline.createInterface({ input: child.stdout });
    this.stdout.on('line', line => this.onStdoutLine(line));

    this.stderr = readline.createInterface({ input: child.stderr });
    this.stderr.on('line', line => {
      logger.info(`[companion] ${line}`);
    });

    child.on('error', error => {
      logger.warn('Companion evaluator process error.', error);
      this.failAll(error instanceof Error ? error : new Error(String(error)));
      this.clearProcess();
    });

    child.on('exit', (code, signal) => {
      logger.warn(
        `Companion evaluator exited (code=${code ?? 'none'}, signal=${signal ?? 'none'}).`,
      );
      this.failAll(new Error('Companion evaluator process exited.'));
      this.clearProcess();
    });

    this.child = child;
    logger.info(
      `Started companion evaluator: ${this.options.javaExecutable} -cp ${classpath} ${MAIN_CLASS}`,
    );
    return child;
  }

  private onStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      logger.debug(`Companion evaluator stdout (non-JSON): ${trimmed}`);
      return;
    }

    if (!isEvaluateResponse(parsed)) {
      logger.debug(`Companion evaluator stdout (unrecognized): ${trimmed}`);
      return;
    }

    const pending = this.pending.get(parsed.id);
    if (!pending) {
      logger.debug(`Companion evaluator response for unknown id ${parsed.id}.`);
      return;
    }

    clearTimeout(pending.timer);
    this.pending.delete(parsed.id);
    pending.resolve(parsed);
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private killProcess(): void {
    const child = this.child;
    this.clearProcess();
    if (!child) {
      return;
    }
    try {
      child.kill();
    } catch (error) {
      logger.debug(
        `Could not kill companion evaluator: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private clearProcess(): void {
    this.stdout?.removeAllListeners();
    this.stderr?.removeAllListeners();
    this.stdout?.close();
    this.stderr?.close();
    this.stdout = undefined;
    this.stderr = undefined;
    this.child = undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEvaluateResponse(value: unknown): value is EvaluateResponse {
  return isRecord(value) && typeof value.id === 'string' && typeof value.ok === 'boolean';
}
