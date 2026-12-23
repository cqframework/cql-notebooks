import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  detectProxySettings,
  evaluateJarReadiness,
  formatBytes,
  formatDetailedError,
  formatDuration,
  formatJarResolutionReport,
  formatRate,
  JarCoordinates,
  mavenArtifactUrl,
  probeJarLocations,
  redactProxyCredentials,
} from '../languageServer/jarProbe';

const COORDS: JarCoordinates = {
  groupId: 'org.opencds.cqf.cql.ls',
  artifactId: 'cql-ls-server',
  version: '5.1.0',
  sha256: 'abc123',
};

function withTempDir(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cql-nb-jar-probe-'));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('probeJarLocations selects a valid configured jar', () => {
  withTempDir(dir => {
    const customJar = path.join(dir, 'custom.jar');
    fs.writeFileSync(customJar, 'PK\x03\x04dummy-jar');

    const report = probeJarLocations({
      configuredJar: customJar,
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: path.join(dir, 'cache'),
      env: {},
      homeDir: dir,
    });

    assert.equal(report.resolvedSource, 'setting');
    assert.equal(report.resolvedPath, customJar);
    assert.equal(report.error, undefined);
    assert.equal(report.probes[0].status, 'found');
    assert.ok((report.probes[0].sizeBytes ?? 0) > 0);
  });
});

test('probeJarLocations reports missing, directory, and empty configured jars as errors', () => {
  withTempDir(dir => {
    const missing = probeJarLocations({
      configuredJar: path.join(dir, 'nope.jar'),
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: path.join(dir, 'cache'),
      env: {},
      homeDir: dir,
    });
    assert.equal(missing.resolvedPath, undefined);
    assert.equal(missing.probes[0].status, 'missing');
    assert.match(missing.error ?? '', /ENOENT/);

    const subdir = path.join(dir, 'folder.jar');
    fs.mkdirSync(subdir);
    const asDir = probeJarLocations({
      configuredJar: subdir,
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: path.join(dir, 'cache'),
      env: {},
      homeDir: dir,
    });
    assert.equal(asDir.probes[0].status, 'not-a-file');
    assert.match(asDir.error ?? '', /directory/);

    const emptyFile = path.join(dir, 'empty.jar');
    fs.writeFileSync(emptyFile, '');
    const asEmpty = probeJarLocations({
      configuredJar: emptyFile,
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: path.join(dir, 'cache'),
      env: {},
      homeDir: dir,
    });
    assert.equal(asEmpty.probes[0].status, 'empty');
    assert.match(asEmpty.error ?? '', /empty/);
  });
});

