import { AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand } from '@aws-sdk/client-athena';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { gunzipSync } from 'node:zlib';
import { NORMALS_PREFIX } from '../src/dashboard/model';
import {
  normalsChecksum,
  normalsDqProblems,
  normalsDqSql,
  normalsTableProblems,
  normalsUnloadSql,
  weatherAnomalyBlock,
  weatherLot,
  weatherSql,
} from '../src/dashboard/weather';
import { handler as analytics, setDepsForTesting as setAnalyticsDeps } from '../src/handlers/analytics';
import { handler as ingest, setDepsForTesting as setIngestDeps } from '../src/handlers/ingest';
import { ORIGIN_POINTS } from '../src/sources/open-meteo';
import {
  BASELINE_DAYS,
  BaselineLotsSchema,
  baselineKey,
  baselinePoint,
  baselineUrl,
  parseBaseline,
} from '../src/sources/open-meteo-baseline';

const NOW = new Date('2026-12-17T03:05:00Z');
const LOTS = ORIGIN_POINTS.map((p) => p.lot_id);

/** 1990-12-02 ～ 2020-12-31 的每一天 / Every day of the backfill period. */
function period(): string[] {
  const out: string[] = [];
  for (let t = Date.parse('1990-12-02T00:00:00Z'); t <= Date.parse('2020-12-31T00:00:00Z'); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}
const response = (time: string[], precip: (number | null)[], units = 'mm') =>
  JSON.stringify({ latitude: 1, longitude: 2, daily_units: { time: 'iso8601', precipitation_sum: units }, daily: { time, precipitation_sum: precip } });

describe('baseline request and parsing (A4)', () => {
  test('10,988 days: Dec 1990 lead-in (30) + 1991–2020 (30 × 365 + 8 leap days)', () => {
    expect(BASELINE_DAYS).toBe(30 + 30 * 365 + 8);
    expect(BASELINE_DAYS).toBe(10_988);
    expect(period()).toHaveLength(10_988);
  });

  test('one point, precipitation only, ERA5, local dates', () => {
    const p = baselinePoint('L-2026-001');
    const u = new URL(baselineUrl(p));
    expect(u.origin + u.pathname).toBe('https://archive-api.open-meteo.com/v1/archive');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      latitude: String(p.lat),
      longitude: String(p.lon),
      start_date: '1990-12-02',
      end_date: '2020-12-31',
      daily: 'precipitation_sum',
      timezone: 'auto',
      models: 'era5',
    });
  });

  test('a full period parses; nulls stay null (the normals DQ rejects them)', () => {
    const t = period();
    const r = parseBaseline(response(t, t.map((_, i) => (i === 5 ? null : 0.4))), baselinePoint('L-2026-003'), NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rows).toHaveLength(10_988);
    expect(r.rows[0]).toEqual({
      lot_id: 'L-2026-003',
      geonameid: String(baselinePoint('L-2026-003').geonameid),
      date: '1990-12-02',
      precipitation_sum: '0.4',
      model: 'era5',
      units: '{"precipitation_sum":"mm"}',
      retrieved_at: NOW.toISOString(),
      source_url: 'https://archive-api.open-meteo.com/v1/archive',
    });
    expect(r.rows[5]!.precipitation_sum).toBeNull();
  });

  test.each([
    ['missing last day', (t: string[]) => t.slice(0, -1), 'incomplete_period'],
    ['missing first day', (t: string[]) => t.slice(1), 'incomplete_period'],
    ['a gap (one day replaced by a duplicate)', (t: string[]) => [...t.slice(0, 100), t[99]!, ...t.slice(101)], 'incomplete_period'],
  ])('%s → %s', (_n, f, reason) => {
    const t = f(period());
    expect(parseBaseline(response(t, t.map(() => 0)), baselinePoint('L-2026-001'), NOW)).toEqual({ ok: false, reason });
  });

  test('length mismatch, wrong unit, not JSON → rejected', () => {
    const t = period();
    const p = baselinePoint('L-2026-001');
    expect(parseBaseline(response(t, [0]), p, NOW)).toEqual({ ok: false, reason: 'schema_mismatch' });
    expect(parseBaseline(response(t, t.map(() => 0), 'inch'), p, NOW)).toEqual({ ok: false, reason: 'schema_mismatch' });
    expect(parseBaseline('{"daily_units"', p, NOW)).toEqual({ ok: false, reason: 'http_payload_unparseable' });
  });

  test('key is outside the curate rule prefix raw/open-meteo/dt=', () => {
    const k = baselineKey('L-2026-001', NOW, 'a'.repeat(64));
    expect(k).toBe('raw/open-meteo-baseline/dt=2026-12-17/L-2026-001-aaaaaaaaaaaa.jsonl.gz');
    expect(k.startsWith('raw/open-meteo/dt=')).toBe(false);
  });

  test.each([[[]], [['L-2026-001', 'L-2026-002', 'L-2026-003', 'L-2026-004', 'L-2026-005']], [['L-2026-001', 'L-2026-001']], [['L-9999']]])(
    'lots %j are rejected (1–4, unique, origin lots only)',
    (lots) => expect(BaselineLotsSchema.safeParse(lots).success).toBe(false),
  );
});

