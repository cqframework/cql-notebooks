'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const classesDir = path.join(root, 'evaluator', 'classes');
const MAIN_CLASS = 'org.cqlnotebook.evaluator.CompanionEvaluator';
const REQUEST_TIMEOUT_MS = 360_000;
const BENCH_CELL_NAME = '__bench_cell';

function printUsage() {
  console.log(`Usage: node scripts/bench-evaluator.js [options]

Options:
  --iterations <n>       Measured iterations per mode (default: 20)
  --warmup <n>           Warmup iterations per mode (default: 3)
  --tiers <list>         Comma-separated subset of 1,2,3 (or 4 with --ig)
  --jar <path>           Override path to cql-ls-server jar
  --ig <root>            IG root directory for Tier 4 (real measure)
  --cql <path>           Target .cql file for Tier 4 (absolute or relative to --ig)
  --test-case <dir>      Patient test-case folder for Tier 4 (absolute or relative to --ig)
  --target-define <name> Anchor define for Tier 4 synthetic "__bench_cell" (optional)
  --json <path>          Write structured JSON benchmark results to <path>
  -h, --help             Show this help message`);
}

function parseArgs(argv) {
  const opts = {
    iterations: 20,
    warmup: 3,
    tiers: null,
    jar: null,
    ig: null,
    cql: null,
    testCase: null,
    targetDefine: null,
    json: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      printUsage();
      process.exit(0);
    }
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      return argv[++i];
    };
    switch (arg) {
      case '--iterations': {
        const val = Number.parseInt(next(), 10);
        if (!Number.isFinite(val) || val < 1) {
          throw new Error('--iterations must be a positive integer');
        }
        opts.iterations = val;
        break;
      }
      case '--warmup': {
        const val = Number.parseInt(next(), 10);
        if (!Number.isFinite(val) || val < 0) {
          throw new Error('--warmup must be a non-negative integer');
        }
        opts.warmup = val;
        break;
      }
      case '--tiers':
        opts.tiers = next();
        break;
      case '--jar':
        opts.jar = next();
        break;
      case '--ig':
        opts.ig = next();
        break;
      case '--cql':
        opts.cql = next();
        break;
      case '--test-case':
        opts.testCase = next();
        break;
      case '--target-define':
        opts.targetDefine = next();
        break;
      case '--json':
        opts.json = next();
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  let selectedTiers;
  if (opts.tiers !== null) {
    selectedTiers = opts.tiers
      .split(',')
      .map(s => Number.parseInt(s.trim(), 10))
      .filter(n => !Number.isNaN(n));
    if (selectedTiers.length === 0 || selectedTiers.some(t => ![1, 2, 3, 4].includes(t))) {
      throw new Error(`Invalid --tiers value: ${opts.tiers}. Expected subset of 1,2,3 (or 4 with --ig).`);
    }
    if (opts.ig && !selectedTiers.includes(4)) {
      selectedTiers.push(4);
    }
  } else if (opts.ig) {
    selectedTiers = [4];
  } else {
    selectedTiers = [1, 2, 3];
  }

  if (selectedTiers.includes(4)) {
    if (!opts.ig || !opts.cql || !opts.testCase) {
      throw new Error('Tier 4 requires --ig <root>, --cql <path>, and --test-case <dir>.');
    }
  }

  opts.selectedTiers = [...new Set(selectedTiers)];
  return opts;
}

function readJarCoordinates() {
  try {
    const dep = require(path.join(root, 'package.json')).javaDependencies?.['cql-language-server'];
    if (dep && dep.groupId && dep.artifactId && dep.version) {
      return dep;
    }
  } catch {
    // fallback below
  }
  return {
    groupId: 'org.opencds.cqf.cql.ls',
    artifactId: 'cql-ls-server',
    version: '5.1.0',
  };
}

function vsCodeGlobalStorageJar(fileName) {
  let base;
  if (process.platform === 'win32') {
    base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  } else if (process.platform === 'darwin') {
    base = path.join(os.homedir(), 'Library', 'Application Support');
  } else {
    base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  }
  return path.join(base, 'Code', 'User', 'globalStorage', 'cql-notebook.cql-notebook', 'jars', fileName);
}

function findJar(explicitJar) {
  if (explicitJar) {
    const resolved = path.resolve(explicitJar);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Specified --jar not found: ${resolved}`);
    }
    return resolved;
  }

  const dep = readJarCoordinates();
  const fileName = `${dep.artifactId}-${dep.version}.jar`;
  const candidates = [];
  const envJar = process.env.CQL_NOTEBOOK_TEST_JAR?.trim();
  if (envJar) {
    candidates.push(envJar);
  }
  candidates.push(vsCodeGlobalStorageJar(fileName));
  candidates.push(
    path.join(
      os.homedir(),
      '.m2',
      'repository',
      ...dep.groupId.split('.'),
      dep.artifactId,
      dep.version,
      fileName,
    ),
  );

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate ${fileName}. Checked:\n  - ${candidates.join('\n  - ')}\nPass --jar <path> or set CQL_NOTEBOOK_TEST_JAR.`,
  );
}

