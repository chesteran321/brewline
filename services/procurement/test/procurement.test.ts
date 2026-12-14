import { gunzipSync } from 'node:zlib';
import { AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand } from '@aws-sdk/client-athena';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { dataQualityFailed, dataStale } from '../src/events';
import { daysBetween, freshnessSql, judge, latestSnapshot } from '../src/freshness';
import { handler, setDepsForTesting } from '../src/handlers/ingest';
import { DQ_REASONS, INJECTIONS, SOURCE_IDS } from '../src/model';
import { quarantineKey, rawKey, sha256Hex, toJsonl } from '../src/raw-writer';
import { SOURCES } from '../src/sources';
import { CBC_FX_URL, cbcFxInjection, inWindow, parseCbcFx } from '../src/sources/cbc-fx';
import { ORIGIN_POINTS, openMeteoInjection, openMeteoUrl, parseOpenMeteo } from '../src/sources/open-meteo';
import lots from '../../ordering/seed/lots.json';
import { BUCKET_MARKER, DQ_COLUMNS, DT_MARKER, curateSql, render } from '../src/sql';

const NOW = new Date('2026-12-14T09:35:12Z');
/** 依官方格式手寫的少量列（不提交下載的資料檔，DATA-002）/ Hand-written rows in the official format. */
const SAMPLE = JSON.stringify([
  { 日期: '20081002', NTD_USD: '32.1700' },
  { 日期: '20261120', NTD_USD: '31.2050' },
  { 日期: '20261211', NTD_USD: '33.0960' },
]);
const opts = { now: NOW, backfill: false, injected: false };

describe('cbc-fx adapter', () => {
  test('window: last 31 days only; values stay strings exactly as received', () => {
    const r = parseCbcFx(SAMPLE, opts);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rows.map((x) => x.date)).toEqual(['20261120', '20261211']);
    expect(r.rows[1]).toEqual({
      date: '20261211',
      ntd_usd: '33.0960', // 不轉型、不去掉結尾 0 / not converted, trailing zero kept
      ingest_source: 'cbc-fx',
      retrieved_at: '2026-12-14T09:35:12.000Z',
      source_url: CBC_FX_URL,
      backfill: 'false',
      injected: 'false',
    });
  });
  test('backfill keeps the full history', () => {
    const r = parseCbcFx(SAMPLE, { ...opts, backfill: true });
    expect(r.ok && r.rows.length).toBe(3);
    expect(r.ok && r.rows[0]?.backfill).toBe('true');
  });
  test('window boundary (31 days, UTC)', () => {
    expect(inWindow('20261113', NOW, 31)).toBe(true);
    expect(inWindow('20261112', NOW, 31)).toBe(false);
  });
  test.each([
    ['not JSON', '[{"日期":', 'http_payload_unparseable'],
    ['not an array', '{"a":1}', 'schema_mismatch'],
    ['empty array', '[]', 'empty_payload'],
    ['missing field', JSON.stringify([{ 日期: '20261211' }]), 'schema_mismatch'],
    ['bad date format', JSON.stringify([{ 日期: '2026-12-11', NTD_USD: '33.1' }]), 'schema_mismatch'],
    ['number instead of string', JSON.stringify([{ 日期: '20261211', NTD_USD: 33.1 }]), 'schema_mismatch'],
    ['non-numeric value', JSON.stringify([{ 日期: '20261211', NTD_USD: 'N/A' }]), 'schema_mismatch'],
    ['nothing inside the window', JSON.stringify([{ 日期: '20200102', NTD_USD: '30.1' }]), 'empty_payload'],
  ])('negative: %s → %s', (_n, body, reason) => {
    expect(parseCbcFx(body, opts)).toEqual({ ok: false, reason });
  });
  test('injections: malformed fails at ingest; out_of_range and duplicate pass the format check (caught by SQL DQ)', () => {
    const io = { ...opts, injected: true };
    expect(parseCbcFx(cbcFxInjection('malformed'), io)).toEqual({ ok: false, reason: 'http_payload_unparseable' });
    for (const k of ['out_of_range', 'duplicate'] as const) {
      const r = parseCbcFx(cbcFxInjection(k), io);
      expect(r.ok).toBe(true);
      // 注入的日期在 1999 年，不會和真實資料混在一起；全部標記 injected / 1999 dates, all flagged.
      expect(r.ok && r.rows.every((x) => x.date.startsWith('1999') && x.injected === 'true')).toBe(true);
    }
  });
});

