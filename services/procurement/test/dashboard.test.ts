import { AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand } from '@aws-sdk/client-athena';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import {
  buildDashboard,
  coffeeBlock,
  fromScaled,
  fxBlock,
  monthlyMovingAverage,
  movingAverage,
  toScaled,
  weatherBlock,
} from '../src/dashboard/build';
import { Point, SERVING_KEY } from '../src/dashboard/model';
import { coffeeSql, fxSql } from '../src/dashboard/sql';
import { AnalyticsSummary, handler, setDepsForTesting } from '../src/handlers/analytics';
import { SOURCES } from '../src/sources';

const NOW = new Date('2026-12-15T10:10:05Z');

/** 從 end 往回的營業日（週一到週五）/ Business days (Mon–Fri) ending at `end`, oldest first. */
function businessDays(end: string, count: number): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${end}T00:00:00Z`); out.length < count; t -= 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out.reverse();
}
/** 連續月份（月初日期）/ Consecutive months as first-of-month dates, oldest first. */
function months(endYm: string, count: number): string[] {
  const [y, m] = endYm.split('-').map(Number) as [number, number];
  return Array.from({ length: count }, (_, k) => {
    const i = y * 12 + (m - 1) - (count - 1 - k);
    return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`;
  });
}

describe('decimal helpers (no floats)', () => {
  test('round trip keeps four places; extra places round half up', () => {
    expect(fromScaled(toScaled('33.096'))).toBe('33.0960');
    expect(fromScaled(toScaled('33.0400'))).toBe('33.0400');
    expect(fromScaled(toScaled('237.12345'))).toBe('237.1235');
    expect(fromScaled(toScaled('0.00004'))).toBe('0.0000');
    expect(fromScaled(toScaled('7'))).toBe('7.0000');
  });
  test.each(['', 'N/A', '1e3', '33,1', ' 33.1'])('rejects %j', (v) => {
    expect(() => toScaled(v)).toThrow('not a decimal string');
  });
  test('moving average: full windows only, rounded half up (hand-calculated)', () => {
    const pts: Point[] = [['d1', '1'], ['d2', '2'], ['d3', '3'], ['d4', '4']];
    expect(movingAverage(pts, 3)).toEqual([['d3', '2.0000'], ['d4', '3.0000']]);
    // (0.0001 + 0.0001 + 0) / 3 = 0.0000667 → 0.0001；(1 + 1 + 1.0001) / 3 = 1.0000333 → 1.0000
    expect(movingAverage([['a', '0.0001'], ['b', '0.0001'], ['c', '0']], 3)).toEqual([['c', '0.0001']]);
    expect(movingAverage([['a', '1'], ['b', '1'], ['c', '1.0001']], 3)).toEqual([['c', '1.0000']]);
    expect(movingAverage([['a', '1']], 3)).toEqual([]);
  });
  test('monthly moving average skips windows that contain a gap', () => {
    const pts: Point[] = [['2026-01', '1'], ['2026-02', '2'], ['2026-04', '4'], ['2026-05', '5'], ['2026-06', '6']];
    expect(monthlyMovingAverage(pts, 3)).toEqual([['2026-06', '5.0000']]);
  });
});

describe('fx block', () => {
  // 425 天的營業日：前段給移動平均，視窗 365 天 / 425 days of business days: lead-in plus a 365-day window.
  const days = businessDays('2026-12-15', 304);
  const rows: Point[] = days.map((d, i) => [d, i === days.length - 1 ? '34.0000' : '31.0000']);

  test('latest, 365-day window, 30-day MA (hand-calculated: (29 × 31 + 34) / 30 = 31.1)', () => {
    const b = fxBlock(rows);
    expect(b.status).toBe('ok');
    expect(b.latest).toEqual({ obs_date: '2026-12-15', ntd_per_usd: '34.0000' });
    expect(b.daily![0]![0] >= '2025-12-16').toBe(true); // 含最新一天共 365 天 / 365 days incl. the latest
    expect(b.daily!.at(-1)).toEqual(['2026-12-15', '34.0000']);
    expect(b.ma30!.at(-1)).toEqual(['2026-12-15', '31.1000']);
    expect(b.ma30!.at(-2)).toEqual([days.at(-2), '31.0000']);
    // 前段足夠 → 視窗內每一天都有移動平均 / Enough lead-in → every day in the window has an MA point.
    expect(b.ma30!.length).toBe(b.daily!.length);
    expect(b.attribution).toBe(SOURCES['cbc-fx'].attribution);
  });
  test('rows arrive in any order; values are normalised to four places', () => {
    const b = fxBlock([['2026-12-15', '33.04'], ['2026-12-12', '33.096']]);
    expect(b.daily).toEqual([['2026-12-12', '33.0960'], ['2026-12-15', '33.0400']]);
    expect(b.ma30).toEqual([]); // 不足 30 筆不輸出 / fewer than 30 rows → no MA
  });
  test('no rows → no_data, still attributed', () => {
    expect(fxBlock([])).toEqual({ status: 'no_data', attribution: SOURCES['cbc-fx'].attribution });
    expect(fxBlock(undefined).status).toBe('no_data');
  });
  test('a non-decimal value from the query fails loudly (DLQ), not silently', () => {
    expect(() => fxBlock([['2026-12-15', 'NaN']])).toThrow('not a decimal string');
  });
});

