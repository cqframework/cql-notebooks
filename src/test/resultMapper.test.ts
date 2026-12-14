import assert from 'node:assert/strict';
import test from 'node:test';
import { assembleNotebook } from '../notebook/notebookAssembler';
import { CQL_RESULT_MIME, mapExecutionResult } from '../notebook/resultMapper';
import { ExecuteCqlResponse } from '../languageServer/protocol';

const assembly = assembleNotebook(
  [
    { index: 0, value: 'define "Greeting": \'hello\'' },
    { index: 1, value: '"Greeting"' },
    { index: 2, value: 'define "Count": 2' },
  ],
  { libraryName: 'Test' },
);

function response(...results: ExecuteCqlResponse['results']): ExecuteCqlResponse {
  return { results, logs: [] };
}

test('defines are mapped back to the cell that declared them', () => {
  const mapping = mapExecutionResult({
    assembly,
    response: response({
      libraryName: 'Test',
      expressions: [
        { name: 'Greeting', value: "'hello'" },
        { name: '__cell_1', value: "'hello'" },
        { name: 'Count', value: '2' },
      ],
    }),
    targetCellIndices: [0, 1, 2],
    primaryCellIndex: 0,
  });

  assert.equal(mapping.success, true);
  assert.deepEqual(mapping.outputs.get(0), [
    { type: 'text', text: "Greeting = 'hello'" },
    {
      type: 'json',
      mime: CQL_RESULT_MIME,
      value: {
        libraryName: 'Test',
        cellIndex: 0,
        results: [{ name: 'Greeting', value: "'hello'", role: 'definition' }],
      },
    },
  ]);

  assert.deepEqual(mapping.outputs.get(1), [
    { type: 'text', text: "'hello'" },
    {
      type: 'json',
      mime: CQL_RESULT_MIME,
      value: {
        libraryName: 'Test',
        cellIndex: 1,
        results: [{ name: '__cell_1', value: "'hello'", role: 'expression' }],
      },
    },
  ]);

  assert.deepEqual(mapping.outputs.get(2), [
    { type: 'text', text: 'Count = 2' },
    {
      type: 'json',
      mime: CQL_RESULT_MIME,
      value: {
        libraryName: 'Test',
        cellIndex: 2,
        results: [{ name: 'Count', value: '2', role: 'definition' }],
      },
    },
  ]);
});

test('results for cells that were not run are ignored', () => {
  const mapping = mapExecutionResult({
    assembly,
    response: response({
      libraryName: 'Test',
      expressions: [
        { name: 'Greeting', value: "'hello'" },
        { name: '__cell_1', value: "'hello'" },
        { name: 'Count', value: '2' },
      ],
    }),
    targetCellIndices: [1],
    primaryCellIndex: 1,
  });

  assert.equal(mapping.success, true);
  assert.equal(mapping.outputs.get(0), undefined);
  assert.equal(mapping.outputs.get(2), undefined);
  assert.deepEqual(mapping.outputs.get(1), [
    { type: 'text', text: "'hello'" },
    {
      type: 'json',
      mime: CQL_RESULT_MIME,
      value: {
        libraryName: 'Test',
        cellIndex: 1,
        results: [{ name: '__cell_1', value: "'hello'", role: 'expression' }],
      },
    },
  ]);
});

test('server errors become an error output on the primary cell', () => {
  const mapping = mapExecutionResult({
    assembly,
    response: response({
      libraryName: 'Test',
      expressions: [{ name: 'Error', value: 'Could not resolve reference to Greeting.' }],
    }),
    targetCellIndices: [1],
    primaryCellIndex: 1,
  });

  assert.equal(mapping.success, false);
  assert.equal(mapping.error, 'Could not resolve reference to Greeting.');

  const outputs = mapping.outputs.get(1) ?? [];
  assert.equal(outputs.length, 2);
  assert.equal(outputs[0].type, 'error');
  assert.equal(
    outputs[0].type === 'error' ? outputs[0].error.message : undefined,
    'Could not resolve reference to Greeting.',
  );
  assert.deepEqual(outputs[1], {
    type: 'text',
    text: 'Could not resolve reference to Greeting.',
  });
});

test('logs and default parameter warnings are attached to the primary cell', () => {
  const mapping = mapExecutionResult({
    assembly,
    response: {
      results: [
        {
          libraryName: 'Test',
          expressions: [{ name: 'Greeting', value: "'hello'" }],
          usedDefaultParameters: [{ name: 'Measurement Period', value: 'Interval[...]' }],
        },
      ],
      logs: ['Server note'],
    },
    targetCellIndices: [0],
    primaryCellIndex: 0,
  });

  assert.equal(mapping.success, true);
  const outputs = mapping.outputs.get(0) ?? [];
  assert.equal(outputs[0].type, 'text');
  const text = outputs[0].type === 'text' ? outputs[0].text : '';
  assert.match(text, /Greeting = 'hello'/);
  assert.match(text, /Parameter "Measurement Period" used its default value/);
  assert.match(text, /Server note/);
});

test('a successful run with no values reports it on the primary cell', () => {
  const mapping = mapExecutionResult({
    assembly,
    response: response({ libraryName: 'Test', expressions: [] }),
    targetCellIndices: [0],
    primaryCellIndex: 0,
  });

  assert.equal(mapping.success, true);
  assert.deepEqual(mapping.outputs.get(0), [
    {
      type: 'text',
      text: 'The notebook evaluated successfully but produced no values.',
    },
  ]);
});

test('an empty execution has no outputs', () => {
  const mapping = mapExecutionResult({
    assembly,
    response: response({ libraryName: 'Test', expressions: [] }),
    targetCellIndices: [],
    primaryCellIndex: 0,
  });

  assert.equal(mapping.success, true);
  assert.equal(mapping.outputs.size, 0);
});
