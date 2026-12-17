import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand } from '@aws-sdk/client-athena';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { EDGE_ATTRIBUTES } from '../../shipment/src/edge-attributes';
import {
  Arrival,
  agingLotIds,
  greenAgingBlock,
  greenLot,
  hasSeaLeg,
  monthsInStock,
  newlyAging,
  parseThreshold,
  previouslyAging,
  taipeiDate,
} from '../src/dashboard/aging';
import { EDGE_QUERY_LIMIT, LotArrivalRepo, META_ATTRIBUTES, edgeSkUpperBound } from '../src/dashboard/aging-repo';
import { INTAKE_BASIS, SERVING_KEY } from '../src/dashboard/model';
import { greenLotAging } from '../src/events';
import { AnalyticsSummary, handler, setDepsForTesting } from '../src/handlers/analytics';

const NOW = new Date('2026-12-15T10:10:05Z');

describe('dates and months (Taipei, whole months)', () => {
  test('UTC 16:00 is already the next day in Taipei', () => {
    expect(taipeiDate('2026-06-30T15:59:59Z')).toBe('2026-06-30');
    expect(taipeiDate('2026-06-30T16:00:00Z')).toBe('2026-07-01');
    expect(() => taipeiDate('nope')).toThrow('invalid timestamp');
  });
  test('year and month only (same as P2e monthsBetween)', () => {
    expect(monthsInStock('2026-06-30', '2026-12-31')).toBe(6);
    expect(monthsInStock('2026-06-30', '2027-01-01')).toBe(7);
    expect(monthsInStock('2026-12-01', '2026-12-31')).toBe(0);
    expect(() => monthsInStock('2026-6-1', '2026-12-31')).toThrow('invalid date');
  });
  test.each([['0'], ['1.5'], [''], [undefined], ['37'], ['six']])('threshold %j is rejected', (v) => {
    expect(() => parseThreshold(v)).toThrow('AGING_THRESHOLD_MONTHS');
  });
  test('threshold 6 is accepted', () => expect(parseThreshold('6')).toBe(6));
});

describe('lots', () => {
  test('the 8 origin lots, no Dev test lots; L-2026-008 has no sea leg', () => {
    expect(agingLotIds()).toEqual(['L-2026-001', 'L-2026-002', 'L-2026-003', 'L-2026-004', 'L-2026-005', 'L-2026-006', 'L-2026-007', 'L-2026-008']);
    expect(agingLotIds().filter((l) => !hasSeaLeg(l))).toEqual(['L-2026-008']);
  });

  const arrival = (ata: string): Arrival => ({ ata, synthetic: true });
  test('threshold boundary: 6 months → not aging, 7 → aging (> threshold)', () => {
    expect(greenLot('L-2026-004', true, arrival('2026-06-10T03:00:00Z'), NOW, 6)).toEqual({
      lot_id: 'L-2026-004',
      status: 'ok',
      last_arrival_date: '2026-06-10',
      months_in_stock: 6,
      aging: false,
      synthetic: true,
    });
    expect(greenLot('L-2026-004', true, arrival('2026-05-31T03:00:00Z'), NOW, 6)).toMatchObject({ months_in_stock: 7, aging: true });
  });
  test('no ARRIVED shipment → no_arrival_yet; domestic → no_intake_record; neither is aging', () => {
    expect(greenLot('L-2026-001', true, undefined, NOW, 6)).toEqual({ lot_id: 'L-2026-001', status: 'no_arrival_yet', aging: false });
    expect(greenLot('L-2026-008', false, arrival('2020-01-01T00:00:00Z'), NOW, 6)).toEqual({ lot_id: 'L-2026-008', status: 'no_intake_record', aging: false });
  });
  test('block: the domestic lot is never read', async () => {
    const asked: string[] = [];
    const block = await greenAgingBlock({ lastArrival: async (id) => (asked.push(id), arrival('2026-11-29T03:00:00Z')) }, NOW, 6);
    expect(asked).not.toContain('L-2026-008');
    expect(asked).toHaveLength(7);
    expect(block).toMatchObject({ status: 'ok', threshold_months: 6, intake_basis: INTAKE_BASIS });
    expect(block.lots.filter((l) => l.aging)).toHaveLength(0);
  });
});

