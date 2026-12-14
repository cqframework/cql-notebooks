import assert from 'node:assert/strict';
import test from 'node:test';
import { CellRunStatus, DefineValue, DefineValueStatus } from '../notebook/cellStatusStore';
import { cellStatusText, STATUS_VALUE_MAX_LENGTH } from '../notebook/statusText';

function run(values: DefineValue[], success = true): CellRunStatus {
  return { values, success, runAt: 1 };
}

function value(name: string, text: string, status: DefineValueStatus = 'plain'): DefineValue {
  return { name, value: text, status };
}

test('empty values produce no status text', () => {
  assert.equal(cellStatusText(run([])), undefined);
});

test('a definition cell with one define shows Name = value', () => {
  const rendered = cellStatusText(run([value('Greeting', "'hello'")]));
  assert.deepEqual(rendered, {
    text: "Greeting = 'hello'",
    tooltip: "Greeting = 'hello'",
  });
});

test('an expression cell shows the bare value', () => {
  const rendered = cellStatusText(run([value('__cell_3', "'hello'")]));
  assert.deepEqual(rendered, {
    text: "'hello'",
    tooltip: "'hello'",
  });
});

test('multiple defines show the first value and list every Name = value in the tooltip', () => {
  const rendered = cellStatusText(
    run([value('Greeting', "'hello'"), value('Count', '2'), value('__cell_4', 'true')]),
  );
  assert.equal(rendered?.text, "'hello'");
  assert.equal(rendered?.tooltip, "Greeting = 'hello'\nCount = 2\n__cell_4 = true");
});

test('values longer than 40 characters are truncated in the text and kept full in the tooltip', () => {
  const exact = 'a'.repeat(STATUS_VALUE_MAX_LENGTH);
  const longer = `${exact}XYZ`;

  const untruncated = cellStatusText(run([value('Foo', exact)]));
  assert.equal(untruncated?.text, `Foo = ${exact}`);
  assert.equal(untruncated?.tooltip, `Foo = ${exact}`);

  const truncated = cellStatusText(run([value('Foo', longer)]));
  assert.equal(truncated?.text, `Foo = ${exact}…`);
  assert.equal(truncated?.tooltip, `Foo = ${longer}`);

  const expression = cellStatusText(run([value('__cell_0', longer)]));
  assert.equal(expression?.text, `${exact}…`);
  assert.equal(expression?.tooltip, longer);

  const multiple = cellStatusText(run([value('Foo', longer), value('Bar', '1')]));
  assert.equal(multiple?.text, `${exact}…`);
  assert.equal(multiple?.tooltip, `Foo = ${longer}\nBar = 1`);
});

test('a reused value appends a reused badge', () => {
  const single = cellStatusText(run([value('Foo', '1', 'reused')]));
  assert.equal(single?.text, 'Foo = 1 · reused');
  assert.equal(single?.tooltip, 'Foo = 1');

  const mixed = cellStatusText(run([value('Foo', '1', 'evaluated'), value('Bar', '2', 'reused')]));
  assert.equal(mixed?.text, '1 · reused');
});

test('when every value was evaluated, a refresh badge is appended', () => {
  const single = cellStatusText(run([value('Foo', '1', 'evaluated')]));
  assert.equal(single?.text, 'Foo = 1 · ↻');

  const expression = cellStatusText(run([value('__cell_1', 'true', 'evaluated')]));
  assert.equal(expression?.text, 'true · ↻');

  const multiple = cellStatusText(
    run([value('Foo', '1', 'evaluated'), value('Bar', '2', 'evaluated')]),
  );
  assert.equal(multiple?.text, '1 · ↻');
});

test('plain values have no badge', () => {
  const rendered = cellStatusText(run([value('Foo', '1', 'plain')]));
  assert.equal(rendered?.text, 'Foo = 1');
});

test('a mix of evaluated and plain values has no badge', () => {
  const rendered = cellStatusText(
    run([value('Foo', '1', 'evaluated'), value('Bar', '2', 'plain')]),
  );
  assert.equal(rendered?.text, '1');
});
