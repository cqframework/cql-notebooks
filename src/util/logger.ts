import * as vscode from 'vscode';
import { formatDetailedError } from '../languageServer/jarProbe';

export type LogLevel = 'off' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

const LEVEL_ORDER: Record<LogLevel, number> = {
  off: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
};

class Logger implements vscode.Disposable {
  private channel: vscode.OutputChannel | undefined;

  initialize(channel: vscode.OutputChannel): void {
    this.channel = channel;
  }

  error(message: string, error?: unknown): void {
    this.write('error', message, error);
  }

  warn(message: string, error?: unknown): void {
    this.write('warn', message, error);
  }

  info(message: string): void {
    this.write('info', message);
  }

  debug(message: string): void {
    this.write('debug', message);
  }

  trace(message: string): void {
    this.write('trace', message);
  }

  show(): void {
    this.channel?.show(true);
  }

  dispose(): void {
    this.channel?.dispose();
    this.channel = undefined;
  }

  private write(level: Exclude<LogLevel, 'off'>, message: string, error?: unknown): void {
    if (!this.channel || !this.isEnabled(level)) {
      return;
    }
    const timestamp = new Date().toISOString();
    const suffix = error === undefined ? '' : ` ${formatError(error)}`;
    this.channel.appendLine(`[${timestamp}] [${level.toUpperCase()}] ${message}${suffix}`);
  }

  private isEnabled(level: Exclude<LogLevel, 'off'>): boolean {
    const configured = vscode.workspace
      .getConfiguration('cqlNotebook')
      .get<LogLevel>('logLevel', 'info');
    return LEVEL_ORDER[level] <= LEVEL_ORDER[configured];
  }
}

export const logger = new Logger();

function formatError(error: unknown): string {
  if (error instanceof Error) {
    const summary = formatDetailedError(error);
    if (error.stack && !error.stack.includes(summary)) {
      return `${summary}\n${error.stack}`;
    }
    return error.stack ?? summary;
  }
  return formatDetailedError(error);
}