function findJava() {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  const javaHome = process.env.JAVA_HOME?.trim();
  if (javaHome) {
    const candidate = path.join(javaHome, 'bin', exe);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'java';
}

function readJavaVersion(javaExe) {
  const res = spawnSync(javaExe, ['-version'], { encoding: 'utf8', windowsHide: true });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  return out.split(/\r?\n/).find(Boolean) || 'unknown';
}

class BenchCompanionProcess {
  constructor(javaExe, jarPath) {
    this.javaExe = javaExe;
    this.jarPath = jarPath;
    this.child = null;
    this.stdoutRl = null;
    this.stderrRl = null;
    this.stderrLines = [];
    this.pending = new Map();
    this.nextId = 1;
  }

  start() {
    const sep = process.platform === 'win32' ? ';' : ':';
    const classpath = `${classesDir}${sep}${this.jarPath}`;
    const child = spawn(this.javaExe, ['-cp', classpath, MAIN_CLASS], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env },
    });

    this.child = child;
    this.stdoutRl = readline.createInterface({ input: child.stdout });
    this.stdoutRl.on('line', line => this.onStdoutLine(line));

    this.stderrRl = readline.createInterface({ input: child.stderr });
    this.stderrRl.on('line', line => {
      this.stderrLines.push(line);
      if (this.stderrLines.length > 100) {
        this.stderrLines.shift();
      }
    });

    child.on('error', err => {
      this.failAll(new Error(`Companion JVM error: ${err.message}\n${this.formatStderr()}`));
    });
    child.on('exit', (code, signal) => {
      if (this.pending.size > 0) {
        this.failAll(
          new Error(
            `Companion JVM exited unexpectedly (code=${code ?? 'none'}, signal=${signal ?? 'none'}).\n${this.formatStderr()}`,
          ),
        );
      }
    });
  }

  formatStderr() {
    if (this.stderrLines.length === 0) {
      return 'Stderr: (empty)';
    }
    return `Recent stderr:\n${this.stderrLines.slice(-25).map(l => `  ${l}`).join('\n')}`;
  }

  onStdoutLine(line) {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const id = parsed && typeof parsed.id === 'string' ? parsed.id : null;
    if (!id || !this.pending.has(id)) {
      return;
    }
    const entry = this.pending.get(id);
    this.pending.delete(id);
    clearTimeout(entry.timer);
    const elapsedNs = process.hrtime.bigint() - entry.startNs;
    entry.resolve({
      response: parsed,
      wallMs: Number(elapsedNs) / 1e6,
    });
  }

  failAll(err) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  send(body, startNsOverride) {
    if (!this.child || !this.child.stdin || this.child.exitCode !== null) {
      return Promise.reject(new Error(`Companion JVM is not running.\n${this.formatStderr()}`));
    }
    const id = String(this.nextId++);
    const payload = { ...body, id };
    const line = `${JSON.stringify(payload)}\n`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request ${id} (${body.op}) timed out after ${REQUEST_TIMEOUT_MS}ms.\n${this.formatStderr()}`));
      }, REQUEST_TIMEOUT_MS);

      const startNs = startNsOverride ?? process.hrtime.bigint();
      this.pending.set(id, { resolve, reject, timer, startNs });
      this.child.stdin.write(line, 'utf8');
    });
  }

  async closeSession(sessionId) {
    if (!this.child || this.child.exitCode !== null) {
      return;
    }
    try {
      await this.send({ op: 'close', sessionId });
    } catch {
      // ignore close errors on shutdown
    }
  }

  dispose() {
    this.failAll(new Error('Companion process disposed'));
    try {
      this.stdoutRl?.close();
    } catch {
      // ignore
    }
    try {
      this.stderrRl?.close();
    } catch {
      // ignore
    }
    if (this.child && this.child.exitCode === null) {
      try {
        this.child.kill();
      } catch {
        // ignore
      }
    }
    this.child = null;
  }
}

// ---------- Synthetic FHIR & CQL Generators ----------

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
}

function makeValueSet({ id, name, system, codePrefix, codeCount }) {
  const concepts = [];
  const contains = [];
  for (let i = 1; i <= codeCount; i++) {
    const code = `${codePrefix}-${String(i).padStart(4, '0')}`;
    const display = `${name} Concept ${i}`;
    concepts.push({ code, display });
    contains.push({ system, code, display });
  }
  return {
    resourceType: 'ValueSet',
    id,
    url: `http://example.org/fhir/ValueSet/${id}`,
    version: '1.0.0',
    name,
    title: name,
    status: 'active',
    compose: {
      include: [{ system, concept: concepts }],
    },
    expansion: {
      identifier: `urn:uuid:bench-${id}`,
      timestamp: '2025-01-01T00:00:00Z',
      total: contains.length,
      contains,
    },
  };
}

function writeSharedHelpers(cqlDir) {
  fs.mkdirSync(cqlDir, { recursive: true });
  const cql = `library SharedHelpers version '1.0.0'

using FHIR version '4.0.1'

define function "NormalizeInterval"(period FHIR.Period):
  if period is null then null
  else Interval[period.start.value, Coalesce(period.end.value, period.start.value)]

define function "IsActiveCondition"(cond FHIR.Condition):
  exists (cond.clinicalStatus.coding c where c.code.value = 'active')

define function "InPeriod"(dt FHIR.dateTime, period Interval<DateTime>):
  dt.value in period
`;
  fs.writeFileSync(path.join(cqlDir, 'SharedHelpers-1.0.0.cql'), cql, 'utf8');
}

function isoDateOffset(startYear, index, totalCount) {
  const spanDays = Math.max(1, (2026 - startYear) * 365 - 10);
  const dayOffset = Math.floor((index * spanDays) / Math.max(1, totalCount));
  const dt = new Date(Date.UTC(startYear, 0, 2 + dayOffset, 9, index % 60, 0));
  return dt.toISOString();
}

