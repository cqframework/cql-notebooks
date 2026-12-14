import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { CQL_RESULT_MIME } from './resultMapper';

export const NOTEBOOK_TYPE = 'cql-notebook';
export const NOTEBOOK_EXTENSION = '.cqlnb';

const ERROR_MIME = 'application/vnd.code.notebook.error';
const DEFAULT_NBFORMAT_MINOR = 5;

interface NbformatCell {
  cell_type?: unknown;
  id?: unknown;
  metadata?: unknown;
  source?: unknown;
  execution_count?: unknown;
  outputs?: unknown;
  [key: string]: unknown;
}

interface NbformatNotebook {
  nbformat?: unknown;
  nbformat_minor?: unknown;
  metadata?: unknown;
  cells?: unknown;
  [key: string]: unknown;
}

/**
 * Maps Jupyter `nbformat` 4 JSON to and from `vscode.NotebookData`.
 *
 * `.cqlnb` files use `nbformat` for a well-specified, diffable structure. CQL-specific metadata
 * lives under `metadata.cql`; unknown metadata is preserved. See ADR 0002.
 */
export class CqlNotebookSerializer implements vscode.NotebookSerializer {
  deserializeNotebook(content: Uint8Array, _token: vscode.CancellationToken): vscode.NotebookData {
    return deserializeNotebookText(new TextDecoder('utf-8').decode(content));
  }

  serializeNotebook(data: vscode.NotebookData, _token: vscode.CancellationToken): Uint8Array {
    return new TextEncoder().encode(serializeNotebookText(data));
  }
}

