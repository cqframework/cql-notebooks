import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as vscode from 'vscode';

const NOTEBOOK_TYPE = 'cql-notebook';
const CQL_RESULT_MIME = 'application/vnd.cql.result+json';
const EXECUTION_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 250;

/**
 * Smoke test for the full extension path: activation, serializer, controller, language server,
 * execution, and output mapping. It runs against `samples/hello.cqlnb` and is intentionally
 * small; detailed behavior is covered by the unit tests.
 */
export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension('cql-notebook.cql-notebook');
  assert.ok(extension, 'The CQL Notebook extension should be loaded in the Extension Host.');
  await extension.activate();

  const jar = process.env.CQL_NOTEBOOK_TEST_JAR?.trim();
  await vscode.workspace
    .getConfiguration('cqlNotebook')
    .update('languageServerJar', jar ?? '', vscode.ConfigurationTarget.Global);

  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'The E2E harness should launch VS Code with the samples folder open.');

  const sampleUri = vscode.Uri.joinPath(folder.uri, 'hello.cqlnb');
  assert.ok(fs.existsSync(sampleUri.fsPath), `Sample notebook is missing: ${sampleUri.fsPath}`);

  const notebook = await vscode.workspace.openNotebookDocument(sampleUri);
  assert.equal(notebook.notebookType, NOTEBOOK_TYPE);

  const editor = await vscode.window.showNotebookDocument(notebook);
  assert.equal(
    editor.notebook.uri.toString(),
    notebook.uri.toString(),
    'The sample notebook should be the active notebook editor.',
  );

  const codeCells = codeCellsOf(notebook);
  assert.equal(codeCells.length, 5, 'The sample notebook should contain five CQL cells.');

  await vscode.commands.executeCommand('notebook.execute');
  await waitForExecution(notebook, EXECUTION_TIMEOUT_MS);

  const failed = codeCellsOf(notebook)
    .filter(cell => cell.executionSummary?.success !== true)
    .map(cell => cell.index);
  assert.deepEqual(
    failed,
    [],
    'Every CQL cell in the sample notebook should execute successfully.',
  );

  assertTextOutput(notebook, `define "Greeting": 'Hello from CQL'`, 'Greeting = Hello from CQL');
  assertTextOutput(notebook, 'Sum({ 1, 2, 3 })', '6');
  assertTextOutput(notebook, '"Greeting"', 'Hello from CQL');

  const greeting = cellWithText(notebook, '"Greeting"');
  assert.ok(greeting, 'The Greeting expression cell should exist.');
  const structured = itemsOf(greeting).find(item => item.mime === CQL_RESULT_MIME);
  assert.ok(structured, `The Greeting cell should include a ${CQL_RESULT_MIME} item.`);

  const payload = JSON.parse(new TextDecoder().decode(structured.data)) as {
    libraryName?: string;
    cellIndex?: number;
    results?: Array<{ name?: string; value?: string; role?: string }>;
  };
  assert.equal(payload.libraryName, 'hello');
  assert.equal(payload.cellIndex, greeting.index);
  assert.equal(payload.results?.length, 1);
  assert.match(payload.results?.[0]?.name ?? '', /^__cell_\d+$/);
  assert.equal(payload.results?.[0]?.value, 'Hello from CQL');
  assert.equal(payload.results?.[0]?.role, 'expression');
}

function codeCellsOf(notebook: vscode.NotebookDocument): vscode.NotebookCell[] {
  return notebook.getCells().filter(cell => cell.kind === vscode.NotebookCellKind.Code);
}

function cellWithText(
  notebook: vscode.NotebookDocument,
  text: string,
): vscode.NotebookCell | undefined {
  return codeCellsOf(notebook).find(cell => cell.document.getText().trim() === text);
}

function itemsOf(cell: vscode.NotebookCell): vscode.NotebookCellOutputItem[] {
  return cell.outputs.flatMap(output => output.items);
}

function textOutput(cell: vscode.NotebookCell): string {
  return itemsOf(cell)
    .filter(item => item.mime === 'text/plain')
    .map(item => new TextDecoder().decode(item.data))
    .join('\n');
}

function assertTextOutput(
  notebook: vscode.NotebookDocument,
  source: string,
  expected: string,
): void {
  const cell = cellWithText(notebook, source);
  assert.ok(cell, `No code cell with source: ${source}`);
  assert.equal(
    textOutput(cell).trim(),
    expected,
    `Unexpected output for the cell that contains: ${source}`,
  );
}

async function waitForExecution(
  notebook: vscode.NotebookDocument,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const cells = codeCellsOf(notebook);
    if (cells.length > 0 && cells.every(cell => cell.executionSummary?.success !== undefined)) {
      return;
    }
    await delay(POLL_INTERVAL_MS);
  }

  const pending = codeCellsOf(notebook)
    .filter(cell => cell.executionSummary?.success === undefined)
    .map(cell => cell.index);
  throw new Error(
    `Timed out waiting for notebook execution (pending cell indices: ${pending.join(', ')}).`,
  );
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
