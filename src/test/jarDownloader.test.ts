import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  downloadFileWithDiagnostics,
  fetchTextWithDiagnostics,
  hashFileWithSignal,
} from '../languageServer/jarDownloader';
import { JarResolutionError } from '../languageServer/jarProbe';

async function withServer(
  handler: http.RequestListener,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cql-nb-jar-dl-'));
  try {
    await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('downloadFileWithDiagnostics (default fetch) follows redirects, streams with progress, and hashes cleanly', async () => {
  const payload = Buffer.alloc(64 * 1024, 0x61);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  await withTempDir(async dir => {
    await withServer(
      (req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: '/jar' });
          res.end();
          return;
        }
        if (req.url === '/jar') {
          res.writeHead(200, { 'Content-Length': String(payload.length) });
          res.end(payload);
          return;
        }
        if (req.url === '/jar.sha256') {
          res.writeHead(200);
          res.end(`${expectedSha}\n`);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async baseUrl => {
        const dest = path.join(dir, 'test.jar.part');
        const logs: string[] = [];
        const progressUpdates: number[] = [];

        const fetchedSha = await fetchTextWithDiagnostics({
          url: `${baseUrl}/jar.sha256`,
          logger: { info: m => logs.push(m), warn: m => logs.push(m) },
        });
        assert.equal(fetchedSha.trim(), expectedSha);

        const result = await downloadFileWithDiagnostics({
          url: `${baseUrl}/redirect`,
          destination: dest,
          logger: { info: m => logs.push(m), warn: m => logs.push(m) },
          onProgress: p => progressUpdates.push(p.received),
        });

        assert.equal(result.bytes, payload.length);
        assert.equal(result.finalUrl, `${baseUrl}/jar`);
        assert.ok(progressUpdates.length > 0);
        assert.equal(progressUpdates[progressUpdates.length - 1], payload.length);
        assert.equal(await hashFileWithSignal(dest), expectedSha);
        assert.ok(logs.some(line => line.includes('HTTP GET (fetch)')));
        assert.ok(logs.some(line => line.includes('Connected (fetch) to')));
        assert.ok(logs.some(line => line.includes('Downloaded')));
      },
    );
  });
});

test('downloadFileWithDiagnostics reports connect timeout clearly when server hangs before headers', async () => {
  await withTempDir(async dir => {
    await withServer(
      (_req, _res) => {
        // Intentionally never respond.
      },
      async baseUrl => {
        await assert.rejects(
          () =>
            downloadFileWithDiagnostics({
              url: `${baseUrl}/hang`,
              destination: path.join(dir, 'hung-fetch.jar.part'),
              transport: 'fetch',
              connectTimeoutMs: 120,
              idleTimeoutMs: 500,
            }),
          error => {
            assert.ok(error instanceof JarResolutionError);
            assert.equal(error.stage, 'connecting');
            assert.match(error.message, /Timed out.*waiting for HTTP response/);
            return true;
          },
        );

        await assert.rejects(
          () =>
            downloadFileWithDiagnostics({
              url: `${baseUrl}/hang`,
              destination: path.join(dir, 'hung-auto.jar.part'),
              transport: 'auto',
              connectTimeoutMs: 120,
              idleTimeoutMs: 500,
            }),
          error => {
            assert.ok(error instanceof JarResolutionError);
            assert.equal(error.stage, 'connecting');
            assert.match(error.message, /Timed out|Operation too slow/i);
            return true;
          },
        );
      },
    );
  });
});

test('downloadFileWithDiagnostics (default fetch) warns and times out when response body stalls mid-stream', async () => {
  await withTempDir(async dir => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Length': '10000' });
        res.write(Buffer.from('first-chunk'));
        // Never finish sending the rest of the body.
      },
      async baseUrl => {
        const dest = path.join(dir, 'stalled.jar.part');
        const warnings: string[] = [];
        const statuses: string[] = [];

        await assert.rejects(
          () =>
            downloadFileWithDiagnostics({
              url: `${baseUrl}/stall`,
              destination: dest,
              connectTimeoutMs: 1000,
              stallWarnMs: 80,
              idleTimeoutMs: 220,
              logger: { info: () => undefined, warn: m => warnings.push(m) },
              onStatus: s => statuses.push(s),
            }),
          error => {
            assert.ok(error instanceof JarResolutionError);
            assert.equal(error.stage, 'downloading');
            assert.match(error.message, /stalled and timed out/i);
            assert.match(error.message, /11 B of 10 KB/);
            return true;
          },
        );

        assert.ok(warnings.some(w => w.includes('Download stalled')));
        assert.ok(statuses.some(s => s.includes('Stalled')));
      },
    );
  });
});

