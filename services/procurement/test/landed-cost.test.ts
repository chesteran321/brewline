import { GetObjectCommand, NoSuchKey, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { buildDashboard } from '../src/dashboard/build';
import { SERVING_KEY } from '../src/dashboard/model';
import { handler as dashboardApi, setS3ForTesting as setDashS3 } from '../src/handlers/dashboard-api';
import { handler as landedApi, setS3ForTesting as setLandedS3 } from '../src/handlers/landed-cost-api';
import { LandedCostRequestSchema, calculate, centsToDollars, format, parse, resolveInputs } from '../src/landed-cost';
import { SOURCES } from '../src/sources';

/**
 * 預期值由 Python `decimal`（ROUND_HALF_UP）獨立算出，不是由本模組產生（規格 §3.3）。
 * Expected values were computed independently with Python's decimal module.
 */
const CASES = [
  {
    name: 'spec §3.3 (hypothetical duty 0.10)',
    in: { fobUsdPerLb: '3.00', freightUsdPerKg: '1.20', insuranceRate: '0.003', importDutyRate: '0.10', usdTwdRate: '31.5' },
    out: { twd: '271.44', fob: '6.6139', ins: '0.0198', cif: '7.8337', duty: '0.7834', total: '8.6171' },
  },
  {
    name: 'no freight, no insurance, no duty',
    in: { fobUsdPerLb: '3', freightUsdPerKg: '0', insuranceRate: '0', importDutyRate: '0', usdTwdRate: '31.5' },
    out: { twd: '208.34', fob: '6.6139', ins: '0.0000', cif: '6.6139', duty: '0.0000', total: '6.6139' },
  },
  {
    name: 'IMF 319.7129 ¢/lb + 0.50 premium at 33.1180',
    in: { fobUsdPerLb: '3.697129', freightUsdPerKg: '1.20', insuranceRate: '0.003', importDutyRate: '0.10', usdTwdRate: '33.1180' },
    out: { twd: '341.54', fob: '8.1508', ins: '0.0245', cif: '9.3752', duty: '0.9375', total: '10.3127' },
  },
  {
    name: 'odd decimals everywhere',
    in: { fobUsdPerLb: '2.4567', freightUsdPerKg: '0.85', insuranceRate: '0.0025', importDutyRate: '0.035', usdTwdRate: '32.4567' },
    out: { twd: '210.95', fob: '5.4161', ins: '0.0135', cif: '6.2796', duty: '0.2198', total: '6.4994' },
  },
];

describe('landed cost: fixed-point maths (PRC-F-004, error < 0.1 % — in fact exact)', () => {
  test.each(CASES)('$name', ({ in: i, out }) => {
    const r = calculate(i);
    expect(r.landed_cost_twd_per_kg).toBe(out.twd);
    expect(r.breakdown).toEqual({
      fob_usd_per_kg: out.fob,
      freight_usd_per_kg: format(parse(i.freightUsdPerKg), 4),
      insurance_usd_per_kg: out.ins,
      cif_usd_per_kg: out.cif,
      import_duty_usd_per_kg: out.duty,
      total_usd_per_kg: out.total,
    });
  });
  test('rounding is half up at the last place; cents convert exactly', () => {
    expect(format(parse('0.005'), 2)).toBe('0.01');
    expect(format(parse('0.0049999'), 2)).toBe('0.00');
    expect(format(parse('208.336590'), 2)).toBe('208.34');
    expect(centsToDollars('319.7129')).toBe('3.197129');
    expect(centsToDollars('100')).toBe('1');
    expect(centsToDollars('1000.5')).toBe('10.005');
  });
});

describe('landed cost: request schema (decimal strings only)', () => {
  const ok = { fob: { usd_per_lb: '3.00' }, freight_usd_per_kg: '1.2', import_duty_rate: '0.1' };
  test('minimal explicit request is valid', () => {
    expect(LandedCostRequestSchema.safeParse(ok).success).toBe(true);
    expect(LandedCostRequestSchema.safeParse({ ...ok, fob: { series: 'robusta' } }).success).toBe(true);
  });
  test.each([
    ['missing freight', { fob: ok.fob, import_duty_rate: '0.1' }],
    ['missing duty', { fob: ok.fob, freight_usd_per_kg: '1.2' }],
    ['number instead of string', { ...ok, freight_usd_per_kg: 1.2 }],
    ['negative', { ...ok, freight_usd_per_kg: '-1' }],
    ['exponent', { ...ok, import_duty_rate: '1e-1' }],
    ['too many places', { ...ok, import_duty_rate: '0.123456789' }],
    ['extra field', { ...ok, tenant_id: 't_1' }],
    ['unknown series', { ...ok, fob: { series: 'liberica' } }],
    ['both fob modes', { ...ok, fob: { series: 'arabica', usd_per_lb: '3' } }],
  ])('rejects: %s', (_n, body) => {
    expect(LandedCostRequestSchema.safeParse(body).success).toBe(false);
  });
});

const fxRows = [['2026-12-15', '33.1180']] as const;
const coffeeRows = [
  ['PCOFFOTM', '2026-11-01', '319.7129'],
  ['PCOFFROB', '2026-11-01', '150.5562'],
] as const;
const devDash = buildDashboard({ env: 'dev', generatedAt: new Date('2026-12-16T10:10:00Z'), enabled: ['cbc-fx', 'open-meteo', 'imf-pcps'], snapshots: {}, fxRows: [...fxRows], coffeeRows: [...coffeeRows] });
const prodDash = buildDashboard({ env: 'prod', generatedAt: new Date('2026-12-16T10:10:00Z'), enabled: ['cbc-fx', 'open-meteo'], snapshots: {}, fxRows: [...fxRows] });

describe('landed cost: resolving defaults from the dashboard', () => {
  const base = { freight_usd_per_kg: '1.20', import_duty_rate: '0.10' };
  test('series + default FX: IMF latest + premium, CBC latest, insurance default — with sources', () => {
    const r = resolveInputs({ ...base, fob: { series: 'arabica', premium_usd_per_lb: '0.50' } }, devDash);
    expect(r).toMatchObject({
      ok: true,
      inputs: { fobUsdPerLb: '3.69712900', usdTwdRate: '33.1180', insuranceRate: '0.003' },
      sources: { fob_usd_per_lb: 'imf_pcps PCOFFOTM 2026-11 + premium 0.50', usd_twd_rate: 'cbc_fx 2026-12-15', insurance_rate: 'default' },
    });
    if (r.ok) expect(calculate(r.inputs).landed_cost_twd_per_kg).toBe('341.54'); // = CASES[2]
  });
  test('Prod (IMF not enabled): series → 422 fob_required (D2); explicit FOB works with CBC FX', () => {
    expect(resolveInputs({ ...base, fob: { series: 'arabica' } }, prodDash)).toMatchObject({ ok: false, status: 422, code: 'fob_required' });
    expect(resolveInputs({ ...base, fob: { usd_per_lb: '3' } }, prodDash)).toMatchObject({ ok: true, sources: { usd_twd_rate: 'cbc_fx 2026-12-15' } });
  });
  test('no dashboard: defaults needed → 503; everything explicit → fine', () => {
    expect(resolveInputs({ ...base, fob: { series: 'arabica' } }, undefined)).toMatchObject({ ok: false, status: 503, code: 'data_unavailable' });
    expect(resolveInputs({ ...base, fob: { usd_per_lb: '3' } }, undefined)).toMatchObject({ ok: false, status: 503 });
    expect(resolveInputs({ ...base, fob: { usd_per_lb: '3' }, usd_twd_rate: '31.5' }, undefined).ok).toBe(true);
  });
  test.each([
    ['freight_usd_per_kg', { freight_usd_per_kg: '20.01' }],
    ['import_duty_rate', { import_duty_rate: '1.01' }],
    ['insurance_rate', { insurance_rate: '0.051' }],
    ['usd_twd_rate', { usd_twd_rate: '19.99' }],
    ['fob.usd_per_lb', { fob: { usd_per_lb: '0' } }],
    ['fob.premium_usd_per_lb', { fob: { series: 'arabica', premium_usd_per_lb: '20.5' } }],
  ])('out of range: %s → 400', (field, patch) => {
    const req = { ...base, fob: { usd_per_lb: '3' }, usd_twd_rate: '31.5', ...patch } as Parameters<typeof resolveInputs>[0];
    expect(resolveInputs(req, devDash)).toMatchObject({ ok: false, status: 400, code: 'out_of_range', field });
  });
  test('range edges are accepted', () => {
    const req = { fob: { usd_per_lb: '100' }, freight_usd_per_kg: '20', import_duty_rate: '1', insurance_rate: '0.05', usd_twd_rate: '50' };
    expect(resolveInputs(req, undefined).ok).toBe(true);
  });
});

function event(body: unknown, scope = 'brewline/admin'): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    body: body === undefined ? undefined : JSON.stringify(body),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims: { scope, sub: 'u1' }, scopes: scope.split(' ') } } },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

