import { ExecuteCqlResponse } from '../languageServer/protocol';
import { AssembledSegment, MappedOutput, NotebookAssembly } from './notebookTypes';
import { isExpressionDefineName } from './notebookAssembler';

/** MIME type for the structured payload consumed by a future CQL output renderer. */
export const CQL_RESULT_MIME = 'application/vnd.cql.result+json';

export interface MappingInput {
  assembly: NotebookAssembly;
  response: ExecuteCqlResponse;
  /** Cells whose outputs should be updated (the cells the user ran). */
  targetCellIndices: readonly number[];
  /** Cell that receives library-level errors and logs. */
  primaryCellIndex: number;
}

export interface MappingResult {
  outputs: Map<number, MappedOutput[]>;
  success: boolean;
  error?: string;
}

interface CellValue {
  name: string;
  value: string;
  role: 'definition' | 'expression';
}

/**
 * Maps an `executeCql` response back to notebook cells using the assembly's segment table.
 *
 * The server returns a flat list of evaluated expression names. The segment table tells us which
 * cell declared each name. Synthetic `__cell_<n>` names belong to expression cells and are shown
 * without a name; regular defines are shown as `Name = value`.
 */
export function mapExecutionResult(input: MappingInput): MappingResult {
  const { assembly, response, targetCellIndices, primaryCellIndex } = input;
  const targets = new Set(targetCellIndices);
  const outputs = new Map<number, MappedOutput[]>();
  for (const index of targetCellIndices) {
    outputs.set(index, []);
  }

  const defineIndex = indexDefines(assembly);
  const valuesByCell = new Map<number, CellValue[]>();
  const errors: string[] = [];
  const logs: string[] = [];

  for (const library of response.results ?? []) {
    const expressions = library.expressions ?? [];
    if (isServerErrorResult(expressions)) {
      errors.push(expressions[0].value);
      continue;
    }

    for (const expression of expressions) {
      const segment = findSegment(defineIndex, expression.name, assembly);
      const cellIndex = segment?.cellIndex ?? primaryCellIndex;
      if (!targets.has(cellIndex)) {
        continue;
      }
      const role =
        segment?.role ?? (isExpressionDefineName(expression.name) ? 'expression' : 'definition');
      const cellValues = valuesByCell.get(cellIndex) ?? [];
      cellValues.push({ name: expression.name, value: expression.value, role });
      valuesByCell.set(cellIndex, cellValues);
    }

    for (const parameter of library.usedDefaultParameters ?? []) {
      logs.push(`Parameter "${parameter.name}" used its default value: ${parameter.value}`);
    }
  }

  if (response.logs && response.logs.length > 0) {
    logs.push(...response.logs);
  }

  if (errors.length > 0) {
    const message = [...new Set(errors)].join('\n\n');
    outputs.set(primaryCellIndex, [
      { type: 'error', error: new Error(message) },
      { type: 'text', text: message },
    ]);
    return { outputs, success: false, error: message };
  }

  if (logs.length > 0) {
    const primaryValues = valuesByCell.get(primaryCellIndex) ?? [];
    primaryValues.push({
      name: 'CQL Language Server',
      value: logs.join('\n'),
      role: 'definition',
    });
    valuesByCell.set(primaryCellIndex, primaryValues);
  }

  let anyOutput = false;
  for (const cellIndex of targetCellIndices) {
    const values = valuesByCell.get(cellIndex);
    if (!values || values.length === 0) {
      continue;
    }

    const text = values.map(formatValue).join('\n');
    const payload = {
      libraryName: assembly.libraryName,
      cellIndex,
      results: values.map(value => ({
        name: value.name,
        value: value.value,
        role: value.role,
      })),
    };

    outputs.set(cellIndex, [
      { type: 'text', text },
      { type: 'json', value: payload, mime: CQL_RESULT_MIME },
    ]);
    anyOutput = true;
  }

  if (!anyOutput && targetCellIndices.includes(primaryCellIndex)) {
    outputs.set(primaryCellIndex, [
      { type: 'text', text: 'The notebook evaluated successfully but produced no values.' },
    ]);
  }

  return { outputs, success: true };
}

/** Builds a lookup from every declared define name to its segment. */
export function indexDefines(assembly: NotebookAssembly): Map<string, AssembledSegment> {
  const index = new Map<string, AssembledSegment>();
  for (const segment of assembly.segments) {
    for (const name of segment.defineNames) {
      index.set(name, segment);
    }
  }
  return index;
}

function findSegment(
  index: Map<string, AssembledSegment>,
  name: string,
  assembly: NotebookAssembly,
): AssembledSegment | undefined {
  const direct = index.get(name);
  if (direct) {
    return direct;
  }

  // Defensive fallback: if a future server version renames or omits the synthetic prefix, try to
  // recover the cell from the numeric suffix.
  if (isExpressionDefineName(name)) {
    const cellIndex = Number(name.slice('__cell_'.length));
    return assembly.segments.find(segment => segment.cellIndex === cellIndex);
  }
  return undefined;
}

function isServerErrorResult(expressions: { name: string }[]): boolean {
  return expressions.length === 1 && expressions[0].name === 'Error';
}

function formatValue(value: CellValue): string {
  if (value.role === 'expression') {
    return value.value;
  }
  return `${value.name} = ${value.value}`;
}
