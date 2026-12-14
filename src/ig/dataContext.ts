import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { mergeParameters, parseTestConfig, TestConfig } from './igProject';
import { getSelectedTestCase, resolveNotebookIgRoot } from './testCaseSelection';

export interface DataContext {
  igRoot: string;
  modelUri?: string; // file URI of the selected test-case folder
  context?: { contextName: string; contextValue: string };
  parameters: { name: string; value: string }[];
  terminologyDir?: string; // igRoot/input
  includePaths: string[]; // [igRoot/input/cql] when it exists
}

function readTestsConfig(igRoot: string): TestConfig | undefined {
  const configPath = path.join(igRoot, 'input', 'tests', 'config.json');
  try {
    if (!existsSync(configPath)) {
      return undefined;
    }
    return parseTestConfig(readFileSync(configPath, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Builds evaluation data paths for a notebook from the IG layout and selected test case.
 *
 * Returns `undefined` when there is no workspace folder (and no `cqlNotebook.igRoot`) so evaluation
 * stays system-only.
 */
export async function resolveDataContext(
  notebook: vscode.NotebookDocument,
): Promise<DataContext | undefined> {
  const igRoot = resolveNotebookIgRoot(notebook);
  if (!igRoot) {
    return undefined;
  }

  const inputDir = path.join(igRoot, 'input');
  const cqlDir = path.join(inputDir, 'cql');
  const selected = getSelectedTestCase(notebook);

  return {
    igRoot,
    modelUri: selected ? vscode.Uri.file(selected.directory).toString() : undefined,
    context: selected ? { contextName: 'Patient', contextValue: selected.contextValue } : undefined,
    parameters: mergeParameters(readTestsConfig(igRoot), undefined, undefined, undefined),
    terminologyDir: existsSync(inputDir) ? inputDir : undefined,
    includePaths: existsSync(cqlDir) ? [cqlDir] : [],
  };
}
