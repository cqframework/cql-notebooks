import assert from 'node:assert/strict';
import test from 'node:test';
import { CellRunStatus, createCellStatusStore } from '../notebook/cellStatusStore';

const uriA = 'file:///notebooks/a.cqlnb';
const uriB = 'file:///notebooks/b.cqlnb';

function status(name: string, value: string, runAt = 1): CellRunStatus {
  return {
    values: [{ name, value, status: 'evaluated' }],
    success: true,
    runAt,
  };
}

test('set and get round-trip a cell status', () => {
  const store = createCellStatusStore();
  const greeting = status('Greeting', "'hello'", 100);

  store.set(uriA, 0, greeting);

  assert.deepEqual(store.get(uriA, 0), greeting);
  assert.equal(store.get(uriA, 1), undefined);
  assert.equal(store.get(uriB, 0), undefined);
});

test('set replaces the previous status for a cell', () => {
  const store = createCellStatusStore();
  store.set(uriA, 0, status('Foo', '1', 1));
  store.set(uriA, 0, status('Foo', '2', 2));

  assert.equal(store.get(uriA, 0)?.values[0].value, '2');
  assert.equal(store.get(uriA, 0)?.runAt, 2);
});

test('notebooks and cells are isolated', () => {
  const store = createCellStatusStore();
  store.set(uriA, 0, status('A0', 'a'));
  store.set(uriA, 1, status('A1', 'b'));
  store.set(uriB, 0, status('B0', 'c'));

  assert.equal(store.get(uriA, 0)?.values[0].name, 'A0');
  assert.equal(store.get(uriA, 1)?.values[0].name, 'A1');
  assert.equal(store.get(uriB, 0)?.values[0].name, 'B0');
});

test('clear without a cell index removes the whole notebook', () => {
  const store = createCellStatusStore();
  store.set(uriA, 0, status('A0', 'a'));
  store.set(uriA, 1, status('A1', 'b'));
  store.set(uriB, 0, status('B0', 'c'));

  store.clear(uriA);

  assert.equal(store.get(uriA, 0), undefined);
  assert.equal(store.get(uriA, 1), undefined);
  assert.equal(store.get(uriB, 0)?.values[0].name, 'B0');
});

test('clear with a cell index removes only that cell', () => {
  const store = createCellStatusStore();
  store.set(uriA, 0, status('A0', 'a'));
  store.set(uriA, 1, status('A1', 'b'));

  store.clear(uriA, 0);

  assert.equal(store.get(uriA, 0), undefined);
  assert.equal(store.get(uriA, 1)?.values[0].name, 'A1');
});

test('onChange fires after set and clear', () => {
  const store = createCellStatusStore();
  const events: string[] = [];
  store.onChange(uri => events.push(uri));

  store.set(uriA, 0, status('Foo', '1'));
  store.set(uriB, 2, status('Bar', '2'));
  store.clear(uriA, 0);
  store.clear(uriB);

  assert.deepEqual(events, [uriA, uriB, uriA, uriB]);
});

test('onChange listeners can be disposed independently', () => {
  const store = createCellStatusStore();
  const first: string[] = [];
  const second: string[] = [];
  const sub = store.onChange(uri => first.push(uri));
  store.onChange(uri => second.push(uri));

  store.set(uriA, 0, status('Foo', '1'));
  sub.dispose();
  store.clear(uriA);

  assert.deepEqual(first, [uriA]);
  assert.deepEqual(second, [uriA, uriA]);
});
