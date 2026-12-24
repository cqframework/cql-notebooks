import assert from 'node:assert/strict';
import test from 'node:test';
import { planIncrementalExecution, upstreamDefineNames } from '../evaluator/incrementalPlan';
import { assembleNotebook } from '../notebook/notebookAssembler';

const assembly = assembleNotebook(
  [
    { index: 0, value: 'define "Greeting": \'hello\'' },
    { index: 1, value: '"Greeting"' },
    { index: 2, value: 'define "Count": 2' },
  ],
  { libraryName: 'Test' },
);

test('run all evaluates every define and clears cache without resetting', () => {
  const plan = planIncrementalExecution({
    segments: assembly.segments,
    primaryCellIndex: 0,
    requestedCellIndices: assembly.segments.map(segment => segment.cellIndex),
  });

  assert.equal(plan.reset, false);
  assert.equal(plan.clearCache, true);
  assert.deepEqual(plan.evaluate, ['Greeting', '__cell_1', 'Count']);
  assert.deepEqual(plan.invalidate, ['Greeting', '__cell_1', 'Count']);
  assert.deepEqual(plan.targetCellIndices, [0, 1, 2]);
});

test('run middle cell evaluates that cell and later only', () => {
  const plan = planIncrementalExecution({
    segments: assembly.segments,
    primaryCellIndex: 1,
    requestedCellIndices: [1],
  });

  assert.equal(plan.reset, false);
  assert.equal(plan.clearCache, false);
  assert.deepEqual(plan.evaluate, ['__cell_1', 'Count']);
  assert.deepEqual(plan.invalidate, ['__cell_1', 'Count']);
  assert.deepEqual(plan.targetCellIndices, [1, 2]);
  assert.deepEqual(upstreamDefineNames(assembly.segments, 1), ['Greeting']);
});

test('empty segments produce an empty plan', () => {
  const plan = planIncrementalExecution({
    segments: [],
    primaryCellIndex: 0,
    requestedCellIndices: [],
  });

  assert.equal(plan.reset, false);
  assert.equal(plan.clearCache, false);
  assert.deepEqual(plan.evaluate, []);
  assert.deepEqual(plan.invalidate, []);
  assert.deepEqual(plan.targetCellIndices, []);
  assert.deepEqual(upstreamDefineNames([], 0), []);
});

test('expression cells contribute synthetic __cell_n names', () => {
  const withExpressions = assembleNotebook(
    [
      { index: 0, value: 'define "X": 1' },
      { index: 1, value: 'X + 1' },
      { index: 2, value: '"X"' },
    ],
    { libraryName: 'Expr' },
  );

  assert.deepEqual(
    withExpressions.segments.map(segment => segment.defineNames),
    [['X'], ['__cell_1'], ['__cell_2']],
  );

  const fromFirstExpr = planIncrementalExecution({
    segments: withExpressions.segments,
    primaryCellIndex: 1,
    requestedCellIndices: [1],
  });

  assert.deepEqual(fromFirstExpr.evaluate, ['__cell_1', '__cell_2']);
  assert.deepEqual(upstreamDefineNames(withExpressions.segments, 1), ['X']);

  const fromLastExpr = planIncrementalExecution({
    segments: withExpressions.segments,
    primaryCellIndex: 2,
    requestedCellIndices: [2],
  });

  assert.deepEqual(fromLastExpr.evaluate, ['__cell_2']);
  assert.deepEqual(upstreamDefineNames(withExpressions.segments, 2), ['X', '__cell_1']);
});