describe('staff API handlers (A2)', () => {
  const s3m = mockClient(S3Client);
  const serve = (d: unknown) => s3m.on(GetObjectCommand).resolves({ Body: { transformToString: async () => JSON.stringify(d) } } as never);
  beforeEach(() => {
    s3m.reset();
    process.env.LAKE_BUCKET = 'lake';
    setDashS3(new S3Client({}));
    setLandedS3(new S3Client({}));
  });

  test('GET dashboard: returns the file as is, reading only the serving key', async () => {
    serve(devDash);
    const r = await dashboardApi(event(undefined));
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body!)).toEqual(devDash);
    expect(s3m.commandCalls(GetObjectCommand)[0]!.args[0].input).toEqual({ Bucket: 'lake', Key: SERVING_KEY });
    expect(r.headers).toMatchObject({ 'cache-control': 'no-store' });
  });
  test('GET dashboard: file missing → 503 data_unavailable', async () => {
    s3m.on(GetObjectCommand).rejects(new NoSuchKey({ message: 'x', $metadata: {} }));
    const r = await dashboardApi(event(undefined));
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.body!).error.code).toBe('data_unavailable');
  });
  test('GET dashboard: access denied or a wrong schema is an error (500), never a silent fallback', async () => {
    s3m.on(GetObjectCommand).rejects(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    await expect(dashboardApi(event(undefined))).rejects.toThrow('denied');
    serve({ ...devDash, schema: 2 });
    await expect(dashboardApi(event(undefined))).rejects.toThrow('unexpected dashboard schema 2');
  });
  test('without the admin scope → 403 before any read (roastery and café included)', async () => {
    for (const scope of ['brewline/roastery', 'brewline/catalog.read brewline/orders.read', '']) {
      expect((await dashboardApi(event(undefined, scope))).statusCode).toBe(403);
      expect((await landedApi(event({}, scope))).statusCode).toBe(403);
    }
    expect(s3m.commandCalls(GetObjectCommand)).toHaveLength(0);
  });

  test('POST landed-cost: §3.3 case with explicit values → 271.44, no dashboard read', async () => {
    const r = await landedApi(event({ fob: { usd_per_lb: '3.00' }, freight_usd_per_kg: '1.20', import_duty_rate: '0.10', usd_twd_rate: '31.5' }));
    expect(r.statusCode).toBe(200);
    const b = JSON.parse(r.body!);
    expect(b.landed_cost_twd_per_kg).toBe('271.44');
    expect(b.inputs.insurance_rate).toEqual({ value: '0.003', source: 'default' });
    expect(b.notes[0]).toContain('Excludes business tax');
    expect(b.attributions).toEqual([]);
    expect(s3m.commandCalls(GetObjectCommand)).toHaveLength(0);
  });
  test('POST landed-cost: defaults from the dashboard are attributed', async () => {
    serve(devDash);
    const r = await landedApi(event({ fob: { series: 'arabica', premium_usd_per_lb: '0.50' }, freight_usd_per_kg: '1.20', import_duty_rate: '0.10' }));
    const b = JSON.parse(r.body!);
    expect(r.statusCode).toBe(200);
    expect(b.landed_cost_twd_per_kg).toBe('341.54');
    expect(b.attributions).toEqual([SOURCES['cbc-fx'].attribution, SOURCES['imf-pcps'].attribution]);
  });
  test('POST landed-cost: Prod dashboard + series → 422 fob_required', async () => {
    serve(prodDash);
    const r = await landedApi(event({ fob: { series: 'robusta' }, freight_usd_per_kg: '1', import_duty_rate: '0' }));
    expect(r.statusCode).toBe(422);
    expect(JSON.parse(r.body!).error.code).toBe('fob_required');
  });
  test.each([
    ['no body', undefined],
    ['missing freight', { fob: { usd_per_lb: '3' }, import_duty_rate: '0.1' }],
    ['number', { fob: { usd_per_lb: 3 }, freight_usd_per_kg: '1', import_duty_rate: '0.1' }],
  ])('POST landed-cost: %s → 400 before any read', async (_n, body) => {
    const r = await landedApi(event(body));
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body!).error.code).toBe('invalid_request');
    expect(s3m.commandCalls(GetObjectCommand)).toHaveLength(0);
  });
  test('POST landed-cost: oversize body → 400', async () => {
    const r = await landedApi(event({ fob: { usd_per_lb: '3' }, freight_usd_per_kg: '1', import_duty_rate: '0', pad: 'x'.repeat(5000) }));
    expect(r.statusCode).toBe(400);
  });
});
