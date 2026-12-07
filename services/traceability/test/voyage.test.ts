import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import type { TrackPoint } from '../../shipment/src/detector-core';
import { EDGE_ATTRIBUTES } from '../../shipment/src/edge-attributes';
import type { ShipmentEdge, ShipmentItem } from '../../shipment/src/model';
import portsJson from '../../shipment/seed/ports.json';
import { seeds } from '../../shipment/src/seeds';
import type { LotItem, RoastItem } from '../../ordering/src/lib/trace-model';
import type { ProductMetaItem } from '../../ordering/src/lib/model';
import { buildProjection } from '../src/projection';
import {
  MAX_PUBLIC_TRACK_POINTS,
  SEA_ATTRIBUTIONS,
  candidateEdges,
  cutoffFor,
  edgeSkUpperBound,
  hasSeaLeg,
  pickShipment,
  publicTrack,
  seaVoyage,
  taipeiDate,
} from '../src/voyage';
import { EDGE_PROJECTION, VoyageRepo } from '../src/voyage-repo';

// --- 測試資料：刻意放進所有「不可公開」的欄位 / Fixtures deliberately carry every non-public field ---
const id = (c: string) => `sh_${c.repeat(26)}`;
const ship = (c: string, extra: Partial<ShipmentItem> = {}): ShipmentItem => ({
  pk: `SHIP#${id(c)}`, sk: 'META', entity: 'Shipment', shipment_id: id(c), lot_id: 'L-2026-001', route_id: 'DJJIB-TWKEL',
  pol: 'DJJIB', pod: 'TWKEL', carrier_booking_reference: 'BLDEMOSECRET0001', carrier_voyage_number: 'D123E',
  vessel: { vessel_id: 'SIMV-15', vessel_name: 'Demo Heron' }, equipment: [{ equipment_reference: 'DMQU1234565', iso_equipment_code: '22G1' }],
  planned_departure: '2026-11-25T02:00:00Z', planned_arrival: '2026-12-10T02:00:00Z', eta: '2026-12-10T03:00:00Z',
  atd: '2026-11-25T02:30:00Z', ata: '2026-12-10T05:00:00Z', status: 'ARRIVED',
  tracking: { last_position_at: '2026-12-10T05:00:00Z' }, request_hash: 'secret-hash', version: 7,
  created_by: 'roastery:secret-sub', created_at: '2026-11-18T08:05:00Z', synthetic: true, ...extra,
});
const edge = (c: string, extra: Partial<ShipmentEdge> = {}): ShipmentEdge => ({
  pk: 'LOT#L-2026-001', sk: `SHIP#2026-11-${10 + c.charCodeAt(0) - 65}T02:00:00Z#${id(c)}`, entity: 'LotShipment', shipment_id: id(c),
  planned_departure: '2026-11-25T02:00:00Z', pol: 'DJJIB', pod: 'TWKEL', status: 'ARRIVED', synthetic: true, ...extra,
});

describe('cut-off and dates (F1, F2)', () => {
  test('roast date 00:00 Taipei = previous day 16:00Z', () => {
    expect(new Date(cutoffFor('2026-12-26')).toISOString()).toBe('2026-12-25T16:00:00.000Z');
    expect(edgeSkUpperBound(cutoffFor('2026-12-26'))).toBe('SHIP#2026-12-25T16:00:00Z');
    expect(() => cutoffFor('2026-13-40')).toThrow();
  });
  test('Taipei calendar date crosses at 16:00Z', () => {
    expect(taipeiDate('2026-12-25T15:59:59Z')).toBe('2026-12-25');
    expect(taipeiDate('2026-12-25T16:00:00Z')).toBe('2026-12-26');
    expect(taipeiDate('2026-12-25T16:00:00.000Z')).toBe('2026-12-26');
  });
  test('departures at or after the cut-off sort above the Query upper bound', () => {
    const hi = edgeSkUpperBound(cutoffFor('2026-12-26'));
    expect(`SHIP#2026-12-25T15:59:59Z#${id('A')}` < hi).toBe(true);
    expect(`SHIP#2026-12-25T16:00:00Z#${id('A')}` > hi).toBe(true);
    expect(`SHIP#2026-12-26T00:00:00Z#${id('A')}` > hi).toBe(true);
  });
});

