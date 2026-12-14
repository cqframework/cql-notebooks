import { AssembledSegment } from '../notebook/notebookTypes';

export interface IncrementalPlan {
  evaluate: string[];
  invalidate: string[];
  /** Cells whose outputs should be updated. */
  targetCellIndices: number[];
  reset: boolean;
}

/**
 * Plans a suffix evaluation for one notebook run.
 *
 * A full run (every assembled cell was requested) evaluates and invalidates every define, and
 * resets the companion session. A partial run evaluates the primary cell and every later segment;
 * upstream defines are left in the engine cache.
 */
export function planIncrementalExecution(args: {
  segments: AssembledSegment[];
  primaryCellIndex: number;
  requestedCellIndices: readonly number[];
}): IncrementalPlan {
  const { segments, primaryCellIndex, requestedCellIndices } = args;
  const runAll = isFullRun(segments, requestedCellIndices);

  if (runAll) {
    const evaluate = collectDefineNames(segments);
    return {
      evaluate,
      invalidate: evaluate.slice(),
      targetCellIndices: segments.map(segment => segment.cellIndex),
      reset: true,
    };
  }

  const suffix = segments.filter(segment => segment.cellIndex >= primaryCellIndex);
  const evaluate = collectDefineNames(suffix);
  return {
    evaluate,
    invalidate: evaluate.slice(),
    targetCellIndices: suffix.map(segment => segment.cellIndex),
    reset: false,
  };
}

/** Define names declared in cells before `primaryCellIndex`. */
export function upstreamDefineNames(
  segments: readonly AssembledSegment[],
  primaryCellIndex: number,
): string[] {
  return collectDefineNames(segments.filter(segment => segment.cellIndex < primaryCellIndex));
}

function isFullRun(
  segments: readonly AssembledSegment[],
  requestedCellIndices: readonly number[],
): boolean {
  if (segments.length === 0) {
    return true;
  }
  const requested = new Set(requestedCellIndices);
  return segments.every(segment => requested.has(segment.cellIndex));
}

function collectDefineNames(segments: readonly AssembledSegment[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const segment of segments) {
    for (const name of segment.defineNames) {
      if (seen.has(name)) {
        continue;
      }
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}
