import {
  AssembledSegment,
  CellOrderViolation,
  CellRole,
  CqlNotebookMetadata,
  NotebookAssembly,
  NotebookCellInput,
  ResolvedCellRole,
} from './notebookTypes';

/**
 * CQL declarations that may appear at the top level of a library. If a cell starts with one of
 * these, it is a library fragment; otherwise it is treated as an expression.
 *
 * See ADR 0007 (cell roles).
 */
const DECLARATION_KEYWORDS = new Set([
  'library',
  'using',
  'include',
  'codesystem',
  'valueset',
  'code',
  'concept',
  'parameter',
  'context',
  'define',
]);

/**
 * CQL 1.5.3 grammar (`libraryDefinition? definition* statement*`): declarations must appear before
 * statements (`define`/`context`/function). A `library` declaration, if present, must be first.
 * See https://cql.hl7.org/N1A/08-a-cqlsyntax.html#declarations-2
 */
const DEFINITION_KEYWORDS = new Set([
  'using',
  'include',
  'codesystem',
  'valueset',
  'code',
  'concept',
  'parameter',
]);
const STATEMENT_KEYWORDS = new Set(['define', 'context']);
const LIBRARY_KEYWORD = 'library';

type CqlSection = 'library' | 'definition' | 'statement';

function classifyKeyword(keyword: string | undefined): CqlSection | undefined {
  if (!keyword) {
    return undefined;
  }
  const lower = keyword.toLowerCase();
  if (lower === LIBRARY_KEYWORD) {
    return 'library';
  }
  if (DEFINITION_KEYWORDS.has(lower)) {
    return 'definition';
  }
  if (STATEMENT_KEYWORDS.has(lower)) {
    return 'statement';
  }
  return undefined;
}

const DEFINE_PATTERN =
  /^\s*define\s+(?:(?:private|public)\s+)?(?:fluent\s+)?(?:function\s+)?(?:"((?:[^"\\]|\\.)*)"|([A-Za-z_][A-Za-z0-9_]*))\s*(?:\([^)]*\))?\s*:/i;

const DEFAULT_LIBRARY_NAME = 'CqlNotebook';
const DEFAULT_LIBRARY_VERSION = '1.0.0';

export interface AssembleOptions {
  libraryName: string;
  libraryVersion?: string;
}

/** Returns the synthetic define name used for a bare expression cell. */
export function expressionDefineName(cellIndex: number): string {
  return `__cell_${cellIndex}`;
}

/** True when a define name was generated for an expression cell. */
export function isExpressionDefineName(name: string): boolean {
  return /^__cell_\d+$/.test(name);
}

/**
 * Normalizes a notebook name into a valid CQL library identifier.
 *
 * CQL identifiers are letters, digits, and underscores, and cannot start with a digit. We keep the
 * transformation predictable so the generated file name is stable across sessions.
 */
export function sanitizeLibraryName(name: string | undefined): string {
  const normalized = (name ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!normalized) {
    return DEFAULT_LIBRARY_NAME;
  }

  const prefixed = /^[0-9]/.test(normalized) ? `N_${normalized}` : normalized;
  return prefixed.slice(0, 64);
}

/** Returns the first token of a cell after leading whitespace and comments. */
export function firstMeaningfulToken(source: string): string | undefined {
  const text = stripLeadingTrivia(source);
  const match = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(text);
  return match?.[1];
}

/** Uses the declaration heuristic from ADR 0007. */
export function inferCellRole(source: string): ResolvedCellRole {
  const text = stripLeadingTrivia(source);
  // A cell containing only comments or whitespace is harmless as a fragment.
  if (text.trim().length === 0) {
    return 'definition';
  }

  const match = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(text);
  // Anything that does not begin with an identifier (a number, a string, `(`) is an expression.
  if (!match) {
    return 'expression';
  }

  return DECLARATION_KEYWORDS.has(match[1].toLowerCase()) ? 'definition' : 'expression';
}

/** Resolves the effective role for a cell, honoring an explicit metadata override. */
export function resolveCellRole(source: string, role?: CellRole): ResolvedCellRole {
  if (role === 'definition' || role === 'expression') {
    return role;
  }
  return inferCellRole(source);
}

/** Extracts the names of `define`s declared directly in a fragment. */
export function extractDefineNames(source: string): string[] {
  const names = new Set<string>();
  for (const line of source.replace(/\r\n?/g, '\n').split('\n')) {
    const match = DEFINE_PATTERN.exec(line);
    if (!match) {
      continue;
    }
    const name = match[1] ?? match[2];
    if (name) {
      names.add(name);
    }
  }
  return [...names];
}

/**
 * Concatenates code cells into one synthetic CQL library.
 *
 * - A generated `library <Name> version '<Version>'` header comes first.
 * - Definition cells are inserted verbatim, in notebook order.
 * - Expression cells become `define "__cell_<index>":` followed by the cell source.
 * - A blank line separates cells so adjacent declarations cannot merge.
 *
 * The returned segment table is the source map used to attach results back to cells.
 */