describe('pickShipment (F1, F6)', () => {
  test('latest ata before the cut-off wins; boundary is exclusive', () => {
    const a = ship('A', { ata: '2026-12-25T15:59:59Z' });
    const b = ship('B', { ata: '2026-12-25T16:00:00Z' }); // 台北 12-26 00:00：不入選 / not before the cut-off
    const c = ship('C', { ata: '2026-12-20T00:00:00Z' });
    expect(pickShipment([c, b, a], '2026-12-26', true)?.shipment_id).toBe(id('A'));
  });
  test('a later departure that arrives earlier still loses to the latest ata', () => {
    const early = ship('A', { planned_departure: '2026-11-01T00:00:00Z', ata: '2026-12-21T00:00:00Z' });
    const late = ship('B', { planned_departure: '2026-11-20T00:00:00Z', ata: '2026-12-19T00:00:00Z' });
    expect(pickShipment([late, early], '2026-12-26', true)?.shipment_id).toBe(id('A'));
  });
  test('same ata → deterministic by shipment id', () => {
    const t = '2026-12-20T00:00:00Z';
    expect(pickShipment([ship('C', { ata: t }), ship('B', { ata: t })], '2026-12-26', true)?.shipment_id).toBe(id('B'));
    expect(pickShipment([ship('B', { ata: t }), ship('C', { ata: t })], '2026-12-26', true)?.shipment_id).toBe(id('B'));
  });
  test.each([
    ['PLANNED', ship('A', { status: 'PLANNED', atd: undefined, ata: undefined }), true],
    ['DEPARTED', ship('A', { status: 'DEPARTED', ata: undefined }), true],
    ['ARRIVED without atd', ship('A', { atd: undefined }), true],
    ['synthetic mismatch (real roast, simulated shipment)', ship('A'), false],
  ] as const)('negative: %s → no pick', (_name, s, roastSynthetic) => {
    expect(pickShipment([s], '2026-12-26', roastSynthetic)).toBeUndefined();
  });
  test('negative: a real shipment never serves a simulated roast', () => {
    expect(pickShipment([ship('A', { synthetic: undefined })], '2026-12-26', true)).toBeUndefined();
    expect(pickShipment([ship('A', { synthetic: undefined })], '2026-12-26', false)?.shipment_id).toBe(id('A'));
  });
});

describe('candidateEdges', () => {
  test('ARRIVED + same synthetic, newest departure first, at most 3', () => {
    const edges = [edge('A'), edge('B'), edge('C', { status: 'DEPARTED' }), edge('D'), edge('E', { synthetic: undefined }), edge('F')];
    expect(candidateEdges(edges, true).map((e) => e.shipment_id)).toEqual([id('F'), id('D'), id('B')]);
    expect(candidateEdges(edges, false).map((e) => e.shipment_id)).toEqual([id('E')]);
  });
});

