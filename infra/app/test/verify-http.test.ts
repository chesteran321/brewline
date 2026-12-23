import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * scripts/lib/http.sh（部署後驗證腳本共用）：對本機伺服器實際執行 bash＋curl。
 * 重點是反向測試：逾時不能被當成「被拒絕」，TLS 1.1 檢查要真的有能力失敗。
 * Runs the shared verification helpers against local servers. The point is the negative side: a timeout must not
 * count as "rejected", and the TLS 1.1 check must be able to fail.
 */
const LIB = path.join(__dirname, '..', 'scripts', 'lib', 'http.sh');

// 需要 bash、curl、openssl（CI 與 CloudShell 都有）；Windows 本機略過 / Needs bash, curl, openssl; skipped on Windows.
const suite = process.platform === 'win32' ? describe.skip : describe;

function bash(script: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      'bash',
      ['-c', `set -euo pipefail\nsource "${LIB}"\n${script}`],
      { env: { ...process.env, HTTP_MAX_TIME: '1', HTTP_RETRY_DELAY: '0', no_proxy: '*', NO_PROXY: '*' } },
      (err, stdout) => resolve({ code: err ? Number(err.code) : 0, stdout }),
    );
  });
}

suite('scripts/lib/http.sh', () => {
  let server: http.Server;
  let base: string;
  let hits: Record<string, number>;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      hits[url] = (hits[url] ?? 0) + 1;
      // /hang：永遠不回應；/flaky、/v1/…：第一次不回應 / never answers; answers from the second request on
      if (url === '/hang') return;
      if ((url === '/flaky' || url.startsWith('/v1/')) && hits[url] === 1) return;
      res.statusCode = url === '/503' ? 503 : url === '/401' ? 401 : 200;
      res.end(url === '/empty' ? '' : 'hello');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    hits = {};
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  test('returns the status without a retry, and reports zero retries', async () => {
    const r = await bash(`http_code "${base}/401"; echo; http_retry_report`);
    expect(r).toEqual({ code: 0, stdout: '401\nℹ️  HTTP retries = 0\n' });
    expect(hits['/401']).toBe(1);
  });

  test('never retries an HTTP error status (a 5xx must stay visible)', async () => {
    expect((await bash(`http_code "${base}/503"`)).stdout).toBe('503');
    expect(hits['/503']).toBe(1);
  });

  test('retries once after a timeout and reports it', async () => {
    const r = await bash(`http_code "${base}/flaky"; echo; http_retry_report`);
    expect(r.stdout).toBe('200\n⚠️  no response (curl exit 28), retried once: /flaky\n');
    expect(hits['/flaky']).toBe(2);
  });

  test('stops after one retry with 000 and does not abort the script', async () => {
    const r = await bash(`http_code "${base}/hang"; echo; x=$(http_fetch "${base}/hang"); echo "[$x] still running"`);
    expect(r).toEqual({ code: 0, stdout: '000\n[] still running\n' });
    expect(hits['/hang']).toBe(4);
  });

  test('masks trace tokens in the public retry report', async () => {
    const r = await bash(`http_code "${base}/v1/SECRET-token.json"; echo; http_retry_report`);
    expect(r.stdout).toContain('/v1/<token>.json');
    expect(r.stdout).not.toMatch(/SECRET|127\.0\.0\.1/);
  });

  test('equal bodies hash equally, but two missing bodies never match', async () => {
    const same = (await bash(`http_body_hash "${base}/a"; http_body_hash "${base}/b"`)).stdout.trim().split('\n');
    expect(same[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(same[1]).toBe(same[0]);
    const none = (await bash(`http_body_hash "${base}/empty"; echo; http_body_hash "${base}/empty"`)).stdout.trim().split('\n');
    expect(none[0]).toMatch(/^no-body-/);
    expect(none[1]).not.toBe(none[0]);
  });

  describe('tls11_result', () => {
    let dir: string;
    let tls: { key: Buffer; cert: Buffer };
    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-http-'));
      const [key, cert] = [path.join(dir, 'k.pem'), path.join(dir, 'c.pem')];
      // 測試當下產生、用完即刪，不放進 repo / Generated per run and deleted; never committed.
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
      tls = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
    });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    async function against(options: https.ServerOptions): Promise<string> {
      const s = https.createServer({ ...tls, ...options }, (_req, res) => res.end('ok'));
      s.on('tlsClientError', () => undefined);
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
      const r = await bash(`tls11_result -k "https://127.0.0.1:${(s.address() as AddressInfo).port}/"`);
      s.closeAllConnections();
      await new Promise((done) => s.close(done));
      return r.stdout.trim();
    }

    test('a server that still speaks TLS 1.1 is reported as accepted (the check can fail)', async () => {
      expect(await against({ minVersion: 'TLSv1.1', ciphers: 'DEFAULT:@SECLEVEL=0' })).toBe('accepted');
    });
    test('a TLS 1.2+ server is reported as rejected', async () => {
      expect(await against({ minVersion: 'TLSv1.2' })).toBe('rejected');
    });
    test('no server is no-response, not rejected', async () => {
      expect((await bash('tls11_result "https://127.0.0.1:1/"')).stdout.trim()).toBe('no-response');
    });
  });
});
