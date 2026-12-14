import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MINIMUM_JAVA_VERSION = 17;
const JAVA_EXECUTABLE = process.platform === 'win32' ? 'java.exe' : 'java';

export interface JavaRuntime {
  executable: string;
  version: string;
  majorVersion: number;
  source: string;
}

/** Raised when no Java 17+ runtime can be found. */
export class JavaRequirementError extends Error {
  constructor(
    message: string,
    readonly kind: 'missing' | 'too-old' | 'invalid-setting' = 'missing',
  ) {
    super(message);
    this.name = 'JavaRequirementError';
  }
}

/**
 * Finds a Java 17+ runtime. Resolution order:
 *
 * 1. The `cqlNotebook.javaPath` setting (executable or JDK home)
 * 2. `JAVA_HOME`
 * 3. `java` on `PATH`
 */
export async function findJava(configuredPath: string): Promise<JavaRuntime> {
  const candidates: Array<{ executable: string; source: string; strict: boolean }> = [];
  const setting = configuredPath.trim();

  if (setting) {
    const executable = resolveConfiguredJava(setting);
    if (!executable) {
      throw new JavaRequirementError(
        `cqlNotebook.javaPath does not point to a Java executable or JDK home: ${setting}`,
        'invalid-setting',
      );
    }
    candidates.push({ executable, source: 'cqlNotebook.javaPath', strict: true });
  }

  const javaHome = process.env.JAVA_HOME?.trim();
  if (javaHome) {
    const executable = path.join(javaHome, 'bin', JAVA_EXECUTABLE);
    if (existsSync(executable)) {
      candidates.push({ executable, source: 'JAVA_HOME', strict: false });
    }
  }

  candidates.push({
    executable: await resolveOnPath(),
    source: process.platform === 'win32' ? 'PATH (where java)' : 'PATH (which java)',
    strict: false,
  });

  let lastError: unknown;
  let foundButOld: { version: string; majorVersion: number } | undefined;

  for (const candidate of candidates) {
    try {
      const version = await getJavaVersion(candidate.executable);
      if (version.majorVersion >= MINIMUM_JAVA_VERSION) {
        return {
          executable: candidate.executable,
          version: version.version,
          majorVersion: version.majorVersion,
          source: candidate.source,
        };
      }
      foundButOld = version;
    } catch (error) {
      lastError = error;
    }
  }

  if (foundButOld) {
    throw new JavaRequirementError(
      `Java ${MINIMUM_JAVA_VERSION} or newer is required, but version ${foundButOld.version} was found. ` +
        'Set cqlNotebook.javaPath or JAVA_HOME to a Java 17+ runtime.',
      'too-old',
    );
  }

  throw new JavaRequirementError(
    `Java ${MINIMUM_JAVA_VERSION} or newer is required to run the CQL Language Server. ` +
      'Install a JDK and set JAVA_HOME or cqlNotebook.javaPath.' +
      (lastError instanceof Error ? ` (${lastError.message})` : ''),
    'missing',
  );
}

export async function getJavaVersion(
  executable: string,
): Promise<{ version: string; majorVersion: number }> {
  let output: string;
  try {
    const result = await execFileAsync(executable, ['-version'], {
      windowsHide: true,
      timeout: 15_000,
    });
    output = `${result.stdout}\n${result.stderr}`;
  } catch (error) {
    const stderr = isExecError(error) ? error.stderr : '';
    const stdout = isExecError(error) ? error.stdout : '';
    if (!stderr && !stdout) {
      throw error;
    }
    output = `${stdout}\n${stderr}`;
  }

  const match = /version\s+["']?(\d+)(?:\.(\d+))?/i.exec(output);
  if (!match) {
    throw new Error(`Could not parse Java version from: ${output.trim()}`);
  }

  const first = Number(match[1]);
  const majorVersion = first === 1 ? Number(match[2] ?? 0) : first;
  const versionMatch = /version\s+["']?([^"'\s]+)/i.exec(output);
  return {
    version: versionMatch?.[1] ?? String(majorVersion),
    majorVersion,
  };
}

function resolveConfiguredJava(value: string): string | undefined {
  const expanded = expandHome(value);
  if (!existsSync(expanded)) {
    return undefined;
  }

  try {
    if (statSync(expanded).isDirectory()) {
      const executable = path.join(expanded, 'bin', JAVA_EXECUTABLE);
      return existsSync(executable) ? executable : undefined;
    }
    return expanded;
  } catch {
    return undefined;
  }
}

async function resolveOnPath(): Promise<string> {
  try {
    const command = process.platform === 'win32' ? 'where' : 'which';
    const result = await execFileAsync(command, ['java'], {
      windowsHide: true,
      timeout: 10_000,
    });
    return (
      result.stdout
        .split(/\r?\n/)
        .find(line => line.trim().length > 0)
        ?.trim() ?? 'java'
    );
  } catch {
    return 'java';
  }
}

function expandHome(value: string): string {
  if (value === '~') {
    return os.homedir();
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function isExecError(error: unknown): error is { stdout?: string; stderr?: string } {
  return typeof error === 'object' && error !== null;
}