export function assembleNotebook(
  cells: readonly NotebookCellInput[],
  options: AssembleOptions,
): NotebookAssembly {
  const libraryName = sanitizeLibraryName(options.libraryName);
  const libraryVersion = sanitizeLibraryVersion(options.libraryVersion);

  const lines: string[] = [`library ${libraryName} version '${libraryVersion}'`, ''];
  const segments: AssembledSegment[] = [];

  for (const cell of cells) {
    const source = normalizeNewlines(cell.value);
    if (source.trim().length === 0) {
      continue;
    }

    const role = resolveCellRole(source, cell.role);
    const startLine = lines.length;
    let defineNames: string[];

    if (role === 'expression') {
      const defineName = expressionDefineName(cell.index);
      lines.push(`define "${defineName}":`);
      lines.push(...source.split('\n'));
      defineNames = [defineName];
    } else {
      lines.push(...source.split('\n'));
      defineNames = extractDefineNames(source);
    }

    segments.push({
      cellIndex: cell.index,
      role,
      startLine,
      endLine: lines.length,
      defineNames,
    });

    // Keep cells visually separated; harmless to the CQL parser.
    lines.push('');
  }

  return {
    libraryName,
    libraryVersion,
    librarySource: `${lines.join('\n')}\n`,
    segments,
  };
}

/** Reads `metadata.cql` without assuming its shape. */
export function readCqlMetadata(metadata: unknown): CqlNotebookMetadata {
  if (!isRecord(metadata)) {
    return {};
  }
  const cql = metadata.cql;
  if (!isRecord(cql)) {
    return {};
  }

  const result: CqlNotebookMetadata = {};
  if (cql.fhirVersion === 'R4' || cql.fhirVersion === 'R5') {
    result.fhirVersion = cql.fhirVersion;
  }
  if (typeof cql.libraryName === 'string' && cql.libraryName.trim()) {
    result.libraryName = cql.libraryName;
  }
  if (typeof cql.libraryVersion === 'string' && cql.libraryVersion.trim()) {
    result.libraryVersion = cql.libraryVersion;
  }
  if (typeof cql.contextName === 'string' && cql.contextName.trim()) {
    result.contextName = cql.contextName;
  }
  if (typeof cql.contextValue === 'string') {
    result.contextValue = cql.contextValue;
  }
  return result;
}

/** Reads a cell's explicit role from `metadata.cql.role`. */
export function readCellRole(metadata: unknown): CellRole | undefined {
  if (!isRecord(metadata) || !isRecord(metadata.cql)) {
    return undefined;
  }
  const role = metadata.cql.role;
  return role === 'definition' || role === 'expression' || role === 'auto' ? role : undefined;
}

/**
 * Checks notebook cell order against the CQL library structure.
 *
 * CQL 1.5.3 grammar: `library libraryDefinition? definition* statement* EOF`
 * (https://cql.hl7.org/N1A/08-a-cqlsyntax.html#declarations-2). Declarations
 * (`using`, `include`, `codesystem`, `valueset`, `code`, `concept`, `parameter`) must come
 * before statements (`define`, `context`, and bare expression cells, which assemble as defines).
 * A `library` declaration is not allowed in cells because the assembler generates the header.
 */
export function findCellOrderViolations(cells: readonly NotebookCellInput[]): CellOrderViolation[] {
  const violations: CellOrderViolation[] = [];
  let seenStatement = false;
  let seenLibrary = false;

  for (const cell of cells) {
    const source = normalizeNewlines(cell.value);
    if (source.trim().length === 0) {
      continue;
    }

    const role = resolveCellRole(source, cell.role);
    const keyword = firstMeaningfulToken(source)?.toLowerCase();
    // Prefer the grammar for actual CQL keywords; fall back to role for unknown/empty fragments.
    const section = classifyKeyword(keyword) ?? (role === 'expression' ? 'statement' : undefined);

    if (section === 'library') {
      // The assembler emits the library header; a library declaration in a cell would duplicate it.
      violations.push({
        cellIndex: cell.index,
        keyword: keyword ?? LIBRARY_KEYWORD,
        message:
          'A `library` declaration is not allowed in a notebook cell. The notebook name and version set the library header automatically.',
      });
      seenLibrary = true;
      continue;
    }

    if (section === 'statement') {
      seenStatement = true;
      continue;
    }

    if (section === 'definition') {
      if (seenStatement) {
        const label = keyword ? `\`${keyword}\`` : 'This declaration';
        violations.push({
          cellIndex: cell.index,
          keyword,
          message: `${label} must appear before any \`define\`/expression cells. CQL requires declarations (using/include/parameter/terminology) before definitions.`,
        });
      }
      continue;
    }

    // Unknown fragment: don't block. (e.g. a definition-role cell starting with an unfamiliar token)
    void seenLibrary;
  }

  return violations;
}

function sanitizeLibraryVersion(version: string | undefined): string {
  const normalized = (version ?? '').replace(/'/g, '').trim();
  return normalized || DEFAULT_LIBRARY_VERSION;
}

function normalizeNewlines(value: string): string {
  return value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function stripLeadingTrivia(source: string): string {
  let text = normalizeNewlines(source).trimStart();
  for (;;) {
    if (text.startsWith('//')) {
      const newline = text.indexOf('\n');
      text = newline === -1 ? '' : text.slice(newline + 1).trimStart();
      continue;
    }
    if (text.startsWith('/*')) {
      const close = text.indexOf('*/', 2);
      text = close === -1 ? '' : text.slice(close + 2).trimStart();
      continue;
    }
    return text;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