test('downloadFileWithDiagnostics (default fetch) cancels cleanly via AbortSignal', async () => {
  await withTempDir(async dir => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Length': '10000' });
        res.write(Buffer.from('partial'));
      },
      async baseUrl => {
        const dest = path.join(dir, 'cancelled.jar.part');
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 80);

        await assert.rejects(
          () =>
            downloadFileWithDiagnostics({
              url: `${baseUrl}/slow`,
              destination: dest,
              connectTimeoutMs: 2000,
              idleTimeoutMs: 2000,
              signal: controller.signal,
            }),
          error => {
            assert.ok(error instanceof JarResolutionError);
            assert.equal(error.stage, 'cancelled');
            assert.match(error.message, /cancelled/i);
            return true;
          },
        );
      },
    );
  });
});

test('downloadFileWithDiagnostics (transport: node-http) logs socket lifecycle and connect timeout phase', async () => {
  const payload = Buffer.alloc(16 * 1024, 0x62);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  await withTempDir(async dir => {
    await withServer(
      (req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: '/jar' });
          res.end();
          return;
        }
        if (req.url === '/jar') {
          res.writeHead(200, { 'Content-Length': String(payload.length) });
          res.end(payload);
          return;
        }
        // '/hang' intentionally never responds.
      },
      async baseUrl => {
        const dest = path.join(dir, 'node-http.jar.part');
        const logs: string[] = [];

        const result = await downloadFileWithDiagnostics({
          url: `${baseUrl}/redirect`,
          destination: dest,
          transport: 'node-http',
          logger: { info: m => logs.push(m), warn: m => logs.push(m) },
        });

        assert.equal(result.bytes, payload.length);
        assert.equal(result.finalUrl, `${baseUrl}/jar`);
        assert.equal(await hashFileWithSignal(dest), expectedSha);
        assert.ok(logs.some(line => line.includes('Redirect HTTP 302')));
        assert.ok(logs.some(line => line.includes('TCP connected to')));
        assert.ok(logs.some(line => line.includes('Connected to')));

        await assert.rejects(
          () =>
            downloadFileWithDiagnostics({
              url: `${baseUrl}/hang`,
              destination: path.join(dir, 'node-http-hang.jar.part'),
              transport: 'node-http',
              connectTimeoutMs: 120,
              idleTimeoutMs: 500,
            }),
          error => {
            assert.ok(error instanceof JarResolutionError);
            assert.equal(error.stage, 'connecting');
            assert.match(error.message, /Timed out.*waiting for HTTP response/);
            assert.match(error.message, /last phase:/);
            return true;
          },
        );
      },
    );
  });
});