function generateFhirPatientData({
  testCaseDir,
  patientId,
  startYear,
  counts,
  vsSpecs,
}) {
  fs.mkdirSync(testCaseDir, { recursive: true });

  writeJson(path.join(testCaseDir, `Patient-${patientId}.json`), {
    resourceType: 'Patient',
    id: patientId,
    gender: 'female',
    birthDate: '1970-04-12',
  });

  const encSpec = vsSpecs[0];
  const condSpec = vsSpecs[1];
  const exclSpec = vsSpecs[2];
  const obsSpec = vsSpecs[3];
  const medSpec = vsSpecs[4];
  const procSpec = vsSpecs[5 % vsSpecs.length];

  for (let i = 1; i <= counts.Encounter; i++) {
    const start = isoDateOffset(startYear, i, counts.Encounter);
    const endDt = new Date(Date.parse(start) + 45 * 60 * 1000).toISOString();
    const code = `${encSpec.codePrefix}-${String(((i - 1) % encSpec.codeCount) + 1).padStart(4, '0')}`;
    writeJson(path.join(testCaseDir, `Encounter-enc-${i}.json`), {
      resourceType: 'Encounter',
      id: `enc-${i}`,
      status: i % 10 === 0 ? 'cancelled' : 'finished',
      class: {
        system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
        code: 'AMB',
      },
      type: [{ coding: [{ system: encSpec.system, code }] }],
      subject: { reference: `Patient/${patientId}` },
      period: { start, end: endDt },
    });
  }

  for (let i = 1; i <= counts.Condition; i++) {
    const useExcl = i === counts.Condition && counts.Condition > 1 && vsSpecs.length <= 5 ? false : i % 12 === 0;
    const spec = useExcl ? exclSpec : condSpec;
    const code = `${spec.codePrefix}-${String(((i - 1) % spec.codeCount) + 1).padStart(4, '0')}`;
    const clinicalCode = useExcl ? 'resolved' : i % 7 === 0 ? 'inactive' : 'active';
    writeJson(path.join(testCaseDir, `Condition-cond-${i}.json`), {
      resourceType: 'Condition',
      id: `cond-${i}`,
      clinicalStatus: {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
            code: clinicalCode,
          },
        ],
      },
      code: { coding: [{ system: spec.system, code }] },
      subject: { reference: `Patient/${patientId}` },
      onsetDateTime: isoDateOffset(startYear, i, counts.Condition),
    });
  }

  for (let i = 1; i <= counts.Observation; i++) {
    const spec = vsSpecs.length > 6 && i % 3 === 0 ? vsSpecs[6 + (i % 4)] : obsSpec;
    const code = `${spec.codePrefix}-${String(((i - 1) % spec.codeCount) + 1).padStart(4, '0')}`;
    const eff = isoDateOffset(startYear, i, counts.Observation);
    writeJson(path.join(testCaseDir, `Observation-obs-${i}.json`), {
      resourceType: 'Observation',
      id: `obs-${i}`,
      status: i % 15 === 0 ? 'preliminary' : 'final',
      code: { coding: [{ system: spec.system, code }] },
      subject: { reference: `Patient/${patientId}` },
      encounter: { reference: `Encounter/enc-${((i - 1) % counts.Encounter) + 1}` },
      effectiveDateTime: eff,
      valueQuantity: {
        value: 80 + (i % 60),
        unit: 'mg/dL',
        system: 'http://unitsofmeasure.org',
        code: 'mg/dL',
      },
    });
  }

  for (let i = 1; i <= counts.MedicationRequest; i++) {
    const spec = vsSpecs.length > 10 && i % 3 === 0 ? vsSpecs[10 + (i % 2)] : medSpec;
    const code = `${spec.codePrefix}-${String(((i - 1) % spec.codeCount) + 1).padStart(4, '0')}`;
    writeJson(path.join(testCaseDir, `MedicationRequest-med-${i}.json`), {
      resourceType: 'MedicationRequest',
      id: `med-${i}`,
      status: i % 6 === 0 ? 'stopped' : 'active',
      intent: 'order',
      medicationCodeableConcept: { coding: [{ system: spec.system, code }] },
      subject: { reference: `Patient/${patientId}` },
      authoredOn: isoDateOffset(startYear, i, counts.MedicationRequest),
    });
  }

  for (let i = 1; i <= counts.Procedure; i++) {
    const spec = vsSpecs.length > 12 && i % 2 === 0 ? vsSpecs[12 + (i % 3)] : procSpec;
    const code = `${spec.codePrefix}-${String(((i - 1) % spec.codeCount) + 1).padStart(4, '0')}`;
    const start = isoDateOffset(startYear, i, counts.Procedure);
    const endDt = new Date(Date.parse(start) + 30 * 60 * 1000).toISOString();
    writeJson(path.join(testCaseDir, `Procedure-proc-${i}.json`), {
      resourceType: 'Procedure',
      id: `proc-${i}`,
      status: i % 8 === 0 ? 'not-done' : 'completed',
      code: { coding: [{ system: spec.system, code }] },
      subject: { reference: `Patient/${patientId}` },
      performedPeriod: { start, end: endDt },
    });
  }
}

function buildTier1Workload(baseDir) {
  const libDir = path.join(baseDir, 'tier1-lib');
  fs.mkdirSync(libDir, { recursive: true });
  const cqlPath = path.join(libDir, 'MinimalBench.cql');

  const renderCql = iter => `library MinimalBench version '1.0.0'

using FHIR version '4.0.1'

define "Base": 10
define "Double": "Base" * 2
define "Triple": "Base" * 3
define "Greeting": 'Hello CQL ' + ToString("Triple")
define "BenchTail": "Double" + "Triple" + ${iter}
`;

  fs.writeFileSync(cqlPath, renderCql(0), 'utf8');
  return {
    tier: 1,
    name: 'Tier 1: minimal',
    libraryDir: libDir,
    libraryName: 'MinimalBench',
    libraryVersion: '1.0.0',
    fhirVersion: 'R4',
    cqlPath,
    tailDefine: 'BenchTail',
    defineCount: 5,
    renderCql,
    requestBase: {
      libraryDir: libDir,
      libraryName: 'MinimalBench',
      libraryVersion: '1.0.0',
      fhirVersion: 'R4',
    },
  };
}

