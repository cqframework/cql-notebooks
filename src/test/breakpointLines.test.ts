import assert from 'node:assert/strict';
import test from 'node:test';
import { defineBreakpointLines } from '../debug/breakpointLines';

test('a single define at the start of the cell maps to cellStartLine', () => {
  assert.deepEqual(
    defineBreakpointLines({
      cellSource: 'define Foo: 1 + 1',
      cellStartLine: 4,
    }),
    [{ name: 'Foo', line: 4 }],
  );
});

test('defines after comment and blank lines use the local line offset', () => {
  const cellSource = ['// setup', '', 'define Bar: 2'].join('\n');

  assert.deepEqual(defineBreakpointLines({ cellSource, cellStartLine: 10 }), [
    { name: 'Bar', line: 12 },
  ]);
});

test('quoted and unquoted define names are both returned', () => {
  const cellSource = ['define "My Result": 1', 'define Unquoted: 2'].join('\n');

  assert.deepEqual(defineBreakpointLines({ cellSource, cellStartLine: 7 }), [
    { name: 'My Result', line: 7 },
    { name: 'Unquoted', line: 8 },
  ]);
});

test('expression cells with no define declarations yield no breakpoint lines', () => {
  assert.deepEqual(
    defineBreakpointLines({
      cellSource: '1 + 1',
      cellStartLine: 5,
    }),
    [],
  );
});

test('multi-define cells include function defines and access modifiers', () => {
  const cellSource = [
    'define private "A": 1',
    'define public fluent function B(x Integer): x',
    'define function "C"(y Integer): y',
    'define D: 4',
  ].join('\n');

  assert.deepEqual(defineBreakpointLines({ cellSource, cellStartLine: 20 }), [
    { name: 'A', line: 20 },
    { name: 'B', line: 21 },
    { name: 'C', line: 22 },
    { name: 'D', line: 23 },
  ]);
});