describe('raw writer', () => {
  test('keys: raw/<source>/dt=<UTC day>/<HHmm>-<sha12>.jsonl.gz, quarantine mirrors it with .json', () => {
    const sha = sha256Hex('x');
    expect(rawKey('cbc-fx', NOW, sha)).toBe(`raw/cbc-fx/dt=2026-12-14/0935-${sha.slice(0, 12)}.jsonl.gz`);
    expect(quarantineKey('cbc-fx', NOW, sha)).toBe(`quarantine/cbc-fx/dt=2026-12-14/0935-${sha.slice(0, 12)}.json`);
    // 狀態機用 "/" 切出第 2 段 source、第 3 段 dt / The state machine splits on "/".
    const parts = rawKey('cbc-fx', NOW, sha).split('/');
    expect([parts[1], parts[2]]).toEqual(['cbc-fx', 'dt=2026-12-14']);
  });
  test('JSON Lines with a trailing newline', () => {
    expect(toJsonl([{ a: '1' }, { a: '2' }])).toBe('{"a":"1"}\n{"a":"2"}\n');
  });
});

describe('freshness', () => {
  const spec = SOURCES['cbc-fx'];
  test('threshold boundary: 10 days ok, 11 days stale; missing → stale', () => {
    expect(daysBetween('2026-12-04', NOW)).toBe(10);
    expect(judge(spec, '2026-12-04', NOW).stale).toBe(false);
    expect(judge(spec, '2026-12-03', NOW).stale).toBe(true);
    expect(judge(spec, undefined, NOW).stale).toBe(true);
    expect(judge(spec, 'garbage', NOW).stale).toBe(true);
  });
  test('latest snapshot from S3 common prefixes', () => {
    expect(latestSnapshot(['curated/t/snapshot=2026-12-13/', 'curated/t/snapshot=2026-12-14/', 'curated/t/other/'])).toBe('2026-12-14');
    expect(latestSnapshot([])).toBeUndefined();
  });
  test('query touches one partition; invalid date rejected', () => {
    expect(freshnessSql(spec, 'brewline_curated', '2026-12-14')).toBe(
      "SELECT CAST(max(obs_date) AS varchar) AS last_observation FROM brewline_curated.fx_usd_twd_daily WHERE snapshot = '2026-12-14'",
    );
    expect(() => freshnessSql(spec, 'brewline_curated', "2026-12-14' OR '1'='1")).toThrow();
  });
});

describe('curate SQL templates', () => {
  const sql = curateSql('cbc-fx');
  test('DQ returns every column the state machine checks, in priority order', () => {
    const cols = [...sql.dq.matchAll(/AS (n_\w+)/g)].map((m) => m[1]);
    expect(cols).toEqual(DQ_COLUMNS.map(([c]) => c));
    // 原因都在列舉裡 / Every reason is in the enum.
    for (const [, reason] of DQ_COLUMNS) expect(DQ_REASONS).toContain(reason);
  });
  test('UNLOAD writes to the empty snapshot=<dt>/ prefix of its own table only; previous snapshot strictly before dt', () => {
    const r = render(sql.unload, { dt: '2026-12-14', bucket: 'brewline-dev-lake-610935435571' });
    expect(r).toContain("TO 's3://brewline-dev-lake-610935435571/curated/fx_usd_twd_daily/snapshot=2026-12-14/'");
    expect(r).toContain("WHERE snapshot < '2026-12-14'");
    expect(r).toContain("FROM brewline_raw.procurement_cbc_fx WHERE dt = '2026-12-14'");
    expect(r).toContain("format = 'PARQUET'");
    expect(r).not.toContain(DT_MARKER);
    expect(r).not.toContain(BUCKET_MARKER);
  });
  test.each(SOURCE_IDS)('%s templates have no characters that would break States.Format other than quotes', (src) => {
    const t = curateSql(src);
    for (const s of [t.dq, t.unload]) expect(s).not.toMatch(/[{}\\]/);
    expect([...t.dq.matchAll(/AS (n_\w+)/g)].map((m) => m[1])).toEqual(DQ_COLUMNS.map(([c]) => c));
  });
  test('render rejects anything that is not a date', () => {
    expect(() => render(sql.dq, { dt: "2026-12-14'; DROP TABLE x; --", bucket: 'b' })).toThrow();
  });
});

