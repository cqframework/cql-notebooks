import * as path from 'node:path';

const MAX_TEST_WALK_DEPTH = 4;
const SHARED_DIR = 'shared';

/** Injected filesystem used by IG detection so this module stays free of `vscode` and `fs`. */
export interface FsProbe {
  exists(path: string): boolean;
  isDirectory(path: string): boolean;
  readDir(path: string): string[]; // entry names, direct children only
}

export interface TestCaseInfo {
  label: string;
  directory: string;
  contextValue: string;
}

/**
 * Flat parameter map plus exclusions.
 *
 * Real vscode-cql `config.json` files can nest per-library / per-test-case objects under
 * `parameters`. This helper keeps the simple flat `Record<string, string>` shape.
 */
export interface TestConfig {
  parameters?: Record<string, string>;
  testCasesToExclude?: string[];
}

export interface ResolvedParameter {
  name: string;
  value: string;
}

/** True when `dir` looks like an IG Publisher (or vscode-cql) project root. */
function isIgRoot(dir: string, fs: FsProbe): boolean {
  return fs.exists(path.join(dir, 'ig.ini')) || fs.exists(path.join(dir, 'input', 'cql'));
}

/**
 * Finds the IG project root for a workspace folder.
 *
 * A folder is an IG root if `ig.ini` or `input/cql` exists (vscode-cql `igLayoutDetector`).
 * Checks the workspace folder itself, then its immediate subdirectories, then falls back to
 * the workspace folder.
 */
export function findIgRoot(workspaceFolderPath: string, fs: FsProbe): string {
  if (isIgRoot(workspaceFolderPath, fs)) {
    return workspaceFolderPath;
  }

  for (const name of fs.readDir(workspaceFolderPath)) {
    const child = path.join(workspaceFolderPath, name);
    if (fs.isDirectory(child) && isIgRoot(child, fs)) {
      return child;
    }
  }

  return workspaceFolderPath;
}

/**
 * Lists patient test-case folders for `libraryName`.
 *
 * Cases live under `{igRoot}/input/tests` at any nested `{libraryName}` folder; each immediate
 * subdirectory except `shared` is one case. Library folder matching is case-insensitive. Returns
 * `[]` when the tests directory is missing.
 */
export function listTestCases(igRoot: string, libraryName: string, fs: FsProbe): TestCaseInfo[] {
  const testsDir = path.join(igRoot, 'input', 'tests');
  if (!fs.exists(testsDir) || !fs.isDirectory(testsDir)) {
    return [];
  }

  const cases: TestCaseInfo[] = [];
  const target = libraryName.toLowerCase();

  const visit = (dir: string, depth: number): void => {
    if (depth > MAX_TEST_WALK_DEPTH) {
      return;
    }
    for (const name of fs.readDir(dir)) {
      const child = path.join(dir, name);
      if (!fs.isDirectory(child)) {
        continue;
      }
      if (name.toLowerCase() === target) {
        collectCases(child, testsDir, fs, cases);
      }
      visit(child, depth + 1);
    }
  };

  visit(testsDir, 1);
  return cases;
}

function collectCases(
  libraryDir: string,
  testsDir: string,
  fs: FsProbe,
  out: TestCaseInfo[],
): void {
  for (const name of fs.readDir(libraryDir)) {
    if (name.toLowerCase() === SHARED_DIR) {
      continue;
    }
    const directory = path.join(libraryDir, name);
    if (!fs.isDirectory(directory)) {
      continue;
    }
    out.push({
      label: path.relative(testsDir, directory),
      directory,
      contextValue: name,
    });
  }
}

/** Parses `input/tests/config.json` text. Empty or invalid input yields `{}`. */
export function parseTestConfig(text: string): TestConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) {
    return {};
  }

  const result: TestConfig = {};
  const parameters = stringMap(parsed.parameters);
  if (parameters) {
    result.parameters = parameters;
  }
  const exclude = stringList(parsed.testCasesToExclude);
  if (exclude) {
    result.testCasesToExclude = exclude;
  }
  return result;
}

/**
 * Merges parameter maps global &lt; library &lt; test-case (later wins).
 *
 * Names listed in `exclude` or in any level's `testCasesToExclude` are omitted. Key order follows
 * first insertion in the merged map (global, then newly seen library keys, then test-case keys).
 */
export function mergeParameters(
  global: TestConfig | undefined,
  library: TestConfig | undefined,
  testCase: TestConfig | undefined,
  exclude: string[] | undefined,
): ResolvedParameter[] {
  const skipped = new Set<string>([
    ...(exclude ?? []),
    ...(global?.testCasesToExclude ?? []),
    ...(library?.testCasesToExclude ?? []),
    ...(testCase?.testCasesToExclude ?? []),
  ]);

  const merged = new Map<string, string>();
  for (const config of [global, library, testCase]) {
    if (!config?.parameters) {
      continue;
    }
    for (const [name, value] of Object.entries(config.parameters)) {
      merged.set(name, value);
    }
  }

  const resolved: ResolvedParameter[] = [];
  for (const [name, value] of merged) {
    if (skipped.has(name)) {
      continue;
    }
    resolved.push({ name, value });
  }
  return resolved;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const result = value.filter((entry): entry is string => typeof entry === 'string');
  return result.length > 0 ? result : undefined;
}
