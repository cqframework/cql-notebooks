/**
 * Locates `define` declarations in a notebook cell so they can be mapped onto the assembled
 * library that the CQL-LS debug adapter actually steps through.
 *
 * The pattern matches `notebookAssembler.ts` (`DEFINE_PATTERN`): quoted or unquoted names, with
 * optional `private`/`public`/`fluent`/`function` prefixes.
 */

const DEFINE_PATTERN =
  /^\s*define\s+(?:(?:private|public)\s+)?(?:fluent\s+)?(?:function\s+)?(?:"((?:[^"\\]|\\.)*)"|([A-Za-z_][A-Za-z0-9_]*))\s*(?:\([^)]*\))?\s*:/i;

/** A `define` in assembled-library coordinates. `line` is 0-based. */
export interface DefineLine {
  name: string;
  line: number;
}

/**
 * Returns each `define` in `cellSource`, translated to 0-based lines in the assembled library
 * (`cellStartLine + local line index`). Expression cells with no declarations yield `[]`.
 */
export function defineBreakpointLines(args: {
  cellSource: string;
  cellStartLine: number;
}): DefineLine[] {
  const lines = args.cellSource.replace(/\r\n?/g, '\n').split('\n');
  const result: DefineLine[] = [];

  for (let localLine = 0; localLine < lines.length; localLine++) {
    const match = DEFINE_PATTERN.exec(lines[localLine]);
    if (!match) {
      continue;
    }
    const name = match[1] ?? match[2];
    if (name) {
      result.push({ name, line: args.cellStartLine + localLine });
    }
  }

  return result;
}