describe('notify only on the day the threshold is crossed (D7)', () => {
  const ok = (lot_id: string, aging: boolean) =>
    ({ lot_id, status: 'ok', last_arrival_date: '2026-05-01', months_in_stock: aging ? 7 : 1, aging, synthetic: true }) as const;
  const block = { status: 'ok', threshold_months: 6, intake_basis: INTAKE_BASIS, lots: [ok('L-2026-001', true), ok('L-2026-002', true), ok('L-2026-003', false)] } as const;
  test('newly aging → notified; still aging → not again', () => {
    const prev = { green_aging: { ...block, lots: [ok('L-2026-001', true), ok('L-2026-002', false)] } };
    expect(newlyAging(block, prev).map((l) => l.lot_id)).toEqual(['L-2026-002']);
  });
  test('no previous file, or an A1/A2 file without the block → everything aging is new', () => {
    expect(newlyAging(block, undefined).map((l) => l.lot_id)).toEqual(['L-2026-001', 'L-2026-002']);
    expect(previouslyAging({})).toEqual(new Set());
  });
  test('recovered then aging again → notified again', () => {
    const prev = { green_aging: { ...block, lots: [ok('L-2026-001', false), ok('L-2026-002', true)] } };
    expect(newlyAging(block, prev).map((l) => l.lot_id)).toEqual(['L-2026-001']);
  });
});

describe('GreenLotAging event', () => {
  test('source, detail type and an allow-listed detail only', () => {
    const e = greenLotAging('brewline-dev', { lot_id: 'L-2026-004', last_arrival_date: '2026-05-31', months_in_stock: 7, threshold_months: 6, synthetic: true }, NOW);
    expect(e).toMatchObject({ EventBusName: 'brewline-dev', Source: 'brewline.procurement', DetailType: 'GreenLotAging' });
    const d = JSON.parse(e.Detail!);
    expect(Object.keys(d).sort()).toEqual(['event_id', 'last_arrival_date', 'lot_id', 'months_in_stock', 'occurred_at', 'synthetic', 'threshold_months']);
    expect(d).toMatchObject({ occurred_at: '2026-12-15T10:10:05.000Z', lot_id: 'L-2026-004', months_in_stock: 7 });
  });
  test('extra properties passed in are not copied', () => {
    const e = greenLotAging('b', { lot_id: 'L', last_arrival_date: 'd', months_in_stock: 7, threshold_months: 6, synthetic: true, shipment_id: 'sh_x' } as never, NOW);
    expect(e.Detail).not.toContain('sh_x');
  });
});

