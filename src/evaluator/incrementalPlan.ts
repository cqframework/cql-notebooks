import { AssembledSegment } from '../notebook/notebookTypes';

export interface IncrementalPlan {
  evaluate: string[];
  invalidate: string[];
  /** Cells whose outputs should be updated. */
  targetCellIndices: number[];
  reset: boolean;
  clearCache: boolean;
}

/**
 * Plans a suffix evaluation for one notebook run.
 *
 * A full run (every assembled cell was requested) evaluates and invalidates every define, and sets
 * `clearCache: true` with `reset: false` to clear expression/function caches while keeping the warm
 * session (IG, NPM packages, and compiled includes) intact. An empty-segments or partial run sets
 * both `clearCache` and `reset` to `false`, leaving upstream defines in the engine cache.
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
      reset: false,
      clearCache: true,
    };
  }

  const suffix = segments.filter(segment => segment.cellIndex >= primaryCellIndex);
  const evaluate = collectDefineNames(suffix);
  return {
    evaluate,
    invalidate: evaluate.slice(),
    targetCellIndices: suffix.map(segment => segment.cellIndex),
    reset: false,
    clearCache: false,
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
    return false;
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