describe('publicTrack (F3)', () => {
  const pts = (n: number, from: [number, number], to: [number, number]): TrackPoint[] =>
    Array.from({ length: n }, (_, i) => {
      const f = i / (n - 1);
      const wiggle = i === 0 || i === n - 1 ? 0 : Math.sin(i) * 0.4;
      return [from[0] + (to[0] - from[0]) * f + wiggle, from[1] + (to[1] - from[1]) * f, new Date(Date.UTC(2026, 10, 25) + i * 1_800_000).toISOString().replace('.000', '')];
    });
  test('≤ 100 points, endpoints kept, 2 decimals, no timestamps', () => {
    const raw = pts(200, [43.13333, 11.6], [121.7412, 25.1534]);
    const t = publicTrack(raw);
    expect(t.length).toBeLessThanOrEqual(MAX_PUBLIC_TRACK_POINTS);
    expect(t.length).toBeGreaterThan(2);
    expect(t[0]).toEqual([43.13, 11.6]);
    expect(t[t.length - 1]).toEqual([121.74, 25.15]);
    for (const p of t) {
      expect(p).toHaveLength(2);
      for (const v of p) expect(Math.round(v * 100) / 100).toBe(v);
    }
  });
  test('input order does not matter (sorted by time)', () => {
    const raw = pts(50, [0, 0], [10, 10]);
    expect(publicTrack([...raw].reverse())).toEqual(publicTrack(raw));
  });
  test('antimeridian: longitudes stay continuous (Pacific routes)', () => {
    // 哥倫比亞往西到台灣：-77 → -180|180 → 120 / Colombia westward to Taiwan.
    const raw = pts(60, [-77.08, 3.88], [-240, 22.6]).map(([lon, lat, ts]) => [lon < -180 ? lon + 360 : lon, lat, ts] as TrackPoint);
    const t = publicTrack(raw);
    for (let i = 1; i < t.length; i++) expect(Math.abs(t[i]![0] - t[i - 1]![0])).toBeLessThan(180);
    expect(t[0]![0]).toBe(-77.08);
    expect(t[t.length - 1]![0]).toBeLessThan(-180); // 連續化後的終點 / unwrapped end point
  });
  test.each(['COBUN-TWKHH', 'GTPRQ-TWKEL', 'PABLB-TWKHH', 'DJJIB-TWKEL'])('real route %s: no jump ≥ 180° between drawn points', (routeId) => {
    const route = seeds().routes.get(routeId)!;
    const raw: TrackPoint[] = route.path.points.map(([lat, lon], i) => [lon, lat, new Date(Date.UTC(2026, 10, 25) + i * 3_600_000).toISOString()]);
    const t = publicTrack(raw);
    expect(t.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < t.length; i++) expect(Math.abs(t[i]![0] - t[i - 1]![0])).toBeLessThan(180);
  });
  test('fewer than 2 points → empty track', () => {
    expect(publicTrack([])).toEqual([]);
    expect(publicTrack([[1, 2, '2026-11-25T00:00:00Z']])).toEqual([]);
  });
});