describe('events', () => {
  test('detail is an allow-list: no data, no URL', () => {
    const e = dataQualityFailed('brewline-dev', { source: 'cbc-fx', stage: 'ingest', reason: 'schema_mismatch', dt: '2026-12-14', injected: false }, NOW);
    expect(e).toMatchObject({ EventBusName: 'brewline-dev', Source: 'brewline.data', DetailType: 'DataQualityFailed' });
    expect(Object.keys(JSON.parse(e.Detail!)).sort()).toEqual(['dt', 'event_id', 'injected', 'occurred_at', 'reason', 'source', 'stage']);
    const s = dataStale('brewline-dev', { source: 'cbc-fx', table: 'fx_usd_twd_daily', last_observation: '2026-12-01', threshold: '10 days' }, NOW);
    expect(Object.keys(JSON.parse(s.Detail!)).sort()).toEqual(['event_id', 'last_observation', 'occurred_at', 'source', 'table', 'threshold']);
  });
});

describe('ingest handler', () => {
  const s3m = mockClient(S3Client);
  const ebm = mockClient(EventBridgeClient);
  const am = mockClient(AthenaClient);
  const fetchOk = (body: string, status = 200) => jest.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
  beforeEach(() => {
    s3m.reset();
    ebm.reset();
    am.reset();
    s3m.on(PutObjectCommand).resolves({});
    ebm.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
    process.env.LAKE_BUCKET = 'lake';
    process.env.EVENT_BUS_NAME = 'brewline-dev';
    process.env.WORKGROUP = 'brewline-dev-analytics';
    process.env.ALLOW_TEST_HOOKS = 'true';
  });
  afterEach(() => setDepsForTesting(undefined));
  const deps = (f: typeof fetch) =>
    setDepsForTesting({ s3: new S3Client({}), eb: new EventBridgeClient({}), athena: new AthenaClient({}), fetch: f, now: () => NOW, pollMs: 0 });

  test('scheduled run: fetch → raw JSONL (gzip), no SSE headers, metadata; no event', async () => {
    const f = fetchOk(SAMPLE);
    deps(f);
    const out = await handler({ source: 'cbc-fx' });
    expect(out).toMatchObject({ outcome: 'raw', source: 'cbc-fx', rows: 2, injected: false });
    expect((f as jest.Mock).mock.calls[0][0]).toBe(CBC_FX_URL);
    const put = s3m.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(put.Key).toMatch(/^raw\/cbc-fx\/dt=2026-12-14\/0935-[0-9a-f]{12}\.jsonl\.gz$/);
    expect(put.ServerSideEncryption).toBeUndefined(); // 預設加密套用 CMK（P2a 教訓）/ bucket default encryption
    expect(put.SSEKMSKeyId).toBeUndefined();
    expect(put.Metadata).toEqual({ 'response-sha256': sha256Hex(SAMPLE), 'source-id': 'DS-05' });
    const lines = gunzipSync(put.Body as Buffer).toString().split('\n');
    expect(lines).toHaveLength(3); // 2 筆＋結尾換行 / two rows + trailing newline
    expect(ebm.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test('format error → original response to quarantine/ + DataQualityFailed(stage=ingest); does not throw', async () => {
    deps(fetchOk('<html>maintenance</html>'));
    const out = await handler({ source: 'cbc-fx' });
    expect(out).toMatchObject({ outcome: 'quarantined', reason: 'http_payload_unparseable' });
    const put = s3m.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(put.Key).toMatch(/^quarantine\/cbc-fx\/dt=2026-12-14\//);
    expect(put.Body).toBe('<html>maintenance</html>');
    const entry = ebm.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries![0]!;
    expect(JSON.parse(entry.Detail!)).toMatchObject({ source: 'cbc-fx', stage: 'ingest', reason: 'http_payload_unparseable', injected: false });
  });

  test('HTTP 503 → throws (retry → DLQ); nothing written', async () => {
    deps(fetchOk('busy', 503));
    await expect(handler({ source: 'cbc-fx' })).rejects.toThrow('HTTP 503');
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  test('PutEvents partial failure → throws (the quarantine must not go unnoticed)', async () => {
    ebm.on(PutEventsCommand).resolves({ FailedEntryCount: 1 });
    deps(fetchOk('nope'));
    await expect(handler({ source: 'cbc-fx' })).rejects.toThrow('PutEvents failed');
  });

  test.each(INJECTIONS)('Dev injection %s uses the built-in fake response, never the network', async (kind) => {
    const f = fetchOk(SAMPLE);
    deps(f);
    const out = await handler({ source: 'cbc-fx', inject: kind });
    expect((f as jest.Mock).mock.calls).toHaveLength(0);
    expect(out).toMatchObject({ injected: true, outcome: kind === 'malformed' ? 'quarantined' : 'raw' });
  });

  test('Prod: injection and the now hook are rejected without writing anything', async () => {
    process.env.ALLOW_TEST_HOOKS = 'false';
    deps(fetchOk(SAMPLE));
    await expect(handler({ source: 'cbc-fx', inject: 'malformed' })).rejects.toThrow('injection disabled');
    await expect(handler({ check: 'freshness', now: '2027-01-01T00:00:00Z' })).rejects.toThrow('now override disabled');
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(ebm.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test.each([
    [{}],
    [{ source: 'ecb' }],
    [{ source: 'cbc-fx', inject: 'drop_table' }],
    [{ source: 'cbc-fx', extra: 1 }],
    [{ check: 'other' }],
  ])('unsupported payload %j → throws', async (ev) => {
    deps(fetchOk(SAMPLE));
    await expect(handler(ev)).rejects.toThrow('unsupported event');
  });

  const athenaReturns = (value: string | undefined) => {
    am.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q1' });
    am.on(GetQueryExecutionCommand).resolvesOnce({ QueryExecution: { Status: { State: 'RUNNING' } } }).resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    am.on(GetQueryResultsCommand).resolves({ ResultSet: { Rows: [{ Data: [{ VarCharValue: 'last_observation' }] }, { Data: [{ VarCharValue: value }] }] } });
  };

  test('freshness: fresh data → no event; queries only the latest snapshot in the workgroup', async () => {
    s3m.on(ListObjectsV2Command).resolves({ CommonPrefixes: [{ Prefix: 'curated/fx_usd_twd_daily/snapshot=2026-12-12/' }, { Prefix: 'curated/fx_usd_twd_daily/snapshot=2026-12-13/' }] });
    athenaReturns('2026-12-11');
    deps(fetchOk(''));
    expect(await handler({ check: 'freshness' })).toEqual({ outcome: 'freshness', checked: SOURCE_IDS.length, stale: 0 });
    const q = am.commandCalls(StartQueryExecutionCommand)[0]!.args[0].input;
    expect(q.WorkGroup).toBe('brewline-dev-analytics');
    expect(q.QueryString).toContain("WHERE snapshot = '2026-12-13'");
    expect(ebm.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test('freshness (Dev now hook, M7): 15 days later → DataStale', async () => {
    s3m.on(ListObjectsV2Command).resolves({ CommonPrefixes: [{ Prefix: 'curated/fx_usd_twd_daily/snapshot=2026-12-13/' }] });
    athenaReturns('2026-12-11');
    deps(fetchOk(''));
    expect(await handler({ check: 'freshness', now: '2026-12-29T03:45:00Z' })).toMatchObject({ stale: SOURCE_IDS.length });
    const d = JSON.parse(ebm.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries![0]!.Detail!);
    expect(d).toMatchObject({ source: 'cbc-fx', table: 'fx_usd_twd_daily', last_observation: '2026-12-11', threshold: '10 days' });
    // A1 M7 修正：事件時間是實際時鐘，不是測試用的 now / Event time is the real clock, not the now hook.
    expect(d.occurred_at).toBe(NOW.toISOString());
  });

  test('freshness: no snapshot yet → DataStale "none" without running Athena', async () => {
    s3m.on(ListObjectsV2Command).resolves({});
    deps(fetchOk(''));
    expect(await handler({ check: 'freshness' })).toMatchObject({ stale: SOURCE_IDS.length });
    expect(am.commandCalls(StartQueryExecutionCommand)).toHaveLength(0);
  });

  test('freshness: Athena failure → throws (DLQ)', async () => {
    s3m.on(ListObjectsV2Command).resolves({ CommonPrefixes: [{ Prefix: 'curated/fx_usd_twd_daily/snapshot=2026-12-13/' }] });
    am.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q1' });
    am.on(GetQueryExecutionCommand).resolves({ QueryExecution: { Status: { State: 'FAILED', StateChangeReason: 'x' } } });
    deps(fetchOk(''));
    await expect(handler({ check: 'freshness' })).rejects.toThrow('Athena query FAILED');
  });
});

describe('open-meteo adapter (A2)', () => {
  /** 依 2026-12-14 CloudShell 實測的回應格式手寫（8 點、最後一天全 null）/ Shape as observed on 2026-12-14. */
  const loc = (time: string[], p: (number | null)[], tx: (number | null)[], tn: (number | null)[]) => ({
    latitude: 6.25, longitude: 38.25, elevation: 1829, timezone: 'Africa/Addis_Ababa',
    daily_units: { time: 'iso8601', precipitation_sum: 'mm', temperature_2m_max: '°C', temperature_2m_min: '°C' },
    daily: { time, precipitation_sum: p, temperature_2m_max: tx, temperature_2m_min: tn },
  });
  const body = (first: object) => JSON.stringify([first, ...ORIGIN_POINTS.slice(1).map(() => loc(['2026-12-08'], [0.4], [24.1], [11.9]))]);
  const ok = body(loc(['2026-12-08', '2026-12-09'], [0.1, null], [25.3, null], [12.0, null]));

  test('one row per point and day; the all-null last day is skipped (not yet published); numbers kept as JSON text', () => {
    const r = parseOpenMeteo(ok, opts);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rows).toHaveLength(ORIGIN_POINTS.length); // 第一點只剩 12-08 / the first point keeps only 12-08
    expect(r.rows[0]).toMatchObject({ lot_id: 'L-2026-001', geonameid: '325779', date: '2026-12-08', precipitation_sum: '0.1', temperature_2m_max: '25.3', temperature_2m_min: '12', model: 'era5', ingest_source: 'open-meteo' });
    expect(r.rows.some((x) => x.date === '2026-12-09')).toBe(false);
  });
  test('a partial null is kept (the SQL DQ flags it), not skipped', () => {
    const r = parseOpenMeteo(body(loc(['2026-12-08'], [null], [25.3], [12.0])), opts);
    expect(r.ok && r.rows[0]?.precipitation_sum).toBeNull();
  });
  test.each([
    ['not JSON', '{', 'http_payload_unparseable'],
    ['wrong number of locations', JSON.stringify([loc([], [], [], [])]), 'schema_mismatch'],
    ['empty list', '[]', 'empty_payload'],
    ['unit changed to inch', body({ ...loc(['2026-12-08'], [1], [2], [1]), daily_units: { precipitation_sum: 'inch', temperature_2m_max: '°C', temperature_2m_min: '°C' } }), 'schema_mismatch'],
    ['array lengths differ', body(loc(['2026-12-08', '2026-12-09'], [1], [2, 3], [1, 2])), 'schema_mismatch'],
    ['error object from the API', JSON.stringify({ error: true, reason: 'Cannot initialize WeatherVariable' }), 'schema_mismatch'],
    ['everything still null', body(loc(['2026-12-09'], [null], [null], [null])).replace(/\[0\.4\]/g, '[null]').replace(/\[24\.1\]/g, '[null]').replace(/\[11\.9\]/g, '[null]'), 'empty_payload'],
  ])('negative: %s → %s', (_n, b, reason) => {
    expect(parseOpenMeteo(b, opts)).toEqual({ ok: false, reason });
  });
  test('URL: all points in input order, window today−18…today−5, era5, timezone auto; backfill 365 days; no key', () => {
    const u = new URL(openMeteoUrl(NOW, false));
    expect(u.origin + u.pathname).toBe('https://archive-api.open-meteo.com/v1/archive');
    expect(u.searchParams.get('latitude')!.split(',').map(Number)).toEqual(ORIGIN_POINTS.map((p) => p.lat));
    expect(u.searchParams.get('start_date')).toBe('2026-11-26');
    expect(u.searchParams.get('end_date')).toBe('2026-12-09');
    expect(u.searchParams.get('models')).toBe('era5');
    expect(u.searchParams.get('timezone')).toBe('auto');
    expect(u.searchParams.get('daily')).toBe('precipitation_sum,temperature_2m_max,temperature_2m_min');
    expect(new URL(openMeteoUrl(NOW, true)).searchParams.get('start_date')).toBe('2025-12-14');
    expect(openMeteoUrl(NOW, false)).not.toMatch(/key|token|apikey/i);
  });
  test('origin seed: one point per production lot, same country and region as lots.json; no test lots', () => {
    const prod = lots.filter((l) => !l.lot_id.startsWith('L-9999'));
    expect(ORIGIN_POINTS.map((p) => p.lot_id)).toEqual(prod.map((l) => l.lot_id));
    for (const p of ORIGIN_POINTS) {
      const lot = prod.find((l) => l.lot_id === p.lot_id)!;
      expect([p.country, p.region]).toEqual([lot.origin_country, lot.region]);
      expect(Math.abs(p.lat)).toBeLessThanOrEqual(90);
      expect(Math.abs(p.lon)).toBeLessThanOrEqual(180);
    }
    expect(new Set(ORIGIN_POINTS.map((p) => p.geonameid)).size).toBe(ORIGIN_POINTS.length);
  });
  test('injections: malformed fails at ingest; out_of_range / duplicate pass the format check, dated 1999, flagged', () => {
    const io = { ...opts, injected: true };
    expect(parseOpenMeteo(openMeteoInjection('malformed'), io)).toEqual({ ok: false, reason: 'http_payload_unparseable' });
    for (const k of ['out_of_range', 'duplicate'] as const) {
      const r = parseOpenMeteo(openMeteoInjection(k), io);
      expect(r.ok && r.rows.every((x) => x.date.startsWith('1999') && x.injected === 'true')).toBe(true);
    }
  });
  test('ingest handler fetches the Open-Meteo URL and writes raw/open-meteo/', async () => {
    const s3m = mockClient(S3Client);
    s3m.on(PutObjectCommand).resolves({});
    process.env.LAKE_BUCKET = 'lake';
    process.env.ALLOW_TEST_HOOKS = 'false';
    const f = jest.fn(async () => new Response(ok, { status: 200 })) as unknown as typeof fetch;
    setDepsForTesting({ s3: new S3Client({}), fetch: f, now: () => NOW });
    expect(await handler({ source: 'open-meteo' })).toMatchObject({ outcome: 'raw', source: 'open-meteo', rows: ORIGIN_POINTS.length });
    expect(String((f as jest.Mock).mock.calls[0][0])).toContain('archive-api.open-meteo.com');
    expect(s3m.commandCalls(PutObjectCommand)[0]!.args[0].input.Key).toMatch(/^raw\/open-meteo\/dt=2026-12-14\//);
    setDepsForTesting(undefined);
  });
});