function buildTier2Workload(baseDir) {
  const igRoot = path.join(baseDir, 'tier2-ig');
  const libDir = path.join(baseDir, 'tier2-lib');
  const cqlDir = path.join(igRoot, 'input', 'cql');
  const vsDir = path.join(igRoot, 'input', 'vocabulary', 'valueset');
  const testCaseDir = path.join(igRoot, 'input', 'tests', 'TypicalMeasure', 'pat-1');

  fs.mkdirSync(libDir, { recursive: true });
  writeSharedHelpers(cqlDir);

  const vsSpecs = [
    { id: 'office-visit', name: 'Office Visit', system: 'http://snomed.info/sct', codePrefix: 'ENC', codeCount: 50 },
    { id: 'chronic-conditions', name: 'Chronic Conditions', system: 'http://snomed.info/sct', codePrefix: 'COND', codeCount: 50 },
    { id: 'exclusion-conditions', name: 'Exclusion Conditions', system: 'http://snomed.info/sct', codePrefix: 'EXCL', codeCount: 50 },
    { id: 'lab-observations', name: 'Lab Observations', system: 'http://loinc.org', codePrefix: 'LAB', codeCount: 50 },
    { id: 'active-medications', name: 'Active Medications', system: 'http://www.nlm.nih.gov/research/umls/rxnorm', codePrefix: 'MED', codeCount: 50 },
  ];

  for (const spec of vsSpecs) {
    writeJson(path.join(vsDir, `ValueSet-${spec.id}.json`), makeValueSet(spec));
  }

  generateFhirPatientData({
    testCaseDir,
    patientId: 'pat-1',
    startYear: 2025,
    counts: { Encounter: 8, Condition: 6, Observation: 12, MedicationRequest: 8, Procedure: 5 },
    vsSpecs,
  });

  const cqlPath = path.join(libDir, 'TypicalMeasure.cql');
  const renderCql = iter => `library TypicalMeasure version '1.0.0'

using FHIR version '4.0.1'

include SharedHelpers version '1.0.0' called Helpers

valueset "Office Visit": 'http://example.org/fhir/ValueSet/office-visit'
valueset "Chronic Conditions": 'http://example.org/fhir/ValueSet/chronic-conditions'
valueset "Exclusion Conditions": 'http://example.org/fhir/ValueSet/exclusion-conditions'
valueset "Lab Observations": 'http://example.org/fhir/ValueSet/lab-observations'
valueset "Active Medications": 'http://example.org/fhir/ValueSet/active-medications'

parameter "Measurement Period" Interval<DateTime>
  default Interval[@2025-01-01T00:00:00.0, @2026-01-01T00:00:00.0)

context Patient

define "PatientAge":
  years between Patient.birthDate.value and date from start of "Measurement Period"

define "QualifyingEncounters":
  [Encounter: "Office Visit"] E
    where E.status.value = 'finished'
      and Helpers."NormalizeInterval"(E.period) overlaps "Measurement Period"

define "ActiveConditions":
  [Condition: "Chronic Conditions"] C
    where Helpers."IsActiveCondition"(C)

define "ValidObservations":
  [Observation: "Lab Observations"] O
    where O.status.value in { 'final', 'amended' }
      and Helpers."InPeriod"(O.effective as FHIR.dateTime, "Measurement Period")

define "ActiveMeds":
  [MedicationRequest: "Active Medications"] M
    where M.status.value = 'active'

define "RecentProcedures":
  [Procedure] P
    where P.status.value = 'completed'
      and Helpers."NormalizeInterval"(P.performed as FHIR.Period) overlaps "Measurement Period"

define "Initial Population":
  "PatientAge" >= 18
    and exists ("QualifyingEncounters")
    and exists ("ActiveConditions")

define "Denominator":
  "Initial Population" and Count("QualifyingEncounters") >= 1

define "Denominator Exclusions":
  exists ([Condition: "Exclusion Conditions"] C where Helpers."IsActiveCondition"(C))

define "Numerator Meds":
  exists ("ActiveMeds")

define "Numerator Labs":
  exists ("ValidObservations" O where (O.value as FHIR.Quantity).value.value >= 100)

define "Numerator":
  "Denominator"
    and not "Denominator Exclusions"
    and ("Numerator Meds" or "Numerator Labs")
    and exists ("RecentProcedures")

define "Stratification 1":
  if "PatientAge" >= 50 then '50+' else '<50'

define "Summary Count":
  Count("QualifyingEncounters")
    + Count("ActiveConditions")
    + Count("ValidObservations")
    + Count("ActiveMeds")
    + Count("RecentProcedures")

define "BenchTail":
  "Summary Count" + ${iter}
`;

  fs.writeFileSync(cqlPath, renderCql(0), 'utf8');
  return {
    tier: 2,
    name: 'Tier 2: typical-measure',
    libraryDir: libDir,
    libraryName: 'TypicalMeasure',
    libraryVersion: '1.0.0',
    fhirVersion: 'R4',
    cqlPath,
    tailDefine: 'BenchTail',
    defineCount: 15,
    renderCql,
    requestBase: {
      libraryDir: libDir,
      libraryName: 'TypicalMeasure',
      libraryVersion: '1.0.0',
      fhirVersion: 'R4',
      modelUri: pathToFileURL(testCaseDir).toString(),
      terminologyDir: path.join(igRoot, 'input'),
      includePaths: [cqlDir],
      context: { contextName: 'Patient', contextValue: 'pat-1' },
      parameters: [
        {
          name: 'Measurement Period',
          type: 'Interval<DateTime>',
          value: 'Interval[@2025-01-01T00:00:00.0, @2026-01-01T00:00:00.0)',
        },
      ],
    },
  };
}