describe('seaVoyage and the projection allow-list (F2, F5, F6, RSK-019)', () => {
  const track: TrackPoint[] = [[43.133333, 11.6, '2026-11-25T02:30:00Z'], [80.5, 5.9, '2026-12-01T00:00:00Z'], [121.741234, 25.153456, '2026-12-10T05:00:00Z']];
  const lot = { pk: 'LOT#L-2026-001', sk: 'META', entity: 'Lot', lot_id: 'L-2026-001', producer_display_name: 'Fictional Farm', origin_country: 'ET', region: 'Yirgacheffe', altitude_m: 2000, variety: 'x', process: 'washed', cup_score: 87, harvest: '2025/26' } as LotItem;
  const product = { id: 'p-0001', name: 'P', name_zh: '品', lot_id: 'L-2026-001' } as unknown as ProductMetaItem;
  const roast = { pk: 'ROAST#r', sk: 'META', entity: 'RoastBatch', roast_id: `r_${'3'.repeat(26)}`, product_id: 'p-0001', lot_id: 'L-2026-001', roast_date: '2026-12-26', roast_level: 'light', kg: 12, status: 'ROASTED', request_hash: 'h', created_by: 'c', created_at: 'x', qr_token: 'AbCdEfGhIjKlMnOpQrSt_-', synthetic: true } as RoastItem;
  const NOW = new Date('2026-12-26T01:05:00Z');

  test('sea: exactly the allow-listed shape', () => {
    const v = seaVoyage(ship('A'), track);
    expect(v).toEqual({
      kind: 'sea', demo: true,
      pol: { code: 'DJJIB', name: 'Djibouti', country: 'DJ' },
      pod: { code: 'TWKEL', name: 'Keelung', country: 'TW' },
      vessel_name: 'Demo Heron', departed_on: '2026-11-25', arrived_on: '2026-12-10',
      track: [[43.13, 11.6], [80.5, 5.9], [121.74, 25.15]],
    });
  });
  test.each([
    ['sea', () => seaVoyage(ship('A'), track)],
    ['domestic', () => ({ kind: 'domestic' }) as const],
    ['none', () => ({ kind: 'none' }) as const],
  ])('projection (%s): fixed keys and no identifiers', (kind, mk) => {
    const r = buildProjection(roast, lot, product, mk(), NOW);
    if (r.kind !== 'publish') throw new Error('expected publish');
    expect(Object.keys(r.body).sort()).toEqual(['attributions', 'demo', 'generated_at', 'lot', 'product', 'recall', 'roast', 'schema', 'voyage']);
    expect(r.body.schema).toBe(2);
    expect(r.body.voyage.kind).toBe(kind);
    const keys = Object.keys(r.body.voyage).sort();
    expect(keys).toEqual(kind === 'sea' ? ['arrived_on', 'demo', 'departed_on', 'kind', 'pod', 'pol', 'track', 'vessel_name'] : ['kind']);
    expect(r.body.attributions).toHaveLength(kind === 'sea' ? 2 : 0);
    const json = JSON.stringify(r.body);
    for (const bad of ['BLDEMO', 'DMQU', 'SIMV-', 'sh_', 'D123E', 'secret', 'created_by', 'equipment', 'eta', 'atd', 'ata"', 'planned', 'tracking', 'version', 'tenant', 'T02:30', 'T05:00']) {
      expect(json).not.toContain(bad);
    }
  });
  test('an extra field on the voyage object never reaches the projection', () => {
    const v = { ...seaVoyage(ship('A'), track), shipment_id: id('A'), vessel_id: 'SIMV-15' } as never;
    const r = buildProjection(roast, lot, product, v, NOW);
    if (r.kind !== 'publish') throw new Error('expected publish');
    expect(JSON.stringify(r.body)).not.toMatch(/sh_|SIMV-/);
  });
  test('attributions match the sources recorded in ports.json', () => {
    expect(portsJson.attribution.locodes).toContain('UN/LOCODE (UNECE)');
    expect(portsJson.attribution.coordinates).toContain('NGA World Port Index (Pub 150)');
    expect(portsJson.attribution.coordinates).toContain('public domain');
    expect(SEA_ATTRIBUTIONS).toEqual([
      { source: 'UN/LOCODE', publisher: 'UNECE' },
      { source: 'World Port Index (Pub. 150)', publisher: 'NGA', license: 'public domain' },
    ]);
  });
  test('domestic is decided by lot-routes.json (same source as no_sea_route)', () => {
    expect(hasSeaLeg('L-2026-008')).toBe(false); // 阿里山 / Alishan, Taiwan
    for (const l of ['L-2026-001', 'L-2026-004', 'L-2026-007']) expect(hasSeaLeg(l)).toBe(true);
    expect(seeds().lotRoutes.size).toBeGreaterThan(0);
  });
});

