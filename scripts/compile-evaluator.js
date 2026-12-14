'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = path.join(
  root,
  'evaluator',
  'src',
  'org',
  'cqlnotebook',
  'evaluator',
  'CompanionEvaluator.java',
);
const classesDir = path.join(root, 'evaluator', 'classes');

function warn(message) {
  console.warn(`[compile:evaluator] ${message}`);
}

function findJavac() {
  const exe = process.platform === 'win32' ? 'javac.exe' : 'javac';
  const javaHome = process.env.JAVA_HOME?.trim();
  if (javaHome) {
    const candidate = path.join(javaHome, 'bin', exe);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const command = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(command, ['javac'], { encoding: 'utf8', windowsHide: true });
  if (result.status === 0) {
    const first = result.stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .find(line => line.length > 0);
    if (first) {
      return first;
    }
  }
  return undefined;
}

function findJar() {
  const envJar = process.env.CQL_NOTEBOOK_TEST_JAR?.trim();
  if (envJar && fs.existsSync(envJar)) {
    return envJar;
  }

  let dep;
  try {
    dep = require(path.join(root, 'package.json')).javaDependencies?.['cql-language-server'];
  } catch {
    dep = undefined;
  }
  if (
    !dep ||
    typeof dep.groupId !== 'string' ||
    typeof dep.artifactId !== 'string' ||
    typeof dep.version !== 'string'
  ) {
    return undefined;
  }

  const fileName = `${dep.artifactId}-${dep.version}.jar`;
  const candidates = [
    path.join(
      os.homedir(),
      '.m2',
      'repository',
      ...dep.groupId.split('.'),
      dep.artifactId,
      dep.version,
      fileName,
    ),
    path.join(os.tmpdir(), 'opencode', 'cql-e2e', fileName),
  ];
  return candidates.find(candidate => fs.existsSync(candidate));
}

if (!fs.existsSync(source)) {
  warn(`Source not found (${source}). Skipping companion compile.`);
  process.exit(0);
}

const javac = findJavac();
if (!javac) {
  warn('javac not found (set JAVA_HOME or PATH). Skipping companion compile; CQL-LS fallback will be used.');
  process.exit(0);
}

const jar = findJar();
if (!jar) {
  warn(
    'No CQL-LS jar (set CQL_NOTEBOOK_TEST_JAR). Skipping companion compile; CQL-LS fallback will be used.',
  );
  process.exit(0);
}

fs.mkdirSync(classesDir, { recursive: true });

try {
  execFileSync(javac, ['-encoding', 'UTF-8', '-cp', jar, '-d', classesDir, source], {
    stdio: 'inherit',
    windowsHide: true,
  });
  console.log(`[compile:evaluator] Compiled ${path.relative(root, source)} -> ${path.relative(root, classesDir)}`);
} catch {
  console.error('[compile:evaluator] javac failed.');
  process.exit(1);
}