function buildTier3Workload(baseDir) {
  const igRoot = path.join(baseDir, 'tier3-ig');
  const libDir = path.join(baseDir, 'tier3-lib');
  const cqlDir = path.join(igRoot, 'input', 'cql');
  const vsDir = path.join(igRoot, 'input', 'vocabulary', 'valueset');
  const testCaseDir = path.join(igRoot, 'input', 'tests', 'HeavyMeasure', 'pat-heavy');

  fs.mkdirSync(libDir, { recursive: true });
  writeSharedHelpers(cqlDir);

  const vsSpecs = [];
  for (let i = 1; i <= 15; i++) {
    const id = `heavy-vs-${String(i).padStart(2, '0')}`;
    const system =
      i <= 5
        ? 'http://snomed.info/sct'
        : i <= 10
          ? 'http://loinc.org'
          : 'http://www.nlm.nih.gov/research/umls/rxnorm';
    vsSpecs.push({
      id,
      name: `Heavy VS ${i}`,
      system,
      codePrefix: `H${i}`,
      codeCount: 200,
    });
  }

  for (const spec of vsSpecs) {
    writeJson(path.join(vsDir, `ValueSet-${spec.id}.json`), makeValueSet(spec));
  }

  generateFhirPatientData({
    testCaseDir,
    patientId: 'pat-heavy',
    startYear: 2021,
    counts: { Encounter: 60, Condition: 40, Observation: 180, MedicationRequest: 80, Procedure: 40 },
    vsSpecs,
  });

  const vsDecls = vsSpecs
    .map(s => `valueset "${s.name}": 'http://example.org/fhir/ValueSet/${s.id}'`)
    .join('\n');

  const cqlPath = path.join(libDir, 'HeavyMeasure.cql');
  const renderCql = iter => `library HeavyMeasure version '1.0.0'

using FHIR version '4.0.1'

include SharedHelpers version '1.0.0' called Helpers

${vsDecls}

parameter "Measurement Period" Interval<DateTime>
  default Interval[@2021-01-01T00:00:00.0, @2026-01-01T00:00:00.0)

context Patient

define "PatientAge":
  years between Patient.birthDate.value and date from start of "Measurement Period"

define "AdultCheck":
  "PatientAge" >= 18

define "AllEncounters":
  [Encounter: "Heavy VS 1"] E where E.status.value = 'finished'

define "PeriodEncounters":
  "AllEncounters" E where Helpers."NormalizeInterval"(E.period) overlaps "Measurement Period"

define "RecentEncounters":
  "PeriodEncounters" E where E.period.start.value >= @2024-01-01T00:00:00.0

define "AllConditions":
  [Condition: "Heavy VS 2"]

define "ActiveConditions":
  "AllConditions" C where Helpers."IsActiveCondition"(C)

define "ExclusionConditions":
  [Condition: "Heavy VS 3"] C where Helpers."IsActiveCondition"(C)

define "AllObservations":
  [Observation: "Heavy VS 4"] O where O.status.value in { 'final', 'amended' }

define "PeriodObservations":
  "AllObservations" O where Helpers."InPeriod"(O.effective as FHIR.dateTime, "Measurement Period")

define "HighObservations":
  "PeriodObservations" O where (O.value as FHIR.Quantity).value.value >= 100

define "PanelObservationsA":
  [Observation: "Heavy VS 7"] O where Helpers."InPeriod"(O.effective as FHIR.dateTime, "Measurement Period")

define "PanelObservationsB":
  [Observation: "Heavy VS 8"] O where Helpers."InPeriod"(O.effective as FHIR.dateTime, "Measurement Period")

define "PanelObservationsC":
  [Observation: "Heavy VS 9"] O where Helpers."InPeriod"(O.effective as FHIR.dateTime, "Measurement Period")

define "PanelObservationsD":
  [Observation: "Heavy VS 10"] O where Helpers."InPeriod"(O.effective as FHIR.dateTime, "Measurement Period")

define "AllMeds":
  [MedicationRequest: "Heavy VS 5"] M where M.status.value = 'active'

define "ExtraMedsA":
  [MedicationRequest: "Heavy VS 11"] M where M.status.value = 'active'

define "ExtraMedsB":
  [MedicationRequest: "Heavy VS 12"] M where M.status.value = 'active'

define "AllProcedures":
  [Procedure: "Heavy VS 6"] P where P.status.value = 'completed'

define "PeriodProcedures":
  "AllProcedures" P where Helpers."NormalizeInterval"(P.performed as FHIR.Period) overlaps "Measurement Period"

define "ExtraProceduresA":
  [Procedure: "Heavy VS 13"] P where P.status.value = 'completed'

define "ExtraProceduresB":
  [Procedure: "Heavy VS 14"] P where P.status.value = 'completed'

define "EncountersWithHighObs":
  "PeriodEncounters" E
    with "HighObservations" O
      such that (O.effective as FHIR.dateTime).value in Helpers."NormalizeInterval"(E.period)
        or (O.effective as FHIR.dateTime).value same day as E.period.start.value

define "EncounterConditionPairs":
  from "RecentEncounters" E, "ActiveConditions" C
    where C.onset is not null
    return E.id.value + ':' + C.id.value

define "EncounterObsPairs":
  from "RecentEncounters" E, "HighObservations" O
    where (O.effective as FHIR.dateTime).value >= E.period.start.value
    return E.id.value + ':' + O.id.value

define "Initial Population":
  "AdultCheck" and exists ("PeriodEncounters") and exists ("ActiveConditions")

define "Denominator":
  "Initial Population" and Count("PeriodEncounters") >= 5

define "Numerator":
  "Denominator"
    and not exists ("ExclusionConditions")
    and (exists ("EncountersWithHighObs") or exists ("AllMeds"))
    and exists ("PeriodProcedures")

define "Heavy Summary":
  Count("PeriodEncounters")
    + Count("ActiveConditions")
    + Count("PeriodObservations")
    + Count("AllMeds")
    + Count("PeriodProcedures")
    + Count("EncounterConditionPairs")
    + Count("EncounterObsPairs")
    + Count("PanelObservationsA")
    + Count("PanelObservationsB")
    + Count("PanelObservationsC")
    + Count("PanelObservationsD")
    + Count("ExtraMedsA")
    + Count("ExtraMedsB")
    + Count("ExtraProceduresA")
    + Count("ExtraProceduresB")

define "BenchTail":
  "Heavy Summary" + ${iter}
`;

  fs.writeFileSync(cqlPath, renderCql(0), 'utf8');
  return {
    tier: 3,
    name: 'Tier 3: heavy-patient',
    libraryDir: libDir,
    libraryName: 'HeavyMeasure',
    libraryVersion: '1.0.0',
    fhirVersion: 'R4',
    cqlPath,
    tailDefine: 'BenchTail',
    defineCount: 30,
    renderCql,
    requestBase: {
      libraryDir: libDir,
      libraryName: 'HeavyMeasure',
      libraryVersion: '1.0.0',
      fhirVersion: 'R4',
      modelUri: pathToFileURL(testCaseDir).toString(),
      terminologyDir: path.join(igRoot, 'input'),
      includePaths: [cqlDir],
      context: { contextName: 'Patient', contextValue: 'pat-heavy' },
      parameters: [
        {
          name: 'Measurement Period',
          type: 'Interval<DateTime>',
          value: 'Interval[@2021-01-01T00:00:00.0, @2026-01-01T00:00:00.0)',
        },
      ],
    },
  };
}

// ---------- Tier 4 (Real Measure) ----------