describe('ingest {source:"open-meteo", baseline:{lots}}', () => {
  const s3m = mockClient(S3Client);
  const fetched: string[] = [];
  const okFetch = (status = (_i: number) => 200) =>
    (async (url: string) => {
      fetched.push(url);
      const t = period();
      const code = status(fetched.length);
      return new Response(code === 200 ? response(t, t.map(() => 1.2)) : 'rate limited', { status: code });
    }) as unknown as typeof fetch;
  beforeEach(() => {
    s3m.reset();
    s3m.on(PutObjectCommand).resolves({});
    fetched.length = 0;
    Object.assign(process.env, { LAKE_BUCKET: 'lake', ENABLED_SOURCES: 'cbc-fx,open-meteo', EVENT_BUS_NAME: 'b', WORKGROUP: 'w', ALLOW_TEST_HOOKS: 'false' });
  });
  afterEach(() => setIngestDeps(undefined));

  test('one request and one gzip JSONL object per point, in order', async () => {
    setIngestDeps({ s3: new S3Client({}), fetch: okFetch(), now: () => NOW });
    const out = await ingest({ source: 'open-meteo', baseline: { lots: ['L-2026-002', 'L-2026-005'] } });
    expect(out).toEqual({ outcome: 'baseline', lots: ['L-2026-002', 'L-2026-005'], rows: 2 * 10_988 });
    expect(fetched.map((u) => new URL(u).searchParams.get('latitude'))).toEqual([String(baselinePoint('L-2026-002').lat), String(baselinePoint('L-2026-005').lat)]);
    const puts = s3m.commandCalls(PutObjectCommand).map((c) => c.args[0].input);
    expect(puts.map((p) => p.Key)).toEqual([expect.stringMatching(/^raw\/open-meteo-baseline\/dt=2026-12-17\/L-2026-002-[0-9a-f]{12}\.jsonl\.gz$/), expect.stringMatching(/L-2026-005-/)]);
    expect(puts[0]).toMatchObject({ ContentEncoding: 'gzip', Metadata: { 'source-id': 'DS-03' } });
    expect(puts[0]!.ServerSideEncryption).toBeUndefined();
    const lines = gunzipSync(puts[0]!.Body as Buffer).toString().split('\n');
    expect(lines).toHaveLength(10_989); // 10,988 列＋結尾換行 / rows + trailing newline
  });

  test('HTTP 429 on the second point → throws; the first point stays written; no third request', async () => {
    setIngestDeps({ s3: new S3Client({}), fetch: okFetch((i) => (i === 2 ? 429 : 200)), now: () => NOW });
    await expect(ingest({ source: 'open-meteo', baseline: { lots: ['L-2026-001', 'L-2026-002', 'L-2026-003'] } })).rejects.toThrow('open-meteo baseline L-2026-002: HTTP 429');
    expect(fetched).toHaveLength(2);
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  test('an incomplete period → throws, nothing written for that point', async () => {
    const short = (async () => new Response(response(['1990-12-02'], [0]))) as unknown as typeof fetch;
    setIngestDeps({ s3: new S3Client({}), fetch: short, now: () => NOW });
    await expect(ingest({ source: 'open-meteo', baseline: { lots: ['L-2026-001'] } })).rejects.toThrow('L-2026-001: incomplete_period');
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  test('open-meteo not enabled → throws before any request', async () => {
    process.env.ENABLED_SOURCES = 'cbc-fx';
    setIngestDeps({ s3: new S3Client({}), fetch: okFetch(), now: () => NOW });
    await expect(ingest({ source: 'open-meteo', baseline: { lots: ['L-2026-001'] } })).rejects.toThrow('source open-meteo disabled');
    expect(fetched).toHaveLength(0);
  });

  test.each([
    [{ source: 'open-meteo', baseline: { lots: ['L-2026-001'] }, now: '2027-01-01T00:00:00Z' }],
    [{ source: 'open-meteo', baseline: { lots: ['L-2026-001'] }, inject: 'malformed' }],
    [{ source: 'open-meteo', baseline: { lots: ['L-2026-001'], from: '1950-01-01' } }],
    [{ source: 'cbc-fx', baseline: { lots: ['L-2026-001'] } }],
  ])('%j → unsupported event, no request', async (ev) => {
    setIngestDeps({ s3: new S3Client({}), fetch: okFetch(), now: () => NOW });
    await expect(ingest(ev)).rejects.toThrow('unsupported event');
    expect(fetched).toHaveLength(0);
  });
});

describe('normals DQ and table checks', () => {
  const good = (lot: string) => [lot, '10988', '1990-12-02', '2020-12-31', '0', '0', '0', '0'];
  test('all 8 points complete → no problems', () => expect(normalsDqProblems(LOTS.map(good))).toEqual([]));
  test('missing point, short period, conflicts, nulls, out of range, extra point → each reported', () => {
    const rows = LOTS.slice(1).map(good);
    rows[0] = ['L-2026-002', '10987', '1990-12-03', '2020-12-31', '1', '2', '0', '3'];
    rows.push(['L-9999', '10988', '1990-12-02', '2020-12-31', '0', '0', '0', '0']);
    expect(normalsDqProblems(rows)).toEqual([
      'L-2026-001: missing',
      'L-2026-002: days 10987 ≠ 10988',
      'L-2026-002: period 1990-12-03..2020-12-31',
      'L-2026-002: conflicts 1',
      'L-2026-002: nulls 2',
      'L-2026-002: out_of_range 3',
      'L-9999: unexpected lot',
    ]);
  });

  const monthDays = () => period().filter((d) => d.startsWith('2019-')).map((d) => d.slice(5));
  const table = () => LOTS.flatMap((l) => monthDays().map((md) => [l, md, '12.3400', '30']));
  test('8 × 365 rows, 30 years each, no 02-29 → no problems; checksum is stable and order-sensitive', () => {
    expect(monthDays()).toHaveLength(365);
    expect(normalsTableProblems(table())).toEqual([]);
    expect(normalsChecksum(table())).toBe(normalsChecksum(table()));
    expect(normalsChecksum(table().reverse())).not.toBe(normalsChecksum(table()));
  });
  test('29 years, a 02-29 row, a missing day → reported', () => {
    const t = table();
    t[0] = [t[0]![0]!, t[0]![1]!, '1.0000', '29'];
    t[1] = [t[1]![0]!, '02-29', '1.0000', '30'];
    // 01-02 被 02-29 取代：數量仍是 365，但少了 01-02 / Count stays 365, yet 01-02 is missing.
    expect(normalsTableProblems(t)).toEqual(['L-2026-001: month_days 365, missing 1', '02-29 present', 'years ≠ 30 in 1 rows']);
  });
});

describe('SQL', () => {
  test('DQ reads the raw baseline table and merges identical duplicates', () => {
    const q = normalsDqSql();
    expect(q).toContain('brewline_raw.procurement_open_meteo_baseline');
    expect(q).toContain("count(DISTINCT coalesce(precipitation_sum, 'null'))");
  });
  test('UNLOAD: 30-row window, full windows only, 1991–2020, 02-29 never an end day, decimal, fixed prefix', () => {
    const q = normalsUnloadSql('brewline-dev-lake-610935435571');
    expect(q).toContain('ROWS BETWEEN 29 PRECEDING AND CURRENT ROW');
    expect(q).toContain('n = 30');
    expect(q).toContain("BETWEEN DATE '1991-01-01' AND DATE '2020-12-31'");
    expect(q).toContain("<> '02-29'");
    expect(q).toContain('decimal(12,4)');
    expect(q).not.toContain('double');
    expect(q).toContain(`TO 's3://brewline-dev-lake-610935435571/${NORMALS_PREFIX}'`);
    expect(() => normalsUnloadSql("x' --")).toThrow('invalid bucket name');
  });
  test('weather: one snapshot partition, last 30 observations, 02-29 looks up 02-28', () => {
    const q = weatherSql('2026-12-16');
    expect(q).toContain("snapshot = '2026-12-16'");
    expect(q).toContain('FILTER (WHERE rn <= 30)');
    expect(q).toContain("replace(date_format(l.last_obs, '%m-%d'), '02-29', '02-28')");
    expect(q).toContain('LEFT JOIN brewline_analytics.origin_precip_normals');
    expect(() => weatherSql("2026-12-16' OR 1=1")).toThrow('invalid snapshot date');
  });
});

describe('anomaly (hand-computed)', () => {
  const r = (s30: string, normal: string, in30 = '30') => ['L-2026-001', '2026-12-10', in30, s30, normal];
  test('spec example: 12.4 vs 18.9 mm → −6.5 mm, −34.4 %', () => {
    expect(weatherLot('L-2026-001', r('12.4000', '18.9000'))).toEqual({
      lot_id: 'L-2026-001',
      status: 'ok',
      last_obs_date: '2026-12-10',
      precip_30d_mm: '12.4',
      normal_30d_mm: '18.9',
      diff_mm: '-6.5',
      anomaly_pct: '-34.4', // −6.5 ÷ 18.9 × 100 = −34.39…
    });
  });
  test('wetter than normal: 250.0 vs 200.0 → +50.0 mm, 25.0 %', () => {
    expect(weatherLot('L-2026-001', r('250.0000', '200.0000'))).toMatchObject({ diff_mm: '50.0', anomaly_pct: '25.0' });
  });
  test('rounding is half away from zero for both signs', () => {
    expect(weatherLot('L-2026-001', r('10.0500', '10.0000'))).toMatchObject({ diff_mm: '0.1', anomaly_pct: '0.5' });
    expect(weatherLot('L-2026-001', r('9.9500', '10.0000'))).toMatchObject({ diff_mm: '-0.1', anomaly_pct: '-0.5' });
  });
  test('dry season: normal < 1 mm → anomaly_pct null, mm difference kept; exactly 1 mm still gets a percentage', () => {
    expect(weatherLot('L-2026-001', r('3.0000', '0.8000'))).toMatchObject({ normal_30d_mm: '0.8', diff_mm: '2.2', anomaly_pct: null });
    expect(weatherLot('L-2026-001', r('2.0000', '1.0000'))).toMatchObject({ anomaly_pct: '100.0' });
  });
  test('fewer than 25 observations in the last 30 days → insufficient_data; 25 is enough', () => {
    expect(weatherLot('L-2026-001', r('1.0000', '2.0000', '24'))).toEqual({ lot_id: 'L-2026-001', status: 'insufficient_data', last_obs_date: '2026-12-10', obs_in_30d: 24 });
    expect(weatherLot('L-2026-001', r('1.0000', '2.0000', '25')).status).toBe('ok');
  });
  test('no normal for that day → baseline_missing; no row → no_data', () => {
    expect(weatherLot('L-2026-001', r('1.0000', ''))).toEqual({ lot_id: 'L-2026-001', status: 'baseline_missing', last_obs_date: '2026-12-10' });
    expect(weatherLot('L-2026-002', undefined)).toEqual({ lot_id: 'L-2026-002', status: 'no_data' });
  });
});

describe('weather block', () => {
  const row = (lot: string, normal: string) => [lot, '2026-12-10', '30', '10.0000', normal];
  test('not enabled → source_not_enabled; no snapshot → no_data (no lots)', () => {
    expect(weatherAnomalyBlock(undefined, false)).toMatchObject({ status: 'source_not_enabled', baseline: '1991-2020' });
    expect(weatherAnomalyBlock(undefined, true)).toMatchObject({ status: 'no_data' });
    expect(weatherAnomalyBlock(undefined, true).lots).toBeUndefined();
  });
  test('no normals at all (before the backfill) → baseline_missing, lots listed', () => {
    const b = weatherAnomalyBlock(LOTS.map((l) => row(l, '')), true);
    expect(b.status).toBe('baseline_missing');
    expect(b.lots).toHaveLength(8);
  });
  test('normals present → ok, 8 lots in origins order, 30-day window; a lot without data → no_data', () => {
    const b = weatherAnomalyBlock(LOTS.slice(0, 7).map((l) => row(l, '20.0000')), true);
    expect(b).toMatchObject({ status: 'ok', window_days: 30 });
    expect(b.lots!.map((l) => l.lot_id)).toEqual(LOTS);
    expect(b.lots![7]).toEqual({ lot_id: 'L-2026-008', status: 'no_data' });
    expect(b.lots![0]).toMatchObject({ status: 'ok', anomaly_pct: '-50.0' });
  });
});

describe('analytics {build:"weather-normals"}', () => {
  const s3m = mockClient(S3Client);
  const am = mockClient(AthenaClient);
  const header = { Data: [{ VarCharValue: 'h' }] };
  const asRows = (rows: string[][]) => rows.map((r) => ({ Data: r.map((v) => ({ VarCharValue: v })) }));
  const dqOk = LOTS.map((l) => [l, '10988', '1990-12-02', '2020-12-31', '0', '0', '0', '0']);
  const md = period().filter((d) => d.startsWith('2019-')).map((d) => d.slice(5));
  const tableRows = LOTS.flatMap((l) => md.map((m) => [l, m, '87.6500', '30']));
  const pages = (rows: string[][]) => {
    // 1000 列一頁（第一頁含標題）/ 1000 rows per page, header on the first.
    const all = [header, ...asRows(rows)];
    const out = [];
    for (let i = 0; i < all.length; i += 1000) out.push({ ResultSet: { Rows: all.slice(i, i + 1000) }, NextToken: i + 1000 < all.length ? `t${i}` : undefined });
    return out;
  };
  const queue = (...results: object[]) => {
    let c = am.on(GetQueryResultsCommand);
    for (const r of results) c = c.resolvesOnce(r as never);
  };
  beforeEach(() => {
    s3m.reset();
    am.reset();
    s3m.on(ListObjectsV2Command).resolves({ Contents: [{ Key: `${NORMALS_PREFIX}old-1.parquet` }, { Key: `${NORMALS_PREFIX}old-2.parquet` }] });
    s3m.on(DeleteObjectsCommand).resolves({});
    am.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q' });
    am.on(GetQueryExecutionCommand).resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    Object.assign(process.env, { LAKE_BUCKET: 'brewline-dev-lake-1', WORKGROUP: 'brewline-dev-analytics', ENV_NAME: 'dev', ENABLED_SOURCES: 'cbc-fx,open-meteo' });
    setAnalyticsDeps({ s3: new S3Client({}), athena: new AthenaClient({}), eb: new EventBridgeClient({}), now: () => NOW, pollMs: 0 });
  });
  afterEach(() => setAnalyticsDeps(undefined));

  test('DQ → empty the prefix → UNLOAD → read back 2,920 rows → checksum; nothing else touched', async () => {
    queue({ ResultSet: { Rows: [header, ...asRows(dqOk)] } }, { ResultSet: { Rows: [header] } }, ...pages(tableRows));
    const out = await analytics({ build: 'weather-normals' });
    expect(out).toEqual({ outcome: 'weather-normals', lots: 8, rows: 2920, deleted: 2, checksum: normalsChecksum(tableRows).slice(0, 16) });
    const sqls = am.commandCalls(StartQueryExecutionCommand).map((c) => c.args[0].input.QueryString!);
    expect(sqls).toHaveLength(3);
    expect(sqls[1]).toMatch(/^UNLOAD \(/);
    expect(s3m.commandCalls(DeleteObjectsCommand)[0]!.args[0].input.Delete!.Objects).toEqual([
      { Key: `${NORMALS_PREFIX}old-1.parquet` },
      { Key: `${NORMALS_PREFIX}old-2.parquet` },
    ]);
    expect(s3m.commandCalls(ListObjectsV2Command)[0]!.args[0].input.Prefix).toBe(NORMALS_PREFIX);
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(0); // dashboard.json 不變 / the dashboard file is untouched
  });

  test('DQ failure → throws with lot ids and counts only; no delete, no UNLOAD', async () => {
    const bad = dqOk.map((r) => (r[0] === 'L-2026-004' ? ['L-2026-004', '5000', '1990-12-02', '2004-08-10', '0', '0', '0', '0'] : r));
    queue({ ResultSet: { Rows: [header, ...asRows(bad)] } });
    await expect(analytics({ build: 'weather-normals' })).rejects.toThrow('weather normals DQ failed: L-2026-004: days 5000 ≠ 10988; L-2026-004: period 1990-12-02..2004-08-10');
    expect(s3m.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
    expect(am.commandCalls(StartQueryExecutionCommand)).toHaveLength(1);
  });

  test('read-back check failure → throws', async () => {
    queue({ ResultSet: { Rows: [header, ...asRows(dqOk)] } }, { ResultSet: { Rows: [header] } }, ...pages(tableRows.map((r) => [r[0]!, r[1]!, r[2]!, '29'])));
    await expect(analytics({ build: 'weather-normals' })).rejects.toThrow('weather normals check failed: years ≠ 30 in 2920 rows');
  });

  test('open-meteo not enabled → throws before any query', async () => {
    process.env.ENABLED_SOURCES = 'cbc-fx';
    await expect(analytics({ build: 'weather-normals' })).rejects.toThrow('source open-meteo disabled');
    expect(am.commandCalls(StartQueryExecutionCommand)).toHaveLength(0);
  });
});
