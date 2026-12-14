import { existsSync, readdirSync, statSync } from 'node:fs';
import * as vscode from 'vscode';
import { readCqlMetadata, sanitizeLibraryName } from '../notebook/notebookAssembler';
import { findIgRoot, FsProbe, listTestCases } from './igProject';

const MEMENTO_KEY = 'cqlNotebook.testCase';

export interface SelectedTestCase {
  directory: string;
  contextValue: string;
}

type SelectionStore = Record<string, SelectedTestCase>;

let workspaceState: vscode.Memento | undefined;

function nodeFsProbe(): FsProbe {
  return {
    exists: target => existsSync(target),
    isDirectory: target => {
      try {
        return statSync(target).isDirectory();
      } catch {
        return false;
      }
    },
    readDir: dir => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    },
  };
}

function notebookKey(notebook: vscode.NotebookDocument): string {
  return notebook.uri.toString();
}

function readStore(): SelectionStore {
  return { ...(workspaceState?.get<SelectionStore>(MEMENTO_KEY, {}) ?? {}) };
}

async function writeStore(store: SelectionStore): Promise<void> {
  await workspaceState?.update(MEMENTO_KEY, store);
}

/** Resolves the IG root from `cqlNotebook.igRoot` or auto-detects it. */
export function resolveNotebookIgRoot(notebook: vscode.NotebookDocument): string | undefined {
  const configured = vscode.workspace
    .getConfiguration('cqlNotebook')
    .get<string>('igRoot', '')
    .trim();
  if (configured) {
    return configured;
  }
  const folder = vscode.workspace.getWorkspaceFolder(notebook.uri);
  if (!folder) {
    return undefined;
  }
  return findIgRoot(folder.uri.fsPath, nodeFsProbe());
}

function notebookLibraryName(notebook: vscode.NotebookDocument): string {
  const metadata = readCqlMetadata(notebook.metadata);
  if (metadata.libraryName) {
    return sanitizeLibraryName(metadata.libraryName);
  }
  const last =
    notebook.uri.path
      .split('/')
      .filter(segment => segment.length > 0)
      .pop() ?? '';
  return sanitizeLibraryName(last.replace(/\.cqlnb$/i, ''));
}

/** Reads the per-notebook test-case selection from workspace state. */
export function getSelectedTestCase(
  notebook: vscode.NotebookDocument,
): SelectedTestCase | undefined {
  return readStore()[notebookKey(notebook)];
}

/** Clears the test-case selection for `notebook`. */
export async function clearTestCase(notebook: vscode.NotebookDocument): Promise<void> {
  const store = readStore();
  delete store[notebookKey(notebook)];
  await writeStore(store);
}

/**
 * Prompts for a test case under the notebook's IG `input/tests` tree and stores the choice.
 */
export async function selectTestCase(notebook: vscode.NotebookDocument): Promise<void> {
  const libraryName = notebookLibraryName(notebook);
  const igRoot = resolveNotebookIgRoot(notebook);
  const cases = igRoot ? listTestCases(igRoot, libraryName, nodeFsProbe()) : [];
  if (cases.length === 0) {
    void vscode.window.showInformationMessage(
      `No test cases were found for library ${libraryName}.`,
    );
    return;
  }

  const picked = await vscode.window.showQuickPick(
    cases.map(testCase => ({
      label: testCase.contextValue,
      description: testCase.label,
      testCase,
    })),
    {
      title: 'Select CQL test case',
      placeHolder: 'Test case',
      matchOnDescription: true,
    },
  );
  if (!picked) {
    return;
  }

  const store = readStore();
  const selected: SelectedTestCase = {
    directory: picked.testCase.directory,
    contextValue: picked.testCase.contextValue,
  };
  store[notebookKey(notebook)] = selected;
  await writeStore(store);
}

/** Registers `cqlNotebook.selectTestCase` and `cqlNotebook.clearTestCase`. */
export function registerTestCaseCommands(context: vscode.ExtensionContext): vscode.Disposable {
  workspaceState = context.workspaceState;
  return vscode.Disposable.from(
    vscode.commands.registerCommand('cqlNotebook.selectTestCase', () => {
      const notebook = vscode.window.activeNotebookEditor?.notebook;
      if (!notebook) {
        return;
      }
      return selectTestCase(notebook);
    }),
    vscode.commands.registerCommand('cqlNotebook.clearTestCase', () => {
      const notebook = vscode.window.activeNotebookEditor?.notebook;
      if (!notebook) {
        return;
      }
      return clearTestCase(notebook);
    }),
  );
}
