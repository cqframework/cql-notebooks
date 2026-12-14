import { existsSync, mkdirSync } from 'node:fs';
import * as path from 'node:path';
import { Executable, ExecutableOptions, TransportKind } from 'vscode-languageclient/node';

export interface ServerLaunchOptions {
  /** Path to the `java` executable (not a JDK home). */
  javaExecutable: string;
  /** Path to the `cql-ls-server` jar. */
  jarPath: string;
  /** Workspace passed to the server. The current server ignores it, but older servers use it. */
  workspacePath: string;
  /** Directory where server log files are written. */
  logDirectory: string;
  /** Maximum Java heap for the server process, in megabytes. */
  maxHeapMb?: number;
}

export interface PreparedServer {
  executable: Executable;
  /** Absolute path to the server's main log file. */
  logFile: string;
}

const DEFAULT_MAX_HEAP_MB = 4096;

/**
 * Builds the `Executable` used to start the CQL Language Server as a stdio child process.
 *
 * The server is a plain Java application (`java -jar cql-ls-server.jar`). We set a heap limit,
 * point its log at our extension log directory, and avoid JVM options that are not portable.
 */
export function prepareServer(options: ServerLaunchOptions): PreparedServer {
  if (!existsSync(options.jarPath)) {
    throw new Error(`CQL Language Server jar does not exist: ${options.jarPath}`);
  }

  mkdirSync(options.logDirectory, { recursive: true });
  const logFile = path.join(options.logDirectory, 'cql-ls.log');

  const args: string[] = [
    `-Xmx${options.maxHeapMb ?? DEFAULT_MAX_HEAP_MB}m`,
    `-DLOG_FILE=${logFile}`,
  ];

  // `-Xlog` paths containing a Windows drive letter confuse the JVM's option parser, so only
  // enable rotating GC logs on other platforms.
  if (process.platform !== 'win32') {
    const gcLogFile = path.join(options.logDirectory, 'cql-ls-gc.log');
    args.push(`-Xlog:gc*:file=${gcLogFile}:time,uptime,level,tags:filecount=3,filesize=10m`);
  }

  if (process.env.CQL_NOTEBOOK_LS_DEBUG === '1') {
    args.push('-Dlog.level=ALL');
    args.push('-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=1044,quiet=y');
  }

  args.push('-jar', options.jarPath, '-workspace', options.workspacePath);

  const env: ExecutableOptions['env'] = { ...process.env };

  return {
    logFile,
    executable: {
      command: options.javaExecutable,
      args,
      options: { env },
      transport: TransportKind.stdio,
    },
  };
}