test('probeJarLocations uses cached jar and rejects empty cached jar', () => {
  withTempDir(dir => {
    const cacheDir = path.join(dir, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cachedJar = path.join(cacheDir, 'cql-ls-server-5.1.0.jar');
    fs.writeFileSync(cachedJar, '');

    const emptyReport = probeJarLocations({
      configuredJar: '',
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: cacheDir,
      env: {},
      homeDir: dir,
    });
    assert.equal(emptyReport.resolvedPath, undefined);
    assert.equal(emptyReport.probes[1].status, 'empty');

    fs.writeFileSync(cachedJar, 'non-empty-jar-content');
    const foundReport = probeJarLocations({
      configuredJar: '',
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: cacheDir,
      env: {},
      homeDir: dir,
    });
    assert.equal(foundReport.resolvedSource, 'cache');
    assert.equal(foundReport.resolvedPath, cachedJar);
    assert.equal(foundReport.probes[1].status, 'found');
  });
});

test('probeJarLocations reports leftover .part files, local ~/.m2 hints, and proxy settings', () => {
  withTempDir(dir => {
    const cacheDir = path.join(dir, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const partial = path.join(cacheDir, 'cql-ls-server-5.1.0.jar.part');
    fs.writeFileSync(partial, 'partial-bytes');

    const m2Jar = path.join(
      dir,
      '.m2',
      'repository',
      'org',
      'opencds',
      'cqf',
      'cql',
      'ls',
      'cql-ls-server',
      '5.1.0',
      'cql-ls-server-5.1.0.jar',
    );
    fs.mkdirSync(path.dirname(m2Jar), { recursive: true });
    fs.writeFileSync(m2Jar, 'local-m2-jar');

    const report = probeJarLocations({
      configuredJar: '',
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: cacheDir,
      env: { HTTPS_PROXY: 'http://alice:supersecret@proxy.corp.local:8080' },
      homeDir: dir,
      vscodeProxy: 'http://proxy2.corp.local:3128',
    });

    assert.equal(report.resolvedPath, undefined);
    assert.equal(report.partialSizeBytes, Buffer.byteLength('partial-bytes'));
    assert.equal(report.localHints.length, 1);
    assert.equal(report.localHints[0].path, m2Jar);
    assert.equal(report.proxySettings.length, 2);
    assert.ok(!report.proxySettings[0].value.includes('supersecret'));
    assert.match(report.proxySettings[0].value, /proxy\.corp\.local:8080/);

    const lines = formatJarResolutionReport(report, 'companion evaluator');
    const joined = lines.join('\n');
    assert.match(joined, /requested by companion evaluator/);
    assert.match(joined, /leftover partial download present/);
    assert.match(joined, /hint: found local jar/);
    assert.match(joined, /proxy settings detected/);
    assert.match(joined, /will download from https:\/\/repo1\.maven\.org/);
  });
});

test('detectProxySettings and redactProxyCredentials mask credentials', () => {
  assert.equal(
    redactProxyCredentials('http://user:pass@proxy.example.com:8080/'),
    'http://***@proxy.example.com:8080/',
  );
  assert.equal(
    redactProxyCredentials('http://proxy.example.com:8080'),
    'http://proxy.example.com:8080',
  );
  const detected = detectProxySettings({ http_proxy: 'http://u:p@corp:8080' }, '');
  assert.equal(detected.length, 1);
  assert.equal(detected[0].source, 'env:http_proxy');
  assert.ok(!detected[0].value.includes('p@'));
});

test('formatDetailedError includes Node network metadata, cause, and AggregateError sub-errors', () => {
  const inner = Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), {
    code: 'ETIMEDOUT',
    syscall: 'connect',
    address: '1.2.3.4',
    port: 443,
  });
  const agg = new AggregateError([inner], '');
  const formatted = formatDetailedError(agg);
  assert.match(formatted, /AggregateError/);
  assert.match(formatted, /code=ETIMEDOUT/);
  assert.match(formatted, /address=1\.2\.3\.4:443/);

  const wrapped = new Error('outer', { cause: new Error('root cause') });
  assert.match(formatDetailedError(wrapped), /outer — caused by Error: root cause/);
});

test('formatting helpers and Maven URL builder behave as expected', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatDuration(250), '250ms');
  assert.equal(formatDuration(3500), '3.5s');
  assert.equal(formatDuration(75_000), '1m 15.0s');
  assert.equal(formatRate(1024 * 1024, 1000), '1.0 MB/s');
  assert.equal(
    mavenArtifactUrl(COORDS, '5.1.0'),
    'https://repo1.maven.org/maven2/org/opencds/cqf/cql/ls/cql-ls-server/5.1.0/cql-ls-server-5.1.0.jar',
  );
});

test('evaluateJarReadiness distinguishes ready, downloading, missing, and error states', () => {
  withTempDir(dir => {
    const cacheDir = path.join(dir, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const missingReport = probeJarLocations({
      configuredJar: '',
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: cacheDir,
      env: {},
      homeDir: dir,
      vscodeProxySupport: 'override',
    });

    assert.equal(
      evaluateJarReadiness({ report: missingReport, downloading: false }).state,
      'missing',
    );
    assert.equal(
      evaluateJarReadiness({ report: missingReport, downloading: true }).state,
      'downloading',
    );

    const failed = evaluateJarReadiness({
      report: missingReport,
      downloading: false,
      lastError: 'Timed out',
    });
    assert.equal(failed.state, 'error');
    assert.equal(failed.reason, 'Timed out');

    const invalidSettingReport = probeJarLocations({
      configuredJar: path.join(dir, 'does-not-exist.jar'),
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: cacheDir,
      env: {},
      homeDir: dir,
    });
    assert.equal(
      evaluateJarReadiness({ report: invalidSettingReport, downloading: false }).state,
      'error',
    );

    const cachedJar = path.join(cacheDir, 'cql-ls-server-5.1.0.jar');
    fs.writeFileSync(cachedJar, 'jar-bytes');
    const readyReport = probeJarLocations({
      configuredJar: '',
      coordinates: COORDS,
      requestedVersion: '5.1.0',
      jarDir: cacheDir,
      env: {},
      homeDir: dir,
    });
    const ready = evaluateJarReadiness({ report: readyReport, downloading: false });
    assert.equal(ready.state, 'ready');
    assert.equal(ready.jarPath, cachedJar);
    assert.equal(ready.source, 'cache');

    const lines = formatJarResolutionReport(missingReport);
    assert.ok(lines.some(line => line.includes('http.proxySupport=override')));
  });
});