describe('VoyageRepo (reads)', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  const repo = () => new VoyageRepo(ddb as unknown as DynamoDBDocumentClient, 'tbl');
  const metaKey = (c: string) => ({ pk: `SHIP#${id(c)}`, sk: 'META' });
  beforeEach(() => ddb.reset());

  test('domestic lot: no DynamoDB call at all', async () => {
    await expect(repo().voyageFor({ lotId: 'L-2026-008', roastDate: '2026-12-26', synthetic: true })).resolves.toEqual({ kind: 'domestic' });
    expect(ddb.calls()).toHaveLength(0);
  });
  test('Query sends Select=SPECIFIC_ATTRIBUTES and projects only the edge attributes (F8 IAM)', async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await expect(repo().voyageFor({ lotId: 'L-2026-001', roastDate: '2026-12-26', synthetic: true })).resolves.toEqual({ kind: 'none' });
    const q = ddb.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(q).toMatchObject({
      TableName: 'tbl', Select: 'SPECIFIC_ATTRIBUTES', ConsistentRead: true, ScanIndexForward: false, Limit: 10,
      KeyConditionExpression: 'pk = :pk AND sk BETWEEN :lo AND :hi',
      ExpressionAttributeValues: { ':pk': 'LOT#L-2026-001', ':lo': 'SHIP#', ':hi': 'SHIP#2026-12-25T16:00:00Z' },
    });
    expect(q.IndexName).toBeUndefined();
    expect(Object.values(EDGE_PROJECTION.ExpressionAttributeNames).sort()).toEqual([...EDGE_ATTRIBUTES].sort());
    expect(q.ProjectionExpression).toBe(EDGE_PROJECTION.ProjectionExpression);
  });
  test('sea: reads META (consistent) for ARRIVED candidates, then the chosen TRACK', async () => {
    ddb.on(QueryCommand).resolves({ Items: [edge('A'), edge('B', { status: 'DEPARTED' })] });
    ddb.on(GetCommand, { Key: metaKey('A') }).resolves({ Item: ship('A') });
    ddb.on(GetCommand, { Key: { pk: `SHIP#${id('A')}`, sk: 'TRACK' } }).resolves({ Item: { pk: `SHIP#${id('A')}`, sk: 'TRACK', entity: 'Track', points: [[43.1, 11.6, '2026-11-25T02:30:00Z'], [121.7, 25.1, '2026-12-10T05:00:00Z']] } });
    const v = await repo().voyageFor({ lotId: 'L-2026-001', roastDate: '2026-12-26', synthetic: true });
    expect(v).toMatchObject({ kind: 'sea', track: [[43.1, 11.6], [121.7, 25.1]] });
    const gets = ddb.commandCalls(GetCommand).map((c) => c.args[0].input);
    expect(gets.map((g) => g.Key)).toEqual([metaKey('A'), { pk: `SHIP#${id('A')}`, sk: 'TRACK' }]);
    expect(gets.every((g) => g.ConsistentRead === true)).toBe(true);
  });
  test('ARRIVED edge but META missing → throws (no silent "none")', async () => {
    ddb.on(QueryCommand).resolves({ Items: [edge('A')] });
    ddb.on(GetCommand).resolves({});
    await expect(repo().voyageFor({ lotId: 'L-2026-001', roastDate: '2026-12-26', synthetic: true })).rejects.toThrow('Shipment META missing');
  });
  test('arrived only after the cut-off → none, and TRACK is never read', async () => {
    ddb.on(QueryCommand).resolves({ Items: [edge('A')] });
    ddb.on(GetCommand, { Key: metaKey('A') }).resolves({ Item: ship('A', { ata: '2026-12-25T16:00:00Z' }) });
    await expect(repo().voyageFor({ lotId: 'L-2026-001', roastDate: '2026-12-26', synthetic: true })).resolves.toEqual({ kind: 'none' });
    expect(ddb.commandCalls(GetCommand).map((c) => c.args[0].input.Key)).toEqual([metaKey('A')]);
  });
  test('edges of the other synthetic kind are not even read', async () => {
    ddb.on(QueryCommand).resolves({ Items: [edge('A', { synthetic: undefined })] });
    await expect(repo().voyageFor({ lotId: 'L-2026-001', roastDate: '2026-12-26', synthetic: true })).resolves.toEqual({ kind: 'none' });
    expect(ddb.commandCalls(GetCommand)).toHaveLength(0);
  });
});