describe('coffee price block', () => {
  const ms = months('2026-11', 47);
  const rows = [
    ...ms.map((m, i) => ['PCOFFOTM', m, String(200 + i)] as const),
    ...ms.map((m) => ['PCOFFROB', m, '150.5'] as const),
  ];
  test('Prod before IMF confirmation: source_not_enabled, no series at all (D2)', () => {
    const b = coffeeBlock(rows, false);
    expect(b).toEqual({ status: 'source_not_enabled', unit: 'US cents per pound', attribution: SOURCES['imf-pcps'].attribution });
    expect('series' in b).toBe(false);
  });
  test('36 months + 12-month MA per series; months as YYYY-MM', () => {
    const b = coffeeBlock(rows, true);
    expect(b.status).toBe('ok');
    const a = b.series!.arabica;
    expect(a.code).toBe('PCOFFOTM');
    expect(a.monthly).toHaveLength(36);
    expect(a.monthly[0]![0]).toBe('2023-12');
    expect(a.latest).toEqual({ month: '2026-11', usc_per_lb: '246.0000' });
    // 最後 12 個月 235…246 的平均 = 240.5 / mean of 235…246
    expect(a.ma12.at(-1)).toEqual(['2026-11', '240.5000']);
    expect(a.ma12).toHaveLength(36);
    expect(b.series!.robusta.ma12.at(-1)).toEqual(['2026-11', '150.5000']);
  });
  test('enabled but no rows, or one series missing → no_data', () => {
    expect(coffeeBlock([], true).status).toBe('no_data');
    expect(coffeeBlock(rows.filter(([s]) => s === 'PCOFFOTM'), true).status).toBe('no_data');
  });
});

describe('weather block (A1: no baseline yet)', () => {
  test('enabled → baseline_missing; disabled → source_not_enabled; attributed', () => {
    expect(weatherBlock(true)).toEqual({ status: 'baseline_missing', baseline: '1991-2020', attribution: SOURCES['open-meteo'].attribution });
    expect(weatherBlock(false).status).toBe('source_not_enabled');
  });
});

describe('dashboard JSON', () => {
  const fxRows: Point[] = businessDays('2026-12-15', 40).map((d) => [d, '33.0400']);
  test('Prod config: coffee not enabled, snapshot null; nothing but the allow-listed blocks', () => {
    const d = buildDashboard({ env: 'prod', generatedAt: NOW, enabled: ['cbc-fx', 'open-meteo'], snapshots: { 'cbc-fx': '2026-12-15', 'open-meteo': '2026-12-15' }, fxRows });
    expect(Object.keys(d).sort()).toEqual(['coffee_price', 'env', 'fx', 'generated_at', 'schema', 'sources', 'weather_anomaly']);
    expect(d).toMatchObject({ schema: 1, env: 'prod', generated_at: '2026-12-15T10:10:05.000Z' });
    expect(d.coffee_price.status).toBe('source_not_enabled');
    expect(d.sources).toEqual({ fx_snapshot: '2026-12-15', coffee_snapshot: null, weather_snapshot: '2026-12-15' });
  });
  test('no tenant, order or shipment identifiers anywhere (RSK-019)', () => {
    const d = JSON.stringify(buildDashboard({ env: 'dev', generatedAt: NOW, enabled: ['cbc-fx', 'open-meteo', 'imf-pcps'], snapshots: {}, fxRows }));
    for (const s of ['TENANT#', 'ORDER#', 'sh_', 'BLDEMO', 'DMQU', 'SIMV-', '@']) expect(d).not.toContain(s);
  });
});