function stripJsonComments(text) {
  let out = '';
  let inString = false;
  let escape = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readConfigFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(stripJsonComments(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function loadTier4Parameters(igRoot, libraryName, testCaseDir) {
  const testCaseId = path.basename(testCaseDir);
  const candidates = [
    path.join(igRoot, 'input', 'tests', 'config.jsonc'),
    path.join(igRoot, 'input', 'tests', 'config.json'),
  ];
  let rootConfig = null;
  for (const candidate of candidates) {
    rootConfig = readConfigFile(candidate);
    if (rootConfig) {
      break;
    }
  }

  const libConfig =
    readConfigFile(path.join(igRoot, 'input', 'tests', libraryName, 'config.jsonc')) ||
    readConfigFile(path.join(igRoot, 'input', 'tests', libraryName, 'config.json'));
  const caseConfig =
    readConfigFile(path.join(testCaseDir, 'config.jsonc')) ||
    readConfigFile(path.join(testCaseDir, 'config.json'));

  const excluded = new Set();
  for (const cfg of [rootConfig, libConfig, caseConfig]) {
    if (Array.isArray(cfg?.testCasesToExclude)) {
      for (const item of cfg.testCasesToExclude) {
        if (typeof item === 'string') {
          excluded.add(item);
        }
      }
    }
  }

  const merged = new Map();
  const applyParamMap = obj => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return;
    }
    for (const [key, val] of Object.entries(obj)) {
      if (typeof val === 'string') {
        merged.set(key, { name: key, value: val });
      } else if (val && typeof val === 'object' && !Array.isArray(val) && typeof val.value === 'string') {
        merged.set(key, {
          name: key,
          value: val.value,
          ...(typeof val.type === 'string' ? { type: val.type } : {}),
        });
      }
    }
  };

  if (rootConfig?.parameters && typeof rootConfig.parameters === 'object') {
    applyParamMap(rootConfig.parameters);
    const libSub =
      rootConfig.parameters[libraryName] ||
      Object.entries(rootConfig.parameters).find(([k]) => k.toLowerCase() === libraryName.toLowerCase())?.[1];
    if (libSub && typeof libSub === 'object') {
      applyParamMap(libSub);
      const caseSub = libSub[testCaseId];
      if (caseSub && typeof caseSub === 'object') {
        applyParamMap(caseSub);
      }
    }
  }

  if (libConfig?.parameters) {
    applyParamMap(libConfig.parameters);
  }
  if (caseConfig?.parameters) {
    applyParamMap(caseConfig.parameters);
  }

  const result = [];
  for (const [name, param] of merged) {
    if (!excluded.has(name)) {
      result.push(param);
    }
  }
  return result;
}

function parseCqlMetadata(source) {
  const libMatch = /^\s*library\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))(?:\s+version\s+'([^']*)')?/m.exec(
    source,
  );
  if (!libMatch) {
    throw new Error('Could not parse `library <Name>` declaration from Tier 4 CQL file.');
  }
  const libraryName = libMatch[1] || libMatch[2];
  const libraryVersion = libMatch[3] ?? '';

  const usingMatch = /^\s*using\s+FHIR\s+version\s+'([^']+)'/m.exec(source);
  const fhirVersion = usingMatch && usingMatch[1].startsWith('5.') ? 'R5' : 'R4';

  const defines = [];
  const defineRe =
    /^\s*define\s+(?!function\b)(?:(?:public|private)\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s*:/gm;
  let m;
  while ((m = defineRe.exec(source)) !== null) {
    const name = m[1] || m[2];
    if (name && name !== BENCH_CELL_NAME) {
      defines.push(name);
    }
  }

  return { libraryName, libraryVersion, fhirVersion, defines };
}

function resolveTier4Path(igRoot, rawPath) {
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(igRoot, rawPath);
}

function buildTier4Workload(baseDir, opts) {
  const igRoot = path.resolve(opts.ig);
  const sourceCqlPath = resolveTier4Path(igRoot, opts.cql);
  const testCaseDir = resolveTier4Path(igRoot, opts.testCase);

  if (!fs.existsSync(igRoot)) {
    throw new Error(`--ig directory does not exist: ${igRoot}`);
  }
  if (!fs.existsSync(sourceCqlPath)) {
    throw new Error(`--cql file does not exist: ${sourceCqlPath}`);
  }
  if (!fs.existsSync(testCaseDir)) {
    throw new Error(`--test-case directory does not exist: ${testCaseDir}`);
  }

  const originalSource = fs.readFileSync(sourceCqlPath, 'utf8');
  const meta = parseCqlMetadata(originalSource);
  if (meta.defines.length === 0) {
    throw new Error(`No expression defines found in ${sourceCqlPath}`);
  }

  let anchorDefine;
  if (opts.targetDefine) {
    if (!meta.defines.includes(opts.targetDefine)) {
      throw new Error(`--target-define "${opts.targetDefine}" not found in ${sourceCqlPath}`);
    }
    anchorDefine = opts.targetDefine;
  } else {
    const preferred = ['Numerator', 'Denominator', 'Initial Population'];
    anchorDefine =
      preferred.find(candidate => meta.defines.includes(candidate)) ||
      meta.defines[meta.defines.length - 1];
  }

  const overlayDir = path.join(baseDir, 'tier4-overlay');
  fs.mkdirSync(overlayDir, { recursive: true });
  const cqlPath = path.join(overlayDir, `${meta.libraryName}.cql`);

  const trimmedOriginal = originalSource.replace(/\s+$/, '');
  const renderCql = iter =>
    `${trimmedOriginal}\n\ndefine "${BENCH_CELL_NAME}":\n  (if "${anchorDefine}" is not null then 1 else 0) + ${iter}\n`;

  fs.writeFileSync(cqlPath, renderCql(0), 'utf8');

  const inputDir = path.join(igRoot, 'input');
  const vocabDir = path.join(inputDir, 'vocabulary');
  const cqlIncludeDir = path.join(inputDir, 'cql');
  const parameters = loadTier4Parameters(igRoot, meta.libraryName, testCaseDir);

  return {
    tier: 4,
    name: `Tier 4: ${meta.libraryName} (anchor: ${anchorDefine})`,
    libraryDir: overlayDir,
    libraryName: meta.libraryName,
    libraryVersion: meta.libraryVersion,
    fhirVersion: meta.fhirVersion,
    cqlPath,
    tailDefine: BENCH_CELL_NAME,
    defineCount: meta.defines.length + 1,
    renderCql,
    requestBase: {
      libraryDir: overlayDir,
      libraryName: meta.libraryName,
      libraryVersion: meta.libraryVersion,
      fhirVersion: meta.fhirVersion,
      igRoot,
      modelUri: pathToFileURL(testCaseDir).toString(),
      ...(fs.existsSync(vocabDir) ? { terminologyDir: inputDir } : {}),
      includePaths: fs.existsSync(cqlIncludeDir) ? [cqlIncludeDir] : [],
      context: { contextName: 'Patient', contextValue: path.basename(testCaseDir) },
      ...(parameters.length > 0 ? { parameters } : {}),
    },
  };
}

// ---------- Stats & Assertions ----------

function percentile(sorted, p) {
  if (sorted.length === 0) {
    return null;
  }
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarizeNumbers(values) {
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) {
    return null;
  }
  const sorted = valid.slice().sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
  };
}