/** Parses nbformat JSON into notebook data. Throws a user-facing error on malformed input. */
export function deserializeNotebookText(text: string): vscode.NotebookData {
  if (text.trim().length === 0) {
    return createEmptyNotebookData();
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `This file is not valid notebook JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isRecord(raw)) {
    throw new Error('This file is not a CQL notebook: the top-level JSON value is not an object.');
  }

  const notebook = raw as NbformatNotebook;
  if (notebook.nbformat !== undefined && notebook.nbformat !== 4) {
    throw new Error(
      `Unsupported notebook format ${String(notebook.nbformat)}. CQL Notebook supports nbformat 4.`,
    );
  }

  const metadata = isRecord(notebook.metadata) ? { ...notebook.metadata } : {};
  if (!isRecord(metadata.kernelspec)) {
    metadata.kernelspec = defaultKernelspec();
  }
  if (!isRecord(metadata.language_info)) {
    metadata.language_info = defaultLanguageInfo();
  }

  const cells = Array.isArray(notebook.cells) ? notebook.cells : [];
  return new vscode.NotebookData(cells.map(cell => deserializeCell(cell)));
}

/** Serializes notebook data as pretty-printed nbformat JSON with a trailing newline. */
export function serializeNotebookText(data: vscode.NotebookData): string {
  const metadata = { ...data.metadata };
  const notebook: NbformatNotebook = {
    nbformat: 4,
    nbformat_minor: DEFAULT_NBFORMAT_MINOR,
    metadata,
    cells: data.cells.map(cell => serializeCell(cell)),
  };
  return `${JSON.stringify(notebook, null, 1)}\n`;
}

/** Creates the notebook content used by the "New CQL Notebook" command. */
export function createEmptyNotebookData(fhirVersion: 'R4' | 'R5' = 'R4'): vscode.NotebookData {
  const data = new vscode.NotebookData([
    new vscode.NotebookCellData(
      vscode.NotebookCellKind.Markup,
      [
        '# Untitled CQL notebook',
        '',
        'A notebook is one CQL library. Declaration cells (`using`, `include`, `parameter`,',
        '`context`, `define`, ...) are inserted into the library; any other code cell is an',
        'expression that is wrapped in a generated `define` and evaluated.',
      ].join('\n'),
      'markdown',
    ),
    new vscode.NotebookCellData(
      vscode.NotebookCellKind.Code,
      `using FHIR version '${fhirVersion === 'R5' ? '5.0.0' : '4.0.1'}'`,
      'cql',
    ),
    new vscode.NotebookCellData(
      vscode.NotebookCellKind.Code,
      'define "Greeting": \'Hello from CQL\'',
      'cql',
    ),
    new vscode.NotebookCellData(vscode.NotebookCellKind.Code, '"Greeting"', 'cql'),
  ]);

  data.metadata = {
    kernelspec: defaultKernelspec(),
    language_info: defaultLanguageInfo(),
    cql: { fhirVersion },
  };
  return data;
}

function defaultKernelspec(): Record<string, unknown> {
  return { name: 'cql', display_name: 'CQL', language: 'cql' };
}

function defaultLanguageInfo(): Record<string, unknown> {
  return { name: 'cql', file_extension: '.cql', mimetype: 'text/x-cql' };
}

function deserializeCell(raw: unknown): vscode.NotebookCellData {
  if (!isRecord(raw)) {
    throw new Error('This file is not a CQL notebook: a cell is not an object.');
  }

  const cell = raw as NbformatCell;
  const metadata = isRecord(cell.metadata) ? { ...cell.metadata } : {};
  if (typeof cell.id === 'string' && cell.id.length > 0) {
    metadata.id = cell.id;
  }

  const isMarkdown = cell.cell_type === 'markdown' || cell.cell_type === 'raw';
  if (isMarkdown) {
    return new vscode.NotebookCellData(
      vscode.NotebookCellKind.Markup,
      joinSource(cell.source),
      'markdown',
    );
  }

  const languageId =
    typeof metadata.languageId === 'string' && metadata.languageId.length > 0
      ? metadata.languageId
      : 'cql';

  const data = new vscode.NotebookCellData(
    vscode.NotebookCellKind.Code,
    joinSource(cell.source),
    languageId,
  );
  data.metadata = metadata;
  data.outputs = deserializeOutputs(cell.outputs);

  if (typeof cell.execution_count === 'number' && cell.execution_count > 0) {
    data.executionSummary = { executionOrder: cell.execution_count };
  }

  return data;
}

function serializeCell(cell: vscode.NotebookCellData): NbformatCell {
  const metadata = { ...cell.metadata };
  const id = typeof metadata.id === 'string' ? metadata.id : randomUUID();
  delete metadata.id;

  if (cell.kind === vscode.NotebookCellKind.Markup) {
    return {
      cell_type: 'markdown',
      id,
      metadata,
      source: cell.value,
    };
  }

  if (cell.languageId === 'cql') {
    delete metadata.languageId;
  } else {
    metadata.languageId = cell.languageId;
  }

  return {
    cell_type: 'code',
    id,
    metadata,
    source: cell.value,
    execution_count: cell.executionSummary?.executionOrder ?? null,
    outputs: serializeOutputs(cell.outputs ?? []),
  };
}

function deserializeOutputs(raw: unknown): vscode.NotebookCellOutput[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const outputs: vscode.NotebookCellOutput[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }

    if (item.output_type === 'error') {
      const name = typeof item.ename === 'string' ? item.ename : 'Error';
      const message = typeof item.evalue === 'string' ? item.evalue : 'CQL evaluation failed.';
      const traceback = Array.isArray(item.traceback) ? item.traceback.join('\n') : '';
      const error = new Error(message);
      error.name = name;
      if (traceback) {
        error.stack = traceback;
      }
      outputs.push(new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.error(error)]));
      continue;
    }

    if (item.output_type === 'stream') {
      outputs.push(
        new vscode.NotebookCellOutput([
          vscode.NotebookCellOutputItem.text(joinSource(item.text), 'text/plain'),
        ]),
      );
      continue;
    }

    if (
      item.output_type === 'execute_result' ||
      item.output_type === 'display_data' ||
      item.output_type === 'update_display_data'
    ) {
      const data = isRecord(item.data) ? item.data : {};
      const items: vscode.NotebookCellOutputItem[] = [];

      const text = data['text/plain'];
      if (text !== undefined) {
        items.push(vscode.NotebookCellOutputItem.text(joinSource(text), 'text/plain'));
      }

      const cql = data[CQL_RESULT_MIME];
      if (cql !== undefined) {
        items.push(toJsonItem(cql, CQL_RESULT_MIME));
      }

      if (items.length === 0) {
        const json = data['application/json'];
        items.push(
          json === undefined
            ? vscode.NotebookCellOutputItem.text('', 'text/plain')
            : toJsonItem(json, 'application/json'),
        );
      }

      outputs.push(new vscode.NotebookCellOutput(items));
    }
  }

  return outputs;
}

function serializeOutputs(outputs: readonly vscode.NotebookCellOutput[]): unknown[] {
  const serialized: unknown[] = [];

  for (const output of outputs) {
    const errorItem = output.items.find(item => item.mime === ERROR_MIME);
    if (errorItem) {
      const error = parseErrorItem(errorItem);
      serialized.push({
        output_type: 'error',
        ename: error.name,
        evalue: error.message,
        traceback: error.stack ? error.stack.split(/\r?\n/) : [],
      });
      continue;
    }

    const data: Record<string, unknown> = {};
    for (const item of output.items) {
      const text = new TextDecoder('utf-8').decode(item.data);
      if (item.mime === 'text/plain') {
        data['text/plain'] = text;
      } else if (item.mime === CQL_RESULT_MIME || item.mime === 'application/json') {
        try {
          data[item.mime] = JSON.parse(text);
        } catch {
          data[item.mime] = text;
        }
      }
    }

    if (Object.keys(data).length > 0) {
      serialized.push({ output_type: 'display_data', data, metadata: {} });
    }
  }

  return serialized;
}

function toJsonItem(value: unknown, mime: string): vscode.NotebookCellOutputItem {
  return typeof value === 'string'
    ? vscode.NotebookCellOutputItem.text(value, mime)
    : vscode.NotebookCellOutputItem.json(value, mime);
}

function parseErrorItem(item: vscode.NotebookCellOutputItem): {
  name: string;
  message: string;
  stack?: string;
} {
  try {
    const value = JSON.parse(new TextDecoder('utf-8').decode(item.data)) as unknown;
    if (isRecord(value)) {
      return {
        name: typeof value.name === 'string' ? value.name : 'Error',
        message: typeof value.message === 'string' ? value.message : 'CQL evaluation failed.',
        stack: typeof value.stack === 'string' ? value.stack : undefined,
      };
    }
  } catch {
    // Fall through to the raw text.
  }

  return {
    name: 'Error',
    message: new TextDecoder('utf-8').decode(item.data),
  };
}

/** Joins an nbformat `source` or `text` value, which may be a string or an array of lines. */
function joinSource(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.filter((line): line is string => typeof line === 'string').join('');
  }
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
