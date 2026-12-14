import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { runTests, TestOptions } from '@vscode/test-electron';

const ROOT = path.resolve(__dirname, '..');
const SAMPLES = path.join(ROOT, 'samples');
const SUITE = path.join(__dirname, 'suite');
const TOTAL_TIMEOUT_MS = 10 * 60 * 1000;
const RESULT_FILE = path.join(ROOT, '.vscode-test', 'e2e-result.json');

/**
 * Downloads (or reuses) VS Code, launches an Extension Development Host with the `samples`
 * workspace, and runs the extension test suite. See ADR 0009.
 */
async function main(): Promise<void> {
  const jar = process.env.CQL_NOTEBOOK_TEST_JAR?.trim();
  if (jar && !existsSync(jar)) {
    throw new Error(`CQL_NOTEBOOK_TEST_JAR does not point to a file: ${jar}`);
  }
  if (!jar) {
    console.log(
      'CQL_NOTEBOOK_TEST_JAR is not set; the extension will download the pinned CQL-LS jar.',
    );
  }

  const vscodeExecutablePath = findVSCodeExecutable();
  console.log(
    vscodeExecutablePath
      ? `Using VS Code at ${vscodeExecutablePath}`
      : 'No local VS Code found; downloading a stable build into .vscode-test.',
  );

  mkdirSync(path.dirname(RESULT_FILE), { recursive: true });
  rmSync(RESULT_FILE, { force: true });

  const options: TestOptions = {
    extensionDevelopmentPath: ROOT,
    extensionTestsPath: SUITE,
    extensionTestsEnv: {
      CQL_NOTEBOOK_TEST_JAR: jar,
      CQL_NOTEBOOK_E2E_RESULT: RESULT_FILE,
    },
    launchArgs: [SAMPLES],
    ...(vscodeExecutablePath ? { vscodeExecutablePath } : { version: 'stable' }),
  };

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`The Extension Host test did not finish within 10 minutes.`)),
      TOTAL_TIMEOUT_MS,
    );
  });

  try {
    const exitCode = await Promise.race([runTests(options), timeout]);
    if (exitCode !== 0) {
      throw new Error(`The Extension Host test process exited with code ${exitCode}.`);
    }

    if (!existsSync(RESULT_FILE)) {
      throw new Error('The Extension Host test finished without reporting a result.');
    }

    const result = JSON.parse(readFileSync(RESULT_FILE, 'utf8')) as {
      passed?: boolean;
      error?: string;
      durationMs?: number;
      vscode?: string;
    };
    if (result.passed !== true) {
      throw new Error(`The Extension Host test failed: ${result.error ?? 'unknown error'}`);
    }

    console.log(
      `E2E smoke test passed in ${result.durationMs ?? 0} ms ` +
        `(VS Code ${result.vscode ?? 'unknown'}).`,
    );
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function findVSCodeExecutable(): string | undefined {
  const candidates = [
    process.env.CQL_NOTEBOOK_VSCODE_PATH,
    process.env.VSCODE_EXECUTABLE_PATH,
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe')
      : undefined,
    process.platform === 'darwin'
      ? '/Applications/Visual Studio Code.app/Contents/MacOS/Electron'
      : undefined,
    process.platform === 'linux' ? '/usr/share/code/code' : undefined,
  ];

  return candidates.find(
    (candidate): candidate is string => candidate !== undefined && existsSync(candidate),
  );
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