function extractTimings(response) {
  const t = response && typeof response.timingsMs === 'object' && response.timingsMs ? response.timingsMs : {};
  const num = key => (typeof t[key] === 'number' && Number.isFinite(t[key]) ? t[key] : null);
  return {
    session: num('session'),
    hash: num('hash'),
    compile: num('compile'),
    evict: num('evict'),
    params: num('params'),
    evaluate: num('evaluate'),
    total: num('total'),
  };
}

function findTailValue(response, tailDefine) {
  if (!Array.isArray(response.expressions)) {
    return null;
  }
  const item = response.expressions.find(e => e && e.name === tailDefine);
  return item ? item.value : null;
}

function assertIteration({ modeName, response, workload, expectMutated, prevTailValues }) {
  if (!response || response.ok !== true) {
    throw new Error(
      `[${workload.name} / ${modeName}] Evaluation failed: ${response?.error || 'unknown error'}`,
    );
  }
  const evaluated = Array.isArray(response.evaluated) ? response.evaluated : [];
  const reused = Array.isArray(response.reused) ? response.reused : [];

  if (modeName === 'warm-suffix') {
    if (workload.defineCount > 1 && reused.length === 0) {
      throw new Error(
        `[${workload.name} / warm-suffix] Expected reused.length > 0, got 0 (evaluated=${JSON.stringify(evaluated)})`,
      );
    }
    if (!evaluated.includes(workload.tailDefine)) {
      throw new Error(
        `[${workload.name} / warm-suffix] Expected evaluated to include "${workload.tailDefine}", got ${JSON.stringify(evaluated)}`,
      );
    }
  } else if (modeName === 'warm-full-clear') {
    if (reused.length !== 0) {
      throw new Error(
        `[${workload.name} / warm-full-clear] Expected reused.length === 0, got ${reused.length} (${JSON.stringify(reused)})`,
      );
    }
    if (evaluated.length < 2) {
      throw new Error(
        `[${workload.name} / warm-full-clear] Expected evaluated.length >= 2, got ${evaluated.length}`,
      );
    }
  }

  const tailVal = findTailValue(response, workload.tailDefine);
  if (tailVal === null || tailVal === undefined || tailVal === 'null') {
    throw new Error(
      `[${workload.name} / ${modeName}] Missing or null value for "${workload.tailDefine}".`,
    );
  }
  if (expectMutated) {
    if (prevTailValues.has(tailVal)) {
      throw new Error(
        `[${workload.name} / ${modeName}] Expected mutated "${workload.tailDefine}" value to change across iterations, repeated "${tailVal}".`,
      );
    }
    prevTailValues.add(tailVal);
  }

  return {
    evaluatedCount: evaluated.length,
    reusedCount: reused.length,
  };
}

// ---------- Benchmark Runner ----------

async function runWorkload(workload, opts, javaExe, jarPath) {
  const sessionId = `bench-tier-${workload.tier}`;
  const companion = new BenchCompanionProcess(javaExe, jarPath);
  let iterCounter = 1;

  try {
    // Cold JVM + First Run measured together from right before spawn()
    const coldJvmStartNs = process.hrtime.bigint();
    companion.start();
    fs.writeFileSync(workload.cqlPath, workload.renderCql(iterCounter++), 'utf8');
    const coldFirst = await companion.send(
      {
        op: 'evaluate',
        sessionId,
        ...workload.requestBase,
        reset: false,
        clearCache: false,
      },
      coldJvmStartNs,
    );
    if (!coldFirst.response || coldFirst.response.ok !== true) {
      throw new Error(
        `[${workload.name} / cold-jvm-first] Evaluation failed: ${coldFirst.response?.error || 'unknown error'}`,
      );
    }

    const modes = [
      {
        name: 'cold-session',
        mutate: true,
        buildReq: () => ({
          op: 'evaluate',
          sessionId,
          ...workload.requestBase,
          reset: true,
          clearCache: false,
        }),
      },
      {
        name: 'warm-full-clear',
        mutate: true,
        buildReq: () => ({
          op: 'evaluate',
          sessionId,
          ...workload.requestBase,
          reset: false,
          clearCache: true,
        }),
      },
      {
        name: 'warm-suffix',
        mutate: true,
        primeBefore: true,
        buildReq: () => ({
          op: 'evaluate',
          sessionId,
          ...workload.requestBase,
          reset: false,
          clearCache: false,
          expressions: [workload.tailDefine],
          invalidate: [workload.tailDefine],
        }),
      },
      {
        name: 'warm-unchanged',
        mutate: false,
        primeBefore: true,
        buildReq: () => ({
          op: 'evaluate',
          sessionId,
          ...workload.requestBase,
          reset: false,
          clearCache: false,
          expressions: [workload.tailDefine],
          invalidate: [workload.tailDefine],
        }),
      },
    ];

    const modeResults = [];

    for (const mode of modes) {
      if (mode.primeBefore) {
        // Ensure upstream defines are compiled & cached before suffix / unchanged modes
        fs.writeFileSync(workload.cqlPath, workload.renderCql(iterCounter++), 'utf8');
        const primeRes = await companion.send({
          op: 'evaluate',
          sessionId,
          ...workload.requestBase,
          reset: false,
          clearCache: false,
        });
        if (!primeRes.response || primeRes.response.ok !== true) {
          throw new Error(
            `[${workload.name} / ${mode.name} prime] Evaluation failed: ${primeRes.response?.error || 'unknown error'}`,
          );
        }
      }

      for (let w = 0; w < opts.warmup; w++) {
        if (mode.mutate) {
          fs.writeFileSync(workload.cqlPath, workload.renderCql(iterCounter++), 'utf8');
        }
        const warmRes = await companion.send(mode.buildReq());
        if (!warmRes.response || warmRes.response.ok !== true) {
          throw new Error(
            `[${workload.name} / ${mode.name} warmup ${w + 1}] Evaluation failed: ${warmRes.response?.error || 'unknown error'}`,
          );
        }
      }

      const samples = [];
      const prevTailValues = new Set();

      for (let it = 0; it < opts.iterations; it++) {
        if (mode.mutate) {
          fs.writeFileSync(workload.cqlPath, workload.renderCql(iterCounter++), 'utf8');
        }
        const { response, wallMs } = await companion.send(mode.buildReq());
        const counts = assertIteration({
          modeName: mode.name,
          response,
          workload,
          expectMutated: mode.mutate,
          prevTailValues,
        });
        samples.push({
          wallMs,
          timingsMs: extractTimings(response),
          reusedCount: counts.reusedCount,
          evaluatedCount: counts.evaluatedCount,
        });
      }

      modeResults.push({
        mode: mode.name,
        wall: summarizeNumbers(samples.map(s => s.wallMs)),
        java: {
          session: summarizeNumbers(samples.map(s => s.timingsMs.session)),
          hash: summarizeNumbers(samples.map(s => s.timingsMs.hash)),
          compile: summarizeNumbers(samples.map(s => s.timingsMs.compile)),
          evict: summarizeNumbers(samples.map(s => s.timingsMs.evict)),
          params: summarizeNumbers(samples.map(s => s.timingsMs.params)),
          evaluate: summarizeNumbers(samples.map(s => s.timingsMs.evaluate)),
          total: summarizeNumbers(samples.map(s => s.timingsMs.total)),
        },
        reusedMedian: percentile(
          samples.map(s => s.reusedCount).sort((a, b) => a - b),
          50,
        ),
        evaluatedMedian: percentile(
          samples.map(s => s.evaluatedCount).sort((a, b) => a - b),
          50,
        ),
      });
    }

    await companion.closeSession(sessionId);

    return {
      tier: workload.tier,
      name: workload.name,
      defineCount: workload.defineCount,
      coldJvmFirstRun: {
        wallMs: coldFirst.wallMs,
        timingsMs: extractTimings(coldFirst.response),
        evaluatedCount: Array.isArray(coldFirst.response.evaluated) ? coldFirst.response.evaluated.length : 0,
      },
      modes: modeResults,
    };
  } finally {
    companion.dispose();
  }
}