describe('dashboard SQL', () => {
  test('each query reads one partition of its own table; lead-in for the moving averages', () => {
    const f = fxSql('2026-12-15');
    expect(f).toContain('FROM brewline_curated.fx_usd_twd_daily');
    expect(f.match(/snapshot = '2026-12-15'/g)).toHaveLength(2);
    expect(f).toContain("date_add('day', -425,");
    expect(f).toContain('CAST(ntd_per_usd AS varchar)');
    const c = coffeeSql('2026-12-15');
    expect(c).toContain('FROM brewline_curated.coffee_price_monthly');
    expect(c).toContain("date_add('month', -47,");
    expect(c).toContain('CAST(CAST(usc_per_lb AS decimal(12,4)) AS varchar)'); // 不印成科學記號 / no scientific notation
  });
  test.each(["2026-12-15' OR '1'='1", '2026-12', ''])('rejects snapshot %j', (s) => {
    expect(() => fxSql(s)).toThrow('invalid snapshot date');
    expect(() => coffeeSql(s)).toThrow('invalid snapshot date');
  });
});

describe('analytics handler', () => {
  const s3m = mockClient(S3Client);
  const am = mockClient(AthenaClient);
  const ebm = mockClient(EventBridgeClient);
  // A3：老化不在這組測試的範圍（aging.test.ts）→ 沒有任何抵達 / No arrivals here; aging has its own tests.
  const noArrivals = { lastArrival: async () => undefined };
  const header = { Data: [{ VarCharValue: 'h1' }, { VarCharValue: 'h2' }] };
  const row = (...v: string[]) => ({ Data: v.map((x) => ({ VarCharValue: x })) });
  beforeEach(() => {
    s3m.reset();
    am.reset();
    ebm.reset();
    s3m.on(PutObjectCommand).resolves({});
    s3m.on(GetObjectCommand).rejects(new NoSuchKey({ message: 'none', $metadata: {} }));
    s3m.on(ListObjectsV2Command).callsFake((i: { Prefix: string }) => ({ CommonPrefixes: [{ Prefix: `${i.Prefix}snapshot=2026-12-14/` }, { Prefix: `${i.Prefix}snapshot=2026-12-15/` }] }));
    am.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q1' });
    am.on(GetQueryExecutionCommand).resolvesOnce({ QueryExecution: { Status: { State: 'RUNNING' } } }).resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    process.env.LAKE_BUCKET = 'lake';
    process.env.WORKGROUP = 'brewline-dev-analytics';
    process.env.ENV_NAME = 'dev';
    process.env.ENABLED_SOURCES = 'cbc-fx,open-meteo,imf-pcps';
    process.env.EVENT_BUS_NAME = 'brewline-dev';
    process.env.AGING_THRESHOLD_MONTHS = '6';
    process.env.ALLOW_TEST_HOOKS = 'false';
    setDepsForTesting({ s3: new S3Client({}), athena: new AthenaClient({}), eb: new EventBridgeClient({}), arrivals: noArrivals, now: () => NOW, pollMs: 0 });
  });
  afterEach(() => setDepsForTesting(undefined));

  test('Dev: latest snapshots → three queries (fx, coffee, weather) in the workgroup → one PutObject to the fixed key, no SSE headers', async () => {
    am.on(GetQueryResultsCommand)
      .resolvesOnce({ ResultSet: { Rows: [header, row('2026-12-12', '33.0960'), row('2026-12-15', '33.0400')] } })
      .resolvesOnce({ ResultSet: { Rows: [header, row('PCOFFOTM', '2026-11-01', '300.1'), row('PCOFFROB', '2026-11-01', '200.2')] } })
      // A4：基準表還沒有檔案 → normal 是 null / Normals table still empty → null normals.
      .resolvesOnce({ ResultSet: { Rows: [header, { Data: [{ VarCharValue: 'L-2026-001' }, { VarCharValue: '2026-12-10' }, { VarCharValue: '30' }, { VarCharValue: '12.4000' }, {}] }] } });
    const out = await handler({ build: 'dashboard' });
    expect(out).toMatchObject({ outcome: 'dashboard', fx: 'ok', coffee_price: 'ok', weather_anomaly: 'baseline_missing', fx_rows: 2, coffee_rows: 2, weather_rows: 1 });
    expect(out).toMatchObject({ green_lots: 8, green_aging: 0, green_notified: 0 });
    expect(ebm.commandCalls(PutEventsCommand)).toHaveLength(0);
    const qs = am.commandCalls(StartQueryExecutionCommand).map((c) => c.args[0].input);
    expect(qs).toHaveLength(3);
    expect(qs.every((q) => q.WorkGroup === 'brewline-dev-analytics' && q.QueryString!.includes("snapshot = '2026-12-15'"))).toBe(true);
    const puts = s3m.commandCalls(PutObjectCommand);
    expect(puts).toHaveLength(1);
    const p = puts[0]!.args[0].input;
    expect(p).toMatchObject({ Bucket: 'lake', Key: SERVING_KEY, ContentType: 'application/json; charset=utf-8' });
    expect(p.ServerSideEncryption).toBeUndefined();
    expect(p.SSEKMSKeyId).toBeUndefined();
    const body = JSON.parse(p.Body as string);
    expect(body.fx.latest).toEqual({ obs_date: '2026-12-15', ntd_per_usd: '33.0400' });
    expect(body.coffee_price.series.arabica.latest).toEqual({ month: '2026-11', usc_per_lb: '300.1000' });
    expect(body.sources).toEqual({ fx_snapshot: '2026-12-15', coffee_snapshot: '2026-12-15', weather_snapshot: '2026-12-15' });
  });

  test('Prod (IMF not enabled): no coffee query, no IMF listing; block says source_not_enabled', async () => {
    process.env.ENABLED_SOURCES = 'cbc-fx,open-meteo';
    process.env.ENV_NAME = 'prod';
    am.on(GetQueryResultsCommand).resolves({ ResultSet: { Rows: [header, row('2026-12-15', '33.0400')] } });
    const out = (await handler({ build: 'dashboard' })) as AnalyticsSummary;
    expect(out.coffee_price).toBe('source_not_enabled');
    // fx＋weather，沒有咖啡 / fx and weather, no coffee query.
    const sqls = am.commandCalls(StartQueryExecutionCommand).map((c) => c.args[0].input.QueryString!);
    expect(sqls).toHaveLength(2);
    expect(sqls.some((q) => q.includes('coffee_price_monthly'))).toBe(false);
    const listed = s3m.commandCalls(ListObjectsV2Command).map((c) => c.args[0].input.Prefix);
    expect(listed).not.toContain('curated/coffee_price_monthly/');
  });

  test('result paging: the header is dropped only on the first page', async () => {
    process.env.ENABLED_SOURCES = 'cbc-fx';
    am.on(GetQueryResultsCommand)
      .resolvesOnce({ ResultSet: { Rows: [header, row('2026-12-12', '33.0960')] }, NextToken: 't2' })
      .resolvesOnce({ ResultSet: { Rows: [row('2026-12-15', '33.0400')] } });
    expect(((await handler({ build: 'dashboard' })) as AnalyticsSummary).fx_rows).toBe(2);
    expect(am.commandCalls(GetQueryResultsCommand)[1]!.args[0].input.NextToken).toBe('t2');
  });

  test('no snapshot yet → no Athena query, blocks no_data, still writes the file', async () => {
    s3m.on(ListObjectsV2Command).resolves({});
    const out = await handler({ build: 'dashboard' });
    expect(out).toMatchObject({ fx: 'no_data', coffee_price: 'no_data' });
    expect(am.commandCalls(StartQueryExecutionCommand)).toHaveLength(0);
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  test('Athena failure → throws (DLQ) and writes nothing (yesterday’s file stays)', async () => {
    am.on(GetQueryExecutionCommand).resolves({ QueryExecution: { Status: { State: 'FAILED', StateChangeReason: 'x' } } });
    await expect(handler({ build: 'dashboard' })).rejects.toThrow('Athena query FAILED');
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  test.each([[{}], [{ build: 'weather-normals', now: '2027-01-01T00:00:00Z' }], [{ build: 'normals' }], [{ build: 'dashboard', now: 'tomorrow' }], [{ build: 'dashboard', x: 1 }], [{ source: 'cbc-fx' }]])(
    'unsupported payload %j → throws before any I/O',
    async (ev) => {
      await expect(handler(ev)).rejects.toThrow('unsupported event');
      expect(s3m.commandCalls(ListObjectsV2Command)).toHaveLength(0);
    },
  );

  test('ENABLED_SOURCES with an unknown source → throws', async () => {
    process.env.ENABLED_SOURCES = 'cbc-fx,fred';
    await expect(handler({ build: 'dashboard' })).rejects.toThrow('unknown source in ENABLED_SOURCES: fred');
  });
});
