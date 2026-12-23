import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assembleNotebook,
  expressionDefineName,
  extractDefineNames,
  findCellOrderViolations,
  firstMeaningfulToken,
  inferCellRole,
  isExpressionDefineName,
  readCellRole,
  readCqlMetadata,
  sanitizeLibraryName,
} from '../notebook/notebookAssembler';

test('sanitizeLibraryName produces CQL identifiers', () => {
  assert.equal(sanitizeLibraryName('My Notebook'), 'My_Notebook');
  assert.equal(sanitizeLibraryName('  hello--world  '), 'hello_world');
  assert.equal(sanitizeLibraryName('123 measure'), 'N_123_measure');
  assert.equal(sanitizeLibraryName(''), 'CqlNotebook');
  assert.equal(sanitizeLibraryName(undefined), 'CqlNotebook');
  assert.ok(sanitizeLibraryName('a'.repeat(100)).length <= 64);
});

test('expression define names are recognizable', () => {
  assert.equal(expressionDefineName(12), '__cell_12');
  assert.equal(isExpressionDefineName('__cell_0'), true);
  assert.equal(isExpressionDefineName('Foo'), false);
  assert.equal(isExpressionDefineName('__cell_x'), false);
});

test('the header is generated with a sanitized name and version', () => {
  const assembly = assembleNotebook([], { libraryName: 'My Notebook', libraryVersion: '2.0.0' });

  assert.equal(assembly.libraryName, 'My_Notebook');
  assert.equal(assembly.libraryVersion, '2.0.0');
  assert.match(assembly.librarySource, /^library My_Notebook version '2\.0\.0'\n/);
  assert.deepEqual(assembly.segments, []);
});

test('the default version is used when none is given', () => {
  const assembly = assembleNotebook([], { libraryName: 'Test' });
  assert.equal(assembly.libraryVersion, '1.0.0');
});

test('declaration cells are inserted verbatim and expression cells are wrapped', () => {
  const assembly = assembleNotebook(
    [
      { index: 0, value: "using FHIR version '4.0.1'" },
      { index: 1, value: '1 + 1' },
      { index: 2, value: 'define "Foo": 2 + 2' },
    ],
    { libraryName: 'Test', libraryVersion: '1.2.3' },
  );

  assert.equal(
    assembly.librarySource,
    [
      "library Test version '1.2.3'",
      '',
      "using FHIR version '4.0.1'",
      '',
      'define "__cell_1":',
      '1 + 1',
      '',
      'define "Foo": 2 + 2',
      '',
      '',
    ].join('\n'),
  );

  assert.deepEqual(assembly.segments, [
    { cellIndex: 0, role: 'definition', startLine: 2, endLine: 3, defineNames: [] },
    { cellIndex: 1, role: 'expression', startLine: 4, endLine: 6, defineNames: ['__cell_1'] },
    { cellIndex: 2, role: 'definition', startLine: 7, endLine: 8, defineNames: ['Foo'] },
  ]);
});

test('empty cells are skipped', () => {
  const assembly = assembleNotebook(
    [
      { index: 0, value: '   \n' },
      { index: 1, value: 'define "Foo": 1' },
    ],
    { libraryName: 'Test' },
  );

  assert.equal(assembly.segments.length, 1);
  assert.equal(assembly.segments[0].cellIndex, 1);
  assert.equal(assembly.segments[0].startLine, 2);
});

test('an explicit role overrides the declaration heuristic', () => {
  const assembly = assembleNotebook(
    [
      { index: 0, value: 'define "Foo": 1', role: 'expression' },
      { index: 1, value: '1 + 1', role: 'definition' },
    ],
    { libraryName: 'Test' },
  );

  assert.equal(assembly.segments[0].role, 'expression');
  assert.deepEqual(assembly.segments[0].defineNames, ['__cell_0']);
  assert.equal(assembly.segments[1].role, 'definition');
  assert.deepEqual(assembly.segments[1].defineNames, []);
});

test('comments before a declaration do not change its role', () => {
  assert.equal(inferCellRole("// a note\nusing FHIR version '4.0.1'"), 'definition');
  assert.equal(inferCellRole('/* a note */\ndefine "Foo": 1'), 'definition');
  assert.equal(inferCellRole('// a note\n1 + 1'), 'expression');
  assert.equal(inferCellRole('/* a note */ 1 + 1'), 'expression');
  assert.equal(inferCellRole('  '), 'definition');
});