// ---------- Markdown Reporting ----------

function fmtMs(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return '-';
  }
  return val >= 100 ? val.toFixed(0) : val.toFixed(1);
}

function printMarkdownReport(envInfo, results) {
  console.log('# Companion Evaluator Benchmark');
  console.log('');
  console.log(`- **Java**: \`${envInfo.javaVersion}\` (\`${envInfo.javaExe}\`)`);
  console.log(`- **Node**: \`${envInfo.nodeVersion}\``);
  console.log(`- **CPUs**: ${envInfo.cpuCount} (${envInfo.platform}/${envInfo.arch})`);
  console.log(`- **Jar**: \`${envInfo.jarPath}\``);
  console.log(`- **Iterations**: ${envInfo.iterations} (warmup: ${envInfo.warmup})`);
  console.log('');

  for (const res of results) {
    console.log(`## ${res.name} (${res.defineCount} defines)`);
    console.log('');
    const coldTotal = res.coldJvmFirstRun.timingsMs.total;
    console.log(
      `- **Cold JVM + First Run**: ${fmtMs(res.coldJvmFirstRun.wallMs)} ms wall` +
        (coldTotal !== null ? ` (Java total: ${fmtMs(coldTotal)} ms)` : ''),
    );
    console.log('');
    console.log(
      '| Mode | Wall p50 (ms) | Wall p95 (ms) | Wall min–max (ms) | Java session | compile | params | evaluate | total | Reused/Eval |',
    );
    console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');

    for (const m of res.modes) {
      const minMax = `${fmtMs(m.wall.min)}–${fmtMs(m.wall.max)}`;
      const j = m.java;
      console.log(
        `| ${m.mode} | ${fmtMs(m.wall.p50)} | ${fmtMs(m.wall.p95)} | ${minMax} | ${fmtMs(j.session?.p50)} | ${fmtMs(j.compile?.p50)} | ${fmtMs(j.params?.p50)} | ${fmtMs(j.evaluate?.p50)} | ${fmtMs(j.total?.p50)} | ${m.reusedMedian}/${m.evaluatedMedian} |`,
      );
    }

    const modeB = res.modes.find(m => m.mode === 'warm-full-clear');
    const modeC = res.modes.find(m => m.mode === 'warm-suffix');
    if (modeB && modeC) {
      const passP50 = modeB.wall.p50 < 1000;
      const passP95 = modeB.wall.p95 < 1500;
      const status = passP50 && passP95 ? 'PASS' : 'FAIL';
      const deltaMs = modeB.wall.p50 - modeC.wall.p50;
      const speedup = modeC.wall.p50 > 0 ? modeB.wall.p50 / modeC.wall.p50 : 0;
      console.log('');
      console.log(
        `**Verdict (${status})**: \`warm-full-clear\` p50=${fmtMs(modeB.wall.p50)} ms (<1000 ms: ${passP50 ? 'ok' : 'FAIL'}), p95=${fmtMs(modeB.wall.p95)} ms (<1500 ms: ${passP95 ? 'ok' : 'FAIL'}); \`warm-suffix\` saves ${fmtMs(deltaMs)} ms (${speedup.toFixed(2)}x speedup vs \`warm-full-clear\`).`,
      );
    }
    console.log('');
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(classesDir)) {
    throw new Error(
      `Companion classes directory not found at ${classesDir}. Run \`npm run compile:evaluator\` first.`,
    );
  }

  const jarPath = findJar(opts.jar);
  const javaExe = findJava();
  const envInfo = {
    javaExe,
    javaVersion: readJavaVersion(javaExe),
    nodeVersion: process.version,
    cpuCount: os.cpus().length,
    platform: process.platform,
    arch: process.arch,
    jarPath,
    iterations: opts.iterations,
    warmup: opts.warmup,
    timestamp: new Date().toISOString(),
  };

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cql-nb-bench-'));
  try {
    const workloads = [];
    for (const tier of opts.selectedTiers) {
      if (tier === 1) {
        workloads.push(buildTier1Workload(tempRoot));
      } else if (tier === 2) {
        workloads.push(buildTier2Workload(tempRoot));
      } else if (tier === 3) {
        workloads.push(buildTier3Workload(tempRoot));
      } else if (tier === 4) {
        workloads.push(buildTier4Workload(tempRoot, opts));
      }
    }

    const results = [];
    for (const workload of workloads) {
      results.push(await runWorkload(workload, opts, javaExe, jarPath));
    }

    printMarkdownReport(envInfo, results);

    if (opts.json) {
      const jsonPath = path.resolve(opts.json);
      fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
      fs.writeFileSync(jsonPath, JSON.stringify({ environment: envInfo, results }, null, 2), 'utf8');
      console.log(`Wrote JSON results to ${jsonPath}`);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(`[bench:evaluator] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
