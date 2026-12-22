import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { CloudFormationCustomResourceEvent, EventBridgeEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import type { ProductMetaItem } from '../../ordering/src/lib/model';
import type { LotItem, RoastItem } from '../../ordering/src/lib/trace-model';
import type { TraceRepo } from '../../ordering/src/lib/trace-repo';
import { buildProjection, projectionKey, PROJECTION_CACHE_CONTROL } from '../src/projection';
import { handler as projector, setClientsForTesting } from '../src/projector';
import type { VoyageReader } from '../src/voyage-repo';
import { handler as sitePublisher, setClientForTesting as setSiteClient, SITE_FILES } from '../src/site-publisher';

const TOKEN = 'AbCdEfGhIjKlMnOpQrSt_-';
const ROAST_ID = `r_${'3'.repeat(26)}`;
const NOW = new Date('2026-11-19T02:00:00Z');
const NONE = { kind: 'none' } as const;

const lot: LotItem = {
  pk: 'LOT#L-2026-001', sk: 'META', entity: 'Lot', lot_id: 'L-2026-001', producer_display_name: 'Fictional Farm',
  origin_country: 'ET', region: 'Yirgacheffe', altitude_m: 2000, variety: 'Ethiopian landrace', process: 'washed',
  cup_score: 87.5, harvest: '2025/26', updated_at: 'x',
};
const product = { id: 'p-0001', name: 'Highland Washed Lot 1', name_zh: '高地水洗一號', lot_id: 'L-2026-001', price_per_kg: 1450 } as unknown as ProductMetaItem;
const roast = (extra: Partial<RoastItem> = {}): RoastItem => ({
  pk: `ROAST#${ROAST_ID}`, sk: 'META', entity: 'RoastBatch', roast_id: ROAST_ID, product_id: 'p-0001', lot_id: 'L-2026-001',
  roast_date: '2026-11-18', roast_level: 'light', kg: 12, status: 'ROASTED', request_hash: 'secret-hash',
  created_by: 'staff-sub-secret', created_at: 'x', qr_token: TOKEN, ...extra,
});

describe('buildProjection (allow-list, RSK-019)', () => {
  test('publishes only allow-listed fields under v1/<token>.json', () => {
    const r = buildProjection(roast(), lot, product, NONE, NOW);
    expect(r).toMatchObject({ kind: 'publish', key: `v1/${TOKEN}.json` });
    if (r.kind !== 'publish') throw new Error('expected publish');
    expect(r.body).toEqual({
      schema: 2,
      product: { name: 'Highland Washed Lot 1', name_zh: '高地水洗一號' },
      lot: { producer_display_name: 'Fictional Farm', origin_country: 'ET', region: 'Yirgacheffe', altitude_m: 2000, variety: 'Ethiopian landrace', process: 'washed', cup_score: 87.5, harvest: '2025/26' },
      roast: { roast_date: '2026-11-18', roast_level: 'light' },
      recall: undefined,
      voyage: { kind: 'none' },
      attributions: [],
      demo: false,
      generated_at: NOW.toISOString(),
    });
    // 反向：內部欄位、鍵、價格、批次 ID、token 本身都不在內容裡 / Negative: no internal fields.
    const json = JSON.stringify(r.body);
    for (const f of ['staff-sub-secret', 'secret-hash', 'created_by', 'ROAST#', 'LOT#', ROAST_ID, TOKEN, 'price', '1450', '"kg"', 'tenant', 'pk']) {
      expect(json).not.toContain(f);
    }
  });
  test('recall notice and demo flag are projected', () => {
    const r = buildProjection(roast({ recall: { at: '2026-11-19T01:00:00Z', notice: 'Please stop using this batch.', by: 'staff-sub-secret' }, synthetic: true }), lot, product, NONE, NOW);
    if (r.kind !== 'publish') throw new Error('expected publish');
    expect(r.body.recall).toEqual({ at: '2026-11-19T01:00:00Z', notice: 'Please stop using this batch.' });
    expect(r.body.demo).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain('staff-sub-secret');
  });
  test.each([
    ['not roasted', roast({ status: 'SCHEDULED', qr_token: undefined }), 'not_roasted'],
    ['no token', roast({ qr_token: undefined }), 'no_token'],
    ['lot mismatch', roast({ lot_id: 'L-2026-002' }), 'lot_mismatch'],
  ])('skips when %s', (_n, r, reason) => {
    expect(buildProjection(r, lot, product, NONE, NOW)).toEqual({ kind: 'skip', reason });
  });
});

describe('projector handler', () => {
  const s3 = mockClient(S3Client);
  const fakeRepo = (r: RoastItem | undefined) =>
    ({ getRoast: jest.fn(async () => r), getLot: jest.fn(async () => lot), getProduct: jest.fn(async () => product) }) as unknown as TraceRepo;
  const voyages = { voyageFor: jest.fn(async () => NONE) } as unknown as VoyageReader & { voyageFor: jest.Mock };
  const event = (detail: unknown) => ({ 'detail-type': 'RoastBatchRoasted', detail }) as unknown as EventBridgeEvent<string, unknown>;

  beforeEach(() => {
    s3.reset();
    voyages.voyageFor.mockClear();
    process.env.TABLE_NAME = 'tbl';
    process.env.BUCKET_NAME = 'bucket';
  });
  afterAll(() => setClientsForTesting(undefined, undefined));

  test('writes the projection with JSON content type and a 5-minute Cache-Control', async () => {
    const repo = fakeRepo(roast());
    setClientsForTesting(repo, s3 as unknown as S3Client, voyages);
    await expect(projector(event({ roast_id: ROAST_ID, event_id: 'e1' }))).resolves.toEqual({ outcome: 'published' });
    expect(repo.getRoast).toHaveBeenCalledWith(ROAST_ID, true); // 強一致讀取 / strongly consistent
    const put = s3.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(put).toMatchObject({ Bucket: 'bucket', Key: projectionKey(TOKEN), ContentType: 'application/json; charset=utf-8', CacheControl: PROJECTION_CACHE_CONTROL });
    expect(PROJECTION_CACHE_CONTROL).toBe('public, max-age=300');
  });
  test('roast batch already deleted (Dev smoke cleanup) → skipped, nothing written', async () => {
    setClientsForTesting(fakeRepo(undefined), s3 as unknown as S3Client, voyages);
    await expect(projector(event({ roast_id: ROAST_ID }))).resolves.toEqual({ outcome: 'skipped' });
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
  test('missing lot or product → throws (EventBridge retries, then the DLQ alarm)', async () => {
    const repo = { getRoast: jest.fn(async () => roast()), getLot: jest.fn(async () => undefined), getProduct: jest.fn(async () => product) } as unknown as TraceRepo;
    setClientsForTesting(repo, s3 as unknown as S3Client, voyages);
    await expect(projector(event({ roast_id: ROAST_ID }))).rejects.toThrow('Lot or product not found');
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
  test('malformed detail → ignored without touching S3', async () => {
    setClientsForTesting(fakeRepo(roast()), s3 as unknown as S3Client, voyages);
    await expect(projector(event({ roast_id: '../../index' }))).resolves.toEqual({ outcome: 'ignored' });
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
  test('not yet roasted → skipped, nothing written', async () => {
    setClientsForTesting(fakeRepo(roast({ status: 'SCHEDULED', qr_token: undefined })), s3 as unknown as S3Client, voyages);
    await expect(projector(event({ roast_id: ROAST_ID }))).resolves.toEqual({ outcome: 'skipped' });
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
});

describe('projector handler — voyage (P2c)', () => {
  const s3 = mockClient(S3Client);
  const repo = { getRoast: jest.fn(), getLot: jest.fn(async () => lot), getProduct: jest.fn(async () => product) };
  const sea = {
    kind: 'sea', demo: true, pol: { code: 'DJJIB', name: 'Djibouti', country: 'DJ' }, pod: { code: 'TWKEL', name: 'Keelung', country: 'TW' },
    vessel_name: 'Demo Heron', departed_on: '2026-11-25', arrived_on: '2026-11-26', track: [[43.13, 11.6], [121.74, 25.15]],
  } as const;
  const event = { 'detail-type': 'RoastBatchRoasted', detail: { roast_id: ROAST_ID } } as unknown as EventBridgeEvent<string, unknown>;
  beforeEach(() => {
    s3.reset();
    process.env.TABLE_NAME = 'tbl';
    process.env.BUCKET_NAME = 'bucket';
  });
  afterAll(() => setClientsForTesting(undefined, undefined));

  test('asks for the lot, roast date and synthetic flag, and publishes the voyage with attributions', async () => {
    repo.getRoast.mockResolvedValue(roast({ synthetic: true }));
    const voyageFor = jest.fn(async () => sea);
    setClientsForTesting(repo as unknown as TraceRepo, s3 as unknown as S3Client, { voyageFor } as unknown as VoyageReader);
    await expect(projector(event)).resolves.toEqual({ outcome: 'published' });
    expect(voyageFor).toHaveBeenCalledWith({ lotId: 'L-2026-001', roastDate: '2026-11-18', synthetic: true });
    const body = JSON.parse(String(s3.commandCalls(PutObjectCommand)[0]!.args[0].input.Body));
    expect(body.schema).toBe(2);
    expect(body.voyage).toEqual(sea);
    expect(body.attributions.map((a: { source: string }) => a.source)).toEqual(['UN/LOCODE', 'World Port Index (Pub. 150)']);
  });
  test('a batch that will not be published never reads shipment data', async () => {
    repo.getRoast.mockResolvedValue(roast({ status: 'SCHEDULED', qr_token: undefined }));
    const voyageFor = jest.fn(async () => sea);
    setClientsForTesting(repo as unknown as TraceRepo, s3 as unknown as S3Client, { voyageFor } as unknown as VoyageReader);
    await expect(projector(event)).resolves.toEqual({ outcome: 'skipped' });
    expect(voyageFor).not.toHaveBeenCalled();
  });
  test('shipment data inconsistent → throws (retries, then the projector DLQ alarm); nothing written', async () => {
    repo.getRoast.mockResolvedValue(roast());
    const voyageFor = jest.fn(async () => { throw new Error('Shipment META missing or invalid for an arrived edge'); });
    setClientsForTesting(repo as unknown as TraceRepo, s3 as unknown as S3Client, { voyageFor } as unknown as VoyageReader);
    await expect(projector(event)).rejects.toThrow('Shipment META missing');
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
});

describe('site publisher', () => {
  const s3 = mockClient(S3Client);
  const cfn = (type: 'Create' | 'Update' | 'Delete', files: Array<{ Key: string; Body: string }>) =>
    ({ RequestType: type, LogicalResourceId: 'Site', PhysicalResourceId: 'trace-site-Site', ResourceProperties: { ServiceToken: 'x', BucketName: 'bucket', Files: files } }) as unknown as CloudFormationCustomResourceEvent;
  beforeEach(() => {
    s3.reset();
    setSiteClient(s3 as unknown as S3Client);
  });
  afterAll(() => setSiteClient(undefined));

  test('writes each file with its content type', async () => {
    await sitePublisher(cfn('Create', [{ Key: 'index.html', Body: Buffer.from('<p>x</p>').toString('base64') }]));
    const put = s3.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(put).toMatchObject({ Bucket: 'bucket', Key: 'index.html', ContentType: 'text/html; charset=utf-8', CacheControl: 'public, max-age=300' });
    expect(Buffer.from(put.Body as Buffer).toString()).toBe('<p>x</p>');
  });
  test('rejects keys outside the site (cannot overwrite v1/ projections)', async () => {
    await expect(sitePublisher(cfn('Update', [{ Key: `v1/${TOKEN}.json`, Body: '' }]))).rejects.toThrow();
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
  test('Delete leaves the bucket alone', async () => {
    await expect(sitePublisher(cfn('Delete', []))).resolves.toEqual({ PhysicalResourceId: 'trace-site-Site' });
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
  });
});

describe('static site files', () => {
  const SAMPLES = ['sample-ethiopia', 'sample-colombia', 'sample-taiwan'];
  const dir = path.join(__dirname, '..', 'site');
  const read = (f: string) => readFileSync(path.join(dir, f), 'utf8');

  test('every published file exists', () => {
    for (const f of Object.keys(SITE_FILES)) expect(read(f).length).toBeGreaterThan(0);
  });
  test('the page script never uses innerHTML/eval and calls only its own origin', () => {
    // SVG 命名空間是識別字串、不會發出請求：只放行這一個完全相同的字串 / Only the exact SVG namespace is exempt.
    const SVG_NS = "'http://www.w3.org/2000/svg'";
    expect(read('app.js').split(SVG_NS)).toHaveLength(2);
    const js = read('app.js').replace(SVG_NS, '');
    for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'http://', 'https://']) {
      expect(js).not.toContain(bad);
    }
    expect(js).toContain("fetch('/v1/' + token + '.json'");
    expect(js).toContain('/^[A-Za-z0-9_-]{22}$/'); // 與 QrTokenSchema 相同 / same as QrTokenSchema
  });
  test('index.html has a strict CSP, no inline script or style, and no external resources', () => {
    const html = read('index.html');
    expect(html).toContain("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'");
    expect(html).not.toMatch(/<script>(?!<\/script>)/);
    expect(html).not.toMatch(/style=|onclick=|https?:\/\//);
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
  });
  test('voyage (P2c): schema 1 and 2 accepted, SVG built with createElementNS, no style attributes, text via textContent', () => {
    const js = read('app.js');
    expect(js).toContain('json.schema === 1 || (json.schema === 2 && json.voyage)');
    expect(js).toContain('document.createElementNS(SVG_NS');
    for (const bad of ["setAttribute('style'", '.style.', 'setAttribute("style"', 'xlink', '<svg', 'href']) expect(js).not.toContain(bad);
    for (const k of ['voyageDomestic', 'voyageNone', 'voyageDemo', 'departedOn', 'arrivedOn']) expect(js.split(k + ':').length).toBe(3); // zh + en
    const html = read('index.html');
    for (const id of ['voyage', 'voyage-demo', 'voyage-note', 'voyage-facts', 'voyage-map', 'voyage-sources']) expect(html).toContain(`id="${id}"`);
  });
  test('home page (UI-0): shown only without a token; the sample is a fixed file; other hashes keep the same message', () => {
    const js = read('app.js');
    expect(js).toContain("if (token === '') { state = 'home'; render(); return; }");
    expect(js).toContain("if (!sample && !TOKEN.test(token)) { state = 'notFound'; render(); return; }");
    const html = read('index.html');
    expect(html).toMatch(/id="home"[^>]* hidden/);
    // 首頁連結、JS 白名單、發布清單三者一致 / Links, the JS allow-list and the published files agree.
    const names = [...html.matchAll(/href="#(sample-[a-z]+)"/g)].map((m) => m[1]!);
    expect(names).toEqual(SAMPLES);
    expect(js).toContain(`var SAMPLES = ['${SAMPLES.join("', '")}'];`);
    for (const n of names) expect(Object.keys(SITE_FILES)).toContain(`${n}.json`);
    // 每個 data-i18n 都有中、英文 / Every data-i18n key has zh and en text.
    for (const [, k] of html.matchAll(/data-i18n="([^"]+)"/g)) expect(js.split(new RegExp(`\\b${k}: '`)).length).toBe(3);
  });
  test.each(SAMPLES)('%s.json has exactly the public projection shape, is labelled demo, and carries no internal fields', (n) => {
    const demo = JSON.parse(read(`${n}.json`));
    const r = buildProjection(roast({ synthetic: true }), lot, product, demo.voyage, NOW);
    if (r.kind !== 'publish') throw new Error('expected publish');
    expect(Object.keys(demo).sort()).toEqual(Object.keys(JSON.parse(JSON.stringify(r.body))).sort());
    expect(Object.keys(demo.lot).sort()).toEqual(Object.keys(r.body.lot).sort());
    expect(demo.voyage).toEqual((r.body as { voyage: unknown }).voyage);
    expect(demo.attributions).toEqual(r.body.attributions);
    expect(demo.demo).toBe(true);
    for (const f of ['tenant', 'ROAST#', 'LOT#', 'L-2026', 'qr_token', 'price', '"kg"']) expect(read(`${n}.json`)).not.toContain(f);
  });
  test('samples cover both oceans and a domestic lot', () => {
    const v = SAMPLES.map((n) => JSON.parse(read(`${n}.json`)).voyage);
    expect(v.map((x) => x.kind)).toEqual(['sea', 'sea', 'domestic']);
    expect(v[0].pod.code).toBe('TWKEL');
    expect(v[1].pod.code).toBe('TWKHH');
  });
  test('land.json is a plain SVG path with its source, small enough for the custom resource payload', () => {
    const raw = read('land.json');
    const land = JSON.parse(raw);
    expect(land).toMatchObject({ source: 'Natural Earth 1:110m', license: 'public domain' });
    expect(land.d).toMatch(/^[Mlz0-9 -]+$/);
    expect(raw.length).toBeLessThan(60_000);
    // 台灣與歐亞大陸要在 0 度的那一份（不是平移 360 度之外）/ Every ring starts within one turn.
    for (const [, x] of land.d.matchAll(/M(-?\d+) /g)) expect(Math.abs(Number(x))).toBeLessThanOrEqual(3600);
    // 反向：沒有橫跨地圖的線段（跨 180° 的島嶼要先連續化）/ Negative: no segment spans the map.
    for (const ring of land.d.split('M').slice(1)) {
      const n = ring.split('l')[1].match(/-?\d+/g).map(Number);
      for (let i = 0; i < n.length; i += 2) expect(Math.abs(n[i])).toBeLessThan(1800);
    }
  });
  test('robots.txt disallows everything (token pages are not for indexing)', () => {
    expect(read('robots.txt')).toBe('User-agent: *\nDisallow: /\n');
  });
});
