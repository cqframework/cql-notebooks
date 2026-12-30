'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const pkgPath = path.join(__dirname, '..', 'package.json');

function readJarDependency() {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const dep = pkg.javaDependencies?.['cql-language-server'];
  if (
    !dep ||
    typeof dep.groupId !== 'string' ||
    typeof dep.artifactId !== 'string' ||
    typeof dep.version !== 'string' ||
    typeof dep.sha256 !== 'string' ||
    !dep.groupId.trim() ||
    !dep.artifactId.trim() ||
    !dep.version.trim() ||
    !dep.sha256.trim()
  ) {
    throw new Error(`Missing or invalid javaDependencies['cql-language-server'] in ${pkgPath}`);
  }
  return {
    groupId: dep.groupId.trim(),
    artifactId: dep.artifactId.trim(),
    version: dep.version.trim(),
    sha256: dep.sha256.trim().toLowerCase(),
  };
}

function resolveDestination(arg, fileName) {
  if (!arg || !arg.trim()) {
    return path.join(os.tmpdir(), fileName);
  }
  const trimmed = arg.trim();
  const endsWithSep = trimmed.endsWith('/') || trimmed.endsWith('\\');
  const resolved = path.resolve(trimmed);
  if (endsWithSep || (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory())) {
    return path.join(resolved, fileName);
  }
  return resolved;
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex').toLowerCase();
}

async function main() {
  const dep = readJarDependency();
  const fileName = `${dep.artifactId}-${dep.version}.jar`;
  const destPath = path.resolve(resolveDestination(process.argv[2], fileName));

  if (fs.existsSync(destPath) && fs.statSync(destPath).isFile()) {
    const existingSha = await sha256File(destPath);
    if (existingSha === dep.sha256) {
      console.error(`[download-ls-jar] Verified cached jar: ${destPath}`);
      process.stdout.write(`${destPath}\n`);
      return;
    }
    console.error(`[download-ls-jar] Existing jar hash mismatch (${existingSha}); re-downloading.`);
  }

  const groupPath = dep.groupId.replace(/\./g, '/');
  const url = `https://repo1.maven.org/maven2/${groupPath}/${dep.artifactId}/${dep.version}/${fileName}`;
  console.error(`[download-ls-jar] Downloading ${url} -> ${destPath}`);

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.tmp`;

  try {
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    const hash = crypto.createHash('sha256');
    const fileStream = fs.createWriteStream(tmpPath);
    const bodyStream = Readable.fromWeb(response.body);
    bodyStream.on('data', chunk => hash.update(chunk));

    await pipeline(bodyStream, fileStream);

    const actualSha = hash.digest('hex').toLowerCase();
    if (actualSha !== dep.sha256) {
      throw new Error(`SHA-256 mismatch: expected ${dep.sha256}, got ${actualSha}`);
    }

    fs.renameSync(tmpPath, destPath);
    console.error(`[download-ls-jar] Downloaded and verified ${destPath}`);
    process.stdout.write(`${destPath}\n`);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

main().catch(err => {
  console.error(`[download-ls-jar] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