describe('LotArrivalRepo (two Queries, Select + projection; never GetItem)', () => {
  const ddb = mockClient(DynamoDBDocumentClient);
  const repo = new LotArrivalRepo(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'brewline-dev-core');
  const edge = (id: string, dep: string, status: string, entity = 'LotShipment') => ({
    pk: 'LOT#L-2026-004',
    sk: `SHIP#${dep}#${id}`,
    entity,
    shipment_id: id,
    planned_departure: dep,
    pol: 'COBUN',
    pod: 'TWKHH',
    status,
    synthetic: true,
  });
  const ids = ['sh_01JF0000000000000000000001', 'sh_01JF0000000000000000000002', 'sh_01JF0000000000000000000003', 'sh_01JF0000000000000000000004', 'sh_01JF0000000000000000000005'];
  let metas: Record<string, unknown>;
  beforeEach(() => {
    ddb.reset();
    metas = {};
    ddb.on(QueryCommand).callsFake((i: { ExpressionAttributeValues: Record<string, string> }) => {
      const pk = i.ExpressionAttributeValues[':pk']!;
      if (pk.startsWith('LOT#')) {
        return {
          Items: [
            edge(ids[0]!, '2026-12-01T00:00:00Z', 'PLANNED'),
            edge(ids[1]!, '2026-11-01T00:00:00Z', 'ARRIVED'),
            edge(ids[2]!, '2026-10-01T00:00:00Z', 'ARRIVED'),
            edge(ids[3]!, '2026-09-01T00:00:00Z', 'ARRIVED'),
            edge(ids[4]!, '2026-08-01T00:00:00Z', 'ARRIVED'),
          ],
        };
      }
      const m = metas[pk.slice('SHIP#'.length)];
      return { Items: m ? [m] : [] };
    });
  });
  const meta = (ata: string | undefined, status = 'ARRIVED') => ({ pk: 'x', sk: 'META', status, ...(ata ? { ata } : {}), synthetic: true });

  test('edge Query: LOT#, sk ≤ SHIP#<now>, newest first, Limit 10, Select + edge projection', async () => {
    metas = { [ids[1]!]: meta('2026-11-29T03:00:00Z'), [ids[2]!]: meta('2026-10-30T03:00:00Z'), [ids[3]!]: meta('2026-09-29T03:00:00Z') };
    await repo.lastArrival('L-2026-004', NOW);
    const q = ddb.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(q).toMatchObject({
      TableName: 'brewline-dev-core',
      ExpressionAttributeValues: { ':pk': 'LOT#L-2026-004', ':lo': 'SHIP#', ':hi': 'SHIP#2026-12-15T10:10:05Z' },
      Select: 'SPECIFIC_ATTRIBUTES',
      ScanIndexForward: false,
      Limit: EDGE_QUERY_LIMIT,
    });
    expect(Object.values(q.ExpressionAttributeNames!).sort()).toEqual([...EDGE_ATTRIBUTES].sort());
    expect(edgeSkUpperBound(NOW)).toBe('SHIP#2026-12-15T10:10:05Z');
  });

  test('META Query: SHIP#<id>, sk = META, Select + only pk/sk/ata/status/synthetic; at most 3; latest ata wins', async () => {
    metas = { [ids[1]!]: meta('2026-11-29T03:00:00Z'), [ids[2]!]: meta('2026-12-02T03:00:00Z'), [ids[3]!]: meta('2026-09-29T03:00:00Z'), [ids[4]!]: meta('2026-12-10T00:00:00Z') };
    expect(await repo.lastArrival('L-2026-004', NOW)).toEqual({ ata: '2026-12-02T03:00:00Z', synthetic: true });
    const metaCalls = ddb.commandCalls(QueryCommand).slice(1).map((c) => c.args[0].input);
    expect(metaCalls).toHaveLength(3);
    expect(metaCalls.map((m) => m.ExpressionAttributeValues![':pk'])).toEqual(ids.slice(1, 4).map((i) => `SHIP#${i}`));
    for (const m of metaCalls) {
      expect(m).toMatchObject({ KeyConditionExpression: 'pk = :pk AND sk = :sk', Select: 'SPECIFIC_ATTRIBUTES' });
      expect(m.ExpressionAttributeValues![':sk']).toBe('META');
      expect(Object.values(m.ExpressionAttributeNames!).sort()).toEqual([...META_ATTRIBUTES].sort());
    }
  });

  test('ata after `now` is ignored; non-ARRIVED META is ignored', async () => {
    metas = { [ids[1]!]: meta('2026-12-20T00:00:00Z'), [ids[2]!]: meta(undefined, 'DEPARTED'), [ids[3]!]: meta('2026-09-29T03:00:00Z') };
    expect(await repo.lastArrival('L-2026-004', NOW)).toEqual({ ata: '2026-09-29T03:00:00Z', synthetic: true });
  });

  test('an ARRIVED edge without a valid META → throws (inconsistent data → DLQ)', async () => {
    metas = { [ids[1]!]: meta('2026-11-29T03:00:00Z') };
    await expect(repo.lastArrival('L-2026-004', NOW)).rejects.toThrow('Shipment META missing or invalid');
  });

  test('no ARRIVED edge → undefined, no META read', async () => {
    ddb.on(QueryCommand).resolves({ Items: [edge(ids[0]!, '2026-12-01T00:00:00Z', 'PLANNED'), edge(ids[1]!, '2026-11-01T00:00:00Z', 'ARRIVED', 'VesselVoyage')] });
    expect(await repo.lastArrival('L-2026-004', NOW)).toBeUndefined();
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(1);
  });
});

