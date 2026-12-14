import assert from 'node:assert/strict';
import * as path from 'node:path';
import test from 'node:test';
import {
  findIgRoot,
  FsProbe,
  listTestCases,
  mergeParameters,
  parseTestConfig,
} from '../ig/igProject';

type Kind = 'file' | 'dir';

function createFakeFs(paths: Record<string, Kind>): FsProbe {
  const entries = new Map<string, Kind>();
  for (const [raw, kind] of Object.entries(paths)) {
    const normalized = path.normalize(raw);
    entries.set(normalized, kind);
    let current = normalized;
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      if (!entries.has(parent)) {
        entries.set(parent, 'dir');
      }
      current = parent;
    }
  }

  return {
    exists: target => entries.has(path.normalize(target)),
    isDirectory: target => entries.get(path.normalize(target)) === 'dir',
    readDir: dir => {
      const prefix = `${path.normalize(dir)}${path.sep}`;
      const names = new Set<string>();
      for (const key of entries.keys()) {
        if (!key.startsWith(prefix)) {
          continue;
        }
        const rest = key.slice(prefix.length);
        const name = rest.split(path.sep)[0];
        if (name) {
          names.add(name);
        }
      }
      return [...names];
    },
  };
}

const WS = path.join(path.sep, 'workspace');

test('findIgRoot returns the workspace folder when it is an IG root', () => {
  const withIni = createFakeFs({ [path.join(WS, 'ig.ini')]: 'file' });
  assert.equal(findIgRoot(WS, withIni), WS);

  const withCql = createFakeFs({ [path.join(WS, 'input', 'cql')]: 'dir' });
  assert.equal(findIgRoot(WS, withCql), WS);
});

test('findIgRoot prefers the workspace folder over an IG subdirectory', () => {
  const fs = createFakeFs({
    [path.join(WS, 'ig.ini')]: 'file',
    [path.join(WS, 'nested', 'ig.ini')]: 'file',
  });
  assert.equal(findIgRoot(WS, fs), WS);
});

test('findIgRoot returns an immediate IG subdirectory', () => {
  const nested = path.join(WS, 'content-ig');
  const fs = createFakeFs({
    [path.join(nested, 'input', 'cql')]: 'dir',
    [path.join(WS, 'readme.md')]: 'file',
  });
  assert.equal(findIgRoot(WS, fs), nested);
});

test('findIgRoot falls back to the workspace folder when nothing matches', () => {
  const fs = createFakeFs({ [path.join(WS, 'src', 'index.ts')]: 'file' });
  assert.equal(findIgRoot(WS, fs), WS);
});

test('listTestCases finds nested library dirs and excludes shared', () => {
  const igRoot = path.join(WS, 'ig');
  const libraryDir = path.join(igRoot, 'input', 'tests', 'library', 'MyLib');
  const fs = createFakeFs({
    [path.join(libraryDir, 'patient-1')]: 'dir',
    [path.join(libraryDir, 'shared')]: 'dir',
    [path.join(libraryDir, 'patient-2')]: 'dir',
    [path.join(libraryDir, 'notes.txt')]: 'file',
    [path.join(igRoot, 'input', 'tests', 'library', 'mylib', 'other-case')]: 'dir',
  });

  const cases = listTestCases(igRoot, 'MyLib', fs);
  const byValue = new Map(cases.map(entry => [entry.contextValue, entry]));

  assert.equal(byValue.has('shared'), false);
  assert.equal(byValue.size, 3);
  assert.equal(byValue.get('patient-1')?.directory, path.join(libraryDir, 'patient-1'));
  assert.equal(
    byValue.get('patient-1')?.label,
    path.relative(path.join(igRoot, 'input', 'tests'), path.join(libraryDir, 'patient-1')),
  );
  assert.equal(byValue.get('patient-2')?.contextValue, 'patient-2');
  assert.ok(byValue.has('other-case'));
});

test('listTestCases returns an empty list when the tests directory is missing', () => {
  const igRoot = path.join(WS, 'ig');
  const fs = createFakeFs({ [path.join(igRoot, 'input', 'cql')]: 'dir' });
  assert.deepEqual(listTestCases(igRoot, 'MyLib', fs), []);
});

test('parseTestConfig handles empty, garbage, and valid input', () => {
  assert.deepEqual(parseTestConfig(''), {});
  assert.deepEqual(parseTestConfig('not json'), {});
  assert.deepEqual(parseTestConfig('[]'), {});
  assert.deepEqual(
    parseTestConfig(
      JSON.stringify({
        parameters: { Period: 'Interval[@2020-01-01, @2021-01-01]', nested: { skip: true } },
        testCasesToExclude: ['skip-me', 1],
        extra: true,
      }),
    ),
    {
      parameters: { Period: 'Interval[@2020-01-01, @2021-01-01]' },
      testCasesToExclude: ['skip-me'],
    },
  );
});

test('mergeParameters applies override order and exclusions', () => {
  const merged = mergeParameters(
    {
      parameters: { a: 'global', b: 'global', skip: 'global' },
      testCasesToExclude: ['skip'],
    },
    { parameters: { b: 'library', c: 'library' } },
    { parameters: { c: 'case', d: 'case' }, testCasesToExclude: ['d'] },
    ['c'],
  );

  assert.deepEqual(merged, [
    { name: 'a', value: 'global' },
    { name: 'b', value: 'library' },
  ]);
});

test('mergeParameters treats missing configs as empty', () => {
  assert.deepEqual(mergeParameters(undefined, undefined, undefined, undefined), []);
  assert.deepEqual(
    mergeParameters({ parameters: { only: '1' } }, undefined, undefined, undefined),
    [{ name: 'only', value: '1' }],
  );
});