test('downloadFileWithDiagnostics and fetchTextWithDiagnostics fall back via system curl (or direct IPv4 node-http) when fetch fails to connect', async () => {
  const payload = Buffer.alloc(32 * 1024, 0x63);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  await withTempDir(async dir => {
    await withServer(
      (req, res) => {
        if (req.url === '/jar.sha256') {
          res.writeHead(200);
          res.end(`${expectedSha}\n`);
          return;
        }
        if (req.url === '/jar') {
          res.writeHead(200, { 'Content-Length': String(payload.length) });
          res.end(payload);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async baseUrl => {
        const dest = path.join(dir, 'fallback.jar.part');
        const infoLogs: string[] = [];
        const warnLogs: string[] = [];
        let fetchCalls = 0;

        const failingFetch: typeof fetch = async () => {
          fetchCalls += 1;
          throw new TypeError('fetch failed: simulated socket hang');
        };

        const fetchedSha = await fetchTextWithDiagnostics({
          url: `${baseUrl}/jar.sha256`,
          transport: 'auto',
          fetchImpl: failingFetch,
          logger: { info: m => infoLogs.push(m), warn: m => warnLogs.push(m) },
        });
        assert.equal(fetchedSha.trim(), expectedSha);

        const result = await downloadFileWithDiagnostics({
          url: `${baseUrl}/jar`,
          destination: dest,
          transport: 'auto',
          fetchImpl: failingFetch,
          logger: { info: m => infoLogs.push(m), warn: m => warnLogs.push(m) },
        });

        assert.equal(fetchCalls, 2);
        assert.equal(result.bytes, payload.length);
        assert.equal(await hashFileWithSignal(dest), expectedSha);
        assert.equal(
          warnLogs.filter(w => w.includes('retrying via system curl to bypass VS Code proxy-agent'))
            .length,
          2,
        );
        assert.ok(
          infoLogs.some(
            line =>
              line.includes('HTTP GET (curl)') ||
              line.includes('agent=direct (agent=false), family=4'),
          ),
        );
      },
    );
  });
});

test('hung fetchImpl ignoring AbortSignal breaks via Promise.race and falls back in auto mode', async () => {
  const payload = Buffer.alloc(16 * 1024, 0x64);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  await withTempDir(async dir => {
    await withServer(
      (req, res) => {
        if (req.url === '/jar') {
          res.writeHead(200, { 'Content-Length': String(payload.length) });
          res.end(payload);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async baseUrl => {
        const hungFetch: typeof fetch = () => new Promise<Response>(() => undefined);
        const fetchOnlyWarnings: string[] = [];

        const startedAt = Date.now();
        await assert.rejects(
          () =>
            downloadFileWithDiagnostics({
              url: `${baseUrl}/jar`,
              destination: path.join(dir, 'hung-fetch-only.jar.part'),
              transport: 'fetch',
              connectTimeoutMs: 120,
              fetchImpl: hungFetch,
              logger: { info: () => undefined, warn: m => fetchOnlyWarnings.push(m) },
            }),
          error => {
            assert.ok(error instanceof JarResolutionError);
            assert.equal(error.stage, 'connecting');
            assert.match(error.message, /Timed out.*waiting for HTTP response/);
            return true;
          },
        );
        assert.ok(Date.now() - startedAt < 2000);
        assert.ok(fetchOnlyWarnings.some(w => w.includes('fetch connect timed out after')));

        const autoDest = path.join(dir, 'hung-fetch-auto.jar.part');
        const autoWarnings: string[] = [];
        const result = await downloadFileWithDiagnostics({
          url: `${baseUrl}/jar`,
          destination: autoDest,
          transport: 'auto',
          connectTimeoutMs: 120,
          fetchImpl: hungFetch,
          logger: { info: () => undefined, warn: m => autoWarnings.push(m) },
        });

        assert.equal(result.bytes, payload.length);
        assert.equal(await hashFileWithSignal(autoDest), expectedSha);
        assert.ok(autoWarnings.some(w => w.includes('fetch connect timed out after')));
        assert.ok(
          autoWarnings.some(w =>
            w.includes('retrying via system curl to bypass VS Code proxy-agent'),
          ),
        );
      },
    );
  });
});

test('downloadFileWithDiagnostics and fetchTextWithDiagnostics support explicit transport: curl with redirects', async t => {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const probe = spawnSync(curlBin, ['--version'], { windowsHide: true });
  if (probe.error || probe.status !== 0) {
    if (process.platform === 'win32') {
      assert.fail(`Expected ${curlBin} to be available on Windows: ${String(probe.error)}`);
    }
    t.skip(`${curlBin} is not installed on this machine`);
    return;
  }

  const payload = Buffer.alloc(24 * 1024, 0x65);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  await withTempDir(async dir => {
    await withServer(
      (req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: '/jar' });
          res.end();
          return;
        }
        if (req.url === '/jar') {
          res.writeHead(200, { 'Content-Length': String(payload.length) });
          res.end(payload);
          return;
        }
        if (req.url === '/jar.sha256') {
          res.writeHead(200);
          res.end(`${expectedSha}\n`);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async baseUrl => {
        const dest = path.join(dir, 'curl.jar.part');
        const logs: string[] = [];

        const fetchedSha = await fetchTextWithDiagnostics({
          url: `${baseUrl}/jar.sha256`,
          transport: 'curl',
          logger: { info: m => logs.push(m), warn: m => logs.push(m) },
        });
        assert.equal(fetchedSha.trim(), expectedSha);

        const result = await downloadFileWithDiagnostics({
          url: `${baseUrl}/redirect`,
          destination: dest,
          transport: 'curl',
          logger: { info: m => logs.push(m), warn: m => logs.push(m) },
        });

        assert.equal(result.bytes, payload.length);
        assert.equal(await hashFileWithSignal(dest), expectedSha);
        assert.ok(logs.some(line => line.includes('HTTP GET (curl)')));
        assert.ok(logs.some(line => line.includes('via curl in')));
      },
    );
  });
});

test('downloadFileWithDiagnostics and fetchTextWithDiagnostics do not fall back on HTTP 404 from fetch', async () => {
  await withTempDir(async dir => {
    await withServer(
      (_req, res) => {
        res.writeHead(404, 'Not Found');
        res.end('missing');
      },
      async baseUrl => {
        const dest = path.join(dir, 'not-found.jar.part');
        const warnLogs: string[] = [];
        let fetchCalls = 0;
        const trackedFetch: typeof fetch = (input, init) => {
          fetchCalls += 1;
          return globalThis.fetch(input, init);
        };

        await assert.rejects(
          () =>
            downloadFileWithDiagnostics({
              url: `${baseUrl}/missing.jar`,
              destination: dest,
              transport: 'auto',
              fetchImpl: trackedFetch,
              logger: { info: () => undefined, warn: m => warnLogs.push(m) },
            }),
          error => {
            assert.ok(error instanceof JarResolutionError);
            assert.equal(error.stage, 'connecting');
            assert.match(error.message, /HTTP 404/);
            return true;
          },
        );

        await assert.rejects(
          () =>
            fetchTextWithDiagnostics({
              url: `${baseUrl}/missing.sha256`,
              transport: 'auto',
              fetchImpl: trackedFetch,
              logger: { info: () => undefined, warn: m => warnLogs.push(m) },
            }),
          error => {
            assert.ok(error instanceof JarResolutionError);
            assert.equal(error.stage, 'checksum-fetch');
            assert.match(error.message, /HTTP 404/);
            return true;
          },
        );

        assert.equal(fetchCalls, 2);
        assert.equal(warnLogs.length, 0);
      },
    );
  });
});