describe('analytics handler: aging (A3)', () => {
  const s3m = mockClient(S3Client);
  const am = mockClient(AthenaClient);
  const ebm = mockClient(EventBridgeClient);
  const body = (o: unknown) => ({ transformToString: async () => JSON.stringify(o) });
  /** L-2026-004 最後抵達 2026-05-20（台北）→ 12-15 是 7 個月；其他批次 11-29 / L-2026-004 is 7 months old. */
  const arrivals = {
    lastArrival: async (id: string): Promise<Arrival | undefined> =>
      id === 'L-2026-004' ? { ata: '2026-05-20T03:00:00Z', synthetic: true } : { ata: '2026-11-29T03:00:00Z', synthetic: true },
  };
  const putBody = () => JSON.parse(s3m.commandCalls(PutObjectCommand)[0]!.args[0].input.Body as string);
  beforeEach(() => {
    s3m.reset();
    am.reset();
    ebm.reset();
    s3m.on(PutObjectCommand).resolves({});
    s3m.on(ListObjectsV2Command).resolves({});
    s3m.on(GetObjectCommand).rejects(new NoSuchKey({ message: 'none', $metadata: {} }));
    am.on(StartQueryExecutionCommand).resolves({ QueryExecutionId: 'q1' });
    am.on(GetQueryExecutionCommand).resolves({ QueryExecution: { Status: { State: 'SUCCEEDED' } } });
    am.on(GetQueryResultsCommand).resolves({ ResultSet: { Rows: [] } });
    ebm.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
    Object.assign(process.env, {
      LAKE_BUCKET: 'lake',
      WORKGROUP: 'brewline-dev-analytics',
      ENV_NAME: 'dev',
      ENABLED_SOURCES: 'cbc-fx,open-meteo,imf-pcps',
      EVENT_BUS_NAME: 'brewline-dev',
      AGING_THRESHOLD_MONTHS: '6',
      ALLOW_TEST_HOOKS: 'true',
    });
    setDepsForTesting({ s3: new S3Client({}), athena: new AthenaClient({}), eb: new EventBridgeClient({}), arrivals, now: () => NOW, pollMs: 0 });
  });
  afterEach(() => setDepsForTesting(undefined));

  test('no previous file → one GreenLotAging for the aging lot, then the file with the block', async () => {
    const out = await handler({ build: 'dashboard' });
    expect(out).toMatchObject({ green_lots: 8, green_aging: 1, green_notified: 1 });
    const entries = ebm.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries!;
    expect(entries).toHaveLength(1);
    expect(JSON.parse(entries[0]!.Detail!)).toMatchObject({ lot_id: 'L-2026-004', last_arrival_date: '2026-05-20', months_in_stock: 7, threshold_months: 6, synthetic: true });
    const g = putBody().green_aging;
    expect(g.lots).toHaveLength(8);
    expect(g.lots.find((l: { lot_id: string }) => l.lot_id === 'L-2026-008')).toEqual({ lot_id: 'L-2026-008', status: 'no_intake_record', aging: false });
    expect(s3m.commandCalls(GetObjectCommand)[0]!.args[0].input).toEqual({ Bucket: 'lake', Key: SERVING_KEY });
  });

  test('previous file already shows the lot aging → no event (D7), file still written', async () => {
    s3m.on(GetObjectCommand).resolves({
      Body: body({ schema: 1, green_aging: { lots: [{ lot_id: 'L-2026-004', status: 'ok', aging: true }] } }),
    } as never);
    const out = (await handler({ build: 'dashboard' })) as AnalyticsSummary;
    expect(out.green_notified).toBe(0);
    expect(ebm.commandCalls(PutEventsCommand)).toHaveLength(0);
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  test('Dev `now`: judged at `now`, but generated_at and occurred_at use the real clock', async () => {
    await handler({ build: 'dashboard', now: '2027-06-30T00:00:00Z' });
    // 11-29 → 2027-06 = 7 個月 → 7 個海運批次全部老化 / all 7 sea lots are 7+ months old at `now`.
    const entries = ebm.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries!;
    expect(entries).toHaveLength(7);
    expect(entries.every((e) => JSON.parse(e.Detail!).occurred_at === '2026-12-15T10:10:05.000Z')).toBe(true);
    expect(putBody().generated_at).toBe('2026-12-15T10:10:05.000Z');
  });

  test('`now` outside Dev → refused before any I/O', async () => {
    process.env.ALLOW_TEST_HOOKS = 'false';
    await expect(handler({ build: 'dashboard', now: '2027-06-30T00:00:00Z' })).rejects.toThrow('now override disabled in this environment');
    expect(s3m.commandCalls(ListObjectsV2Command)).toHaveLength(0);
  });

  test('PutEvents failure → throws and writes nothing (retry re-notifies rather than losing it)', async () => {
    ebm.on(PutEventsCommand).resolves({ FailedEntryCount: 1 });
    await expect(handler({ build: 'dashboard' })).rejects.toThrow('PutEvents failed');
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  test('unreadable previous file (wrong schema) → throws, nothing published or written', async () => {
    s3m.on(GetObjectCommand).resolves({ Body: body({ schema: 2 }) } as never);
    await expect(handler({ build: 'dashboard' })).rejects.toThrow('unexpected dashboard schema');
    expect(ebm.commandCalls(PutEventsCommand)).toHaveLength(0);
    expect(s3m.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  test('bad AGING_THRESHOLD_MONTHS → throws before any I/O', async () => {
    process.env.AGING_THRESHOLD_MONTHS = '0';
    await expect(handler({ build: 'dashboard' })).rejects.toThrow('AGING_THRESHOLD_MONTHS');
    expect(s3m.commandCalls(ListObjectsV2Command)).toHaveLength(0);
  });

  test('the written JSON has no shipment or tenant identifiers (RSK-019)', async () => {
    await handler({ build: 'dashboard' });
    const text = s3m.commandCalls(PutObjectCommand)[0]!.args[0].input.Body as string;
    for (const s of ['TENANT#', 'ORDER#', 'SHIP#', 'sh_', 'BLDEMO', 'DMQU', 'SIMV-', '@']) expect(text).not.toContain(s);
  });
});