test('bare expressions starting with a literal are expressions', () => {
  assert.equal(inferCellRole('1 + 1'), 'expression');
  assert.equal(inferCellRole("'hello'"), 'expression');
  assert.equal(inferCellRole('(1 + 2) * 3'), 'expression');
  assert.equal(inferCellRole('"Foo"'), 'expression');
});

test('firstMeaningfulToken skips comments and whitespace', () => {
  assert.equal(firstMeaningfulToken("// note\n\n  using FHIR version '4.0.1'"), 'using');
  assert.equal(firstMeaningfulToken('/* note */ define "Foo": 1'), 'define');
  assert.equal(firstMeaningfulToken('1 + 1'), undefined);
});

test('extractDefineNames finds quoted, unquoted, and function defines', () => {
  const source = [
    'define "Simple": 1',
    'define private "Private One": 2',
    'define fluent function "F": 3',
    "define Unquoted: 'x'",
    'define "NotARealOne"',
  ].join('\n');

  assert.deepEqual(extractDefineNames(source), ['Simple', 'Private One', 'F', 'Unquoted']);
});

test('readCqlMetadata validates known fields', () => {
  assert.deepEqual(readCqlMetadata(undefined), {});
  assert.deepEqual(readCqlMetadata({ cql: 'nope' }), {});
  assert.deepEqual(
    readCqlMetadata({
      cql: {
        fhirVersion: 'R5',
        libraryName: 'Notebook',
        libraryVersion: '3.0.0',
        contextName: 'Patient',
        contextValue: '123',
        unknown: true,
      },
    }),
    {
      fhirVersion: 'R5',
      libraryName: 'Notebook',
      libraryVersion: '3.0.0',
      contextName: 'Patient',
      contextValue: '123',
    },
  );
  assert.deepEqual(readCqlMetadata({ cql: { fhirVersion: 'STU3' } }), {});
});

test('readCellRole accepts only known roles', () => {
  assert.equal(readCellRole({ cql: { role: 'definition' } }), 'definition');
  assert.equal(readCellRole({ cql: { role: 'expression' } }), 'expression');
  assert.equal(readCellRole({ cql: { role: 'auto' } }), 'auto');
  assert.equal(readCellRole({ cql: { role: 'other' } }), undefined);
  assert.equal(readCellRole(undefined), undefined);
});

test('findCellOrderViolations allows declarations before statements', () => {
  assert.deepEqual(
    findCellOrderViolations([
      { index: 0, value: "using FHIR version '4.0.1'" },
      { index: 1, value: "include FHIRHelpers version '4.0.1' called FHIRHelpers" },
      { index: 2, value: 'parameter "Measurement Period" Interval<DateTime>' },
      { index: 3, value: 'context Patient' },
      { index: 4, value: 'define "X": 1' },
      { index: 5, value: '2 + 2' },
    ]),
    [],
  );
});

test('findCellOrderViolations flags a declaration after a define', () => {
  const violations = findCellOrderViolations([
    { index: 0, value: 'define "X": 1' },
    { index: 1, value: "using FHIR version '4.0.1'" },
  ]);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].cellIndex, 1);
  assert.match(violations[0].message, /using/);
  assert.match(violations[0].message, /before/);
});

test('findCellOrderViolations flags a declaration after an expression cell', () => {
  const violations = findCellOrderViolations([
    { index: 0, value: '1 + 1' },
    { index: 1, value: "include FHIRHelpers version '4.0.1'" },
  ]);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].cellIndex, 1);
});

test('findCellOrderViolations flags a library declaration in a cell', () => {
  const violations = findCellOrderViolations([{ index: 0, value: "library Foo version '1.0.0'" }]);
  assert.equal(violations.length, 1);
  assert.match(violations[0].message, /library/);
});

test('findCellOrderViolations ignores empty cells and unknown fragments', () => {
  assert.deepEqual(
    findCellOrderViolations([
      { index: 0, value: '   ' },
      { index: 1, value: '// just a comment' },
      { index: 2, value: "using FHIR version '4.0.1'" },
      { index: 3, value: 'define "X": 1' },
    ]),
    [],
  );
});
