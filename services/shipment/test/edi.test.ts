import { ConditionalCheckFailedException, DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { createHash } from 'node:crypto';
import { EDI_FILE_ATTRIBUTES, EDI_WRITE_ATTRIBUTES, EQUIPMENT_EVENT_ATTRIBUTES } from '../src/edi/attributes';
import { EdiRepo } from '../src/edi/edi-repo';
import { DCSA_TO_STATUS, STATUS_TO_DCSA, checkAgainstShipment, equipmentEventId, isLate, toEquipmentEvent } from '../src/edi/mapping';
import { fromEdiDateTime, parseIftsta, toEdiDateTime } from '../src/edi/mig';
import {
  CONSIGNOR_LIVE,
  CONSIGNOR_SIMULATED,
  DEMO_CARRIER_ID,
  DcsaEquipmentEventSchema,
  EdiFileItemSchema,
  EdiReasonSchema,
  EquipmentEventItemSchema,
  IftstaMessage,
} from '../src/edi/model';
import { renderIftsta } from '../src/edi/render';
import { EdiSyntaxError, escapeValue, serialize, tokenize } from '../src/edi/syntax';
import { destinationKey, handler, logger, setDepsForTesting } from '../src/handlers/edi-parser';
import { ShipmentItem, bookingReference, equipmentFor, shipmentIdFromKey } from '../src/model';
import { ShipmentRepo } from '../src/shipment-repo';

const SID = shipmentIdFromKey('edi-test-shipment-0001');
const CONTAINER = equipmentFor(SID)[0]!.equipment_reference;
const BOOKING = bookingReference(SID);

const shipment = (over: Partial<ShipmentItem> = {}): ShipmentItem => ({
  pk: `SHIP#${SID}`,
  sk: 'META',
  entity: 'Shipment',
  shipment_id: SID,
  lot_id: 'L-2026-007',
  route_id: 'IDBLW-TWKEL',
  pol: 'IDBLW',
  pod: 'TWKEL',
  carrier_booking_reference: BOOKING,
  carrier_voyage_number: 'D042E',
  vessel: { vessel_id: 'SIMV-11', vessel_name: 'Demo Curlew' },
  equipment: equipmentFor(SID),
  planned_departure: '2026-12-19T00:10:00Z',
  planned_arrival: '2026-12-25T05:22:00Z',
  status: 'PLANNED',
  request_hash: 'h',
  version: 1,
  created_by: 'roastery:r',
  created_at: '2026-12-12T00:05:00Z',
  synthetic: true,
  ...over,
});

const msg = (over: Partial<IftstaMessage> = {}): IftstaMessage => ({
  messageRef: 'M0001',
  documentNumber: 'DOC-0001',
  issuedAt: '2026-12-18T14:40:00Z',
  shipmentRef: SID,
  bookingRef: BOOKING,
  carrierId: DEMO_CARRIER_ID,
  consignorId: CONSIGNOR_SIMULATED,
  containerNumber: CONTAINER,
  statusCode: '386',
  location: 'IDBLW',
  eventAt: '2026-12-18T14:10:00Z',
  voyageNumber: 'D042E',
  vesselName: 'Demo Curlew',
  ...over,
});

/** 把 render 的單行拆成區段陣列，方便做壞檔 / Split the rendered line into segments to build broken files. */
const segs = (text: string) => text.split("'").filter(Boolean);
const join = (list: string[]) => list.map((s) => `${s}'`).join('');

describe('EDI syntax (BrewLine MIG convention)', () => {
  test('serialize escapes specials and drops trailing empties; tokenize reverses it', () => {
    const text = serialize([
      { tag: 'TDT', elements: [['20'], ['V1'], ['1'], [], [], [], [], ['', '', '', "O'Hara + Co: ok?"]] },
      { tag: 'EQD', elements: [['CN'], ['X'], ['22G1', '', '5'], [], [], ['5'], [], ['']] },
    ]);
    expect(text).toBe("TDT+20+V1+1+++++:::O?'Hara ?+ Co?: ok??'EQD+CN+X+22G1::5+++5'");
    const back = tokenize(text);
    expect(back[0]!.elements[7]).toEqual(['', '', '', "O'Hara + Co: ok?"]);
    expect(back[1]!.elements).toEqual([['CN'], ['X'], ['22G1', '', '5'], [''], [''], ['5']]);
  });
  test('newlines are tolerated between segments only', () => {
    expect(tokenize("UNH+1'\nBGM+77'\r\n").map((s) => s.tag)).toEqual(['UNH', 'BGM']);
    expect(() => tokenize("UNH+1\n+2'")).toThrow(EdiSyntaxError);
  });
  test.each([
    ["UNH+1'BGM+77", 'syntax_error'], // not terminated
    ["UNH+1?x'", 'syntax_error'], // release before a normal character
    ["UNH+1?", 'syntax_error'],
    ["unh+1'", 'syntax_error'], // lower-case tag
    ['', 'syntax_error'],
    ["UNH+1é'", 'invalid_character'],
    ["UNH+1;'", 'invalid_character'],
  ])('tokenize rejects %j → %s', (text, reason) => {
    expect(() => tokenize(text)).toThrow(expect.objectContaining({ reason }));
  });
  test('escapeValue refuses characters outside the repertoire', () => {
    expect(() => escapeValue('Café')).toThrow(EdiSyntaxError);
  });
});

describe('IFTSTA MIG', () => {
  test.each(['386', '390', '393', '397'] as const)('round-trip for status %s: render → parse → render is byte-identical', (code) => {
    const m = msg({ statusCode: code, location: STATUS_TO_DCSA[code].at === 'pol' ? 'IDBLW' : 'TWKEL' });
    const text = renderIftsta(m);
    const p = parseIftsta(text);
    expect(p).toEqual({ ok: true, message: m });
    if (p.ok) expect(renderIftsta(p.message)).toBe(text);
  });
  test('rendered message matches the MIG layout (D.24A IFTSTA SG5 subset)', () => {
    expect(segs(renderIftsta(msg()))).toEqual([
      'UNH+M0001+IFTSTA:D:24A:UN',
      'BGM+77+DOC-0001+9',
      'DTM+137:202612181440:203',
      `RFF+CU:${SID}`,
      `RFF+BN:${BOOKING}`,
      'NAD+CA+DEMO-CARRIER',
      'NAD+CZ+BREWLINE-DEMO-SIM',
      `EQD+CN+${CONTAINER}+22G1::5+++5`,
      'STS+1+386:24:6',
      'LOC+175+IDBLW::6',
      'DTM+334:202612181410:203',
      'TDT+20+D042E+1+++++:::Demo Curlew',
      'UNT+13+M0001',
    ]);
  });
  test('date/time conversion is UTC to the minute and rejects impossible dates', () => {
    expect(toEdiDateTime('2026-12-31T23:59:00Z')).toBe('202612312359');
    expect(fromEdiDateTime('202612312359')).toBe('2026-12-31T23:59:00Z');
    expect(() => toEdiDateTime('2026-12-31T23:59:30Z')).toThrow();
    expect(parseIftsta(join(segs(renderIftsta(msg())).map((s) => s.replace('DTM+334:202612181410', 'DTM+334:202602301410'))))).toEqual({
      ok: false,
      reason: 'syntax_error',
    });
  });

  const base = segs(renderIftsta(msg()));
  const swap = (i: number, v: string) => join(base.map((s, j) => (j === i ? v : s)));
  test.each<[string, string, string]>([
    ['UNT segment count', swap(12, 'UNT+12+M0001'), 'syntax_error'],
    ['UNT reference', swap(12, 'UNT+13+M0002'), 'syntax_error'],
    ['non-ASCII byte', swap(11, 'TDT+20+D042E+1+++++:::Démo'), 'invalid_character'],
    ['older directory', swap(0, 'UNH+M0001+IFTSTA:D:23A:UN'), 'unsupported_version'],
    ['other message', swap(0, 'UNH+M0001+IFTMIN:D:24A:UN'), 'unsupported_version'],
    ['unused segment (FTX)', join([...base.slice(0, 3), 'FTX+AAI+++note', ...base.slice(3, 12), 'UNT+14+M0001']), 'unsupported_segment'],
    ['missing segment (no TDT)', join([...base.slice(0, 11), 'UNT+12+M0001']), 'missing_element'],
    ['segments out of order', join([base[0]!, base[1]!, base[3]!, base[2]!, ...base.slice(4)]), 'missing_element'],
    ['empty document number', swap(1, 'BGM+77++9'), 'missing_element'],
    ['BGM document name', swap(1, 'BGM+23+DOC-0001+9'), 'unsupported_qualifier'],
    ['RFF qualifier', swap(3, `RFF+ACD:${SID}`), 'unsupported_qualifier'],
    ['EQD full/empty', swap(7, `EQD+CN+${CONTAINER}+22G1::5+++4`), 'unsupported_qualifier'],
    ['STS code list', swap(8, 'STS+1+386:99:6'), 'unsupported_qualifier'],
    ['STS 391 (departure by vessel)', swap(8, 'STS+1+391:24:6'), 'unsupported_status'],
    ['STS 392 (arrival by vessel)', swap(8, 'STS+1+392:24:6'), 'unsupported_status'],
    ['STS unknown', swap(8, 'STS+1+999:24:6'), 'unsupported_status'],
    ['container check digit', swap(7, `EQD+CN+${CONTAINER.slice(0, 10)}${(Number(CONTAINER[10]) + 1) % 10}+22G1::5+++5`), 'syntax_error'],
    ['malformed shipment reference', swap(3, 'RFF+CU:sh_bad'), 'reference_not_found'],
    ['extra element', swap(9, 'LOC+175+IDBLW::6+X'), 'syntax_error'],
  ])('%s → %s', (_name, text, reason) => {
    expect(parseIftsta(text)).toEqual({ ok: false, reason });
  });
});

describe('Rec 24 → DCSA mapping and business checks', () => {
  test('mapping tables are inverse and cover exactly four codes', () => {
    expect(Object.keys(STATUS_TO_DCSA).sort()).toEqual(['386', '390', '393', '397']);
    for (const [status, { code }] of Object.entries(STATUS_TO_DCSA)) expect(DCSA_TO_STATUS[code]).toBe(status);
  });
  test('DCSA equipment event has every required field and nothing else', () => {
    const ev = toEquipmentEvent(msg(), shipment());
    expect(DcsaEquipmentEventSchema.parse(ev)).toEqual(ev);
    expect(ev).toEqual({
      eventID: ev.eventID,
      eventType: 'EQUIPMENT',
      eventClassifierCode: 'ACT',
      eventDateTime: '2026-12-18T14:10:00Z',
      eventCreatedDateTime: '2026-12-18T14:40:00Z',
      equipmentEventTypeCode: 'GTIN',
      equipmentReference: CONTAINER,
      ISOEquipmentCode: '22G1',
      emptyIndicatorCode: 'LADEN',
      eventLocation: { UNLocationCode: 'IDBLW' },
      documentReferences: [{ documentReferenceType: 'BKG', documentReferenceValue: BOOKING }],
    });
    expect(ev).not.toHaveProperty('transportCall');
  });
  test('event id is a deterministic UUID (v8): same event in another file → same id', () => {
    const a = toEquipmentEvent(msg(), shipment());
    const b = toEquipmentEvent(msg({ messageRef: 'M9', documentNumber: 'DOC-9', issuedAt: '2026-12-18T15:10:00Z' }), shipment());
    expect(a.eventID).toBe(b.eventID);
    expect(a.eventID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(equipmentEventId(SID, CONTAINER, 'LOAD', 'IDBLW', a.eventDateTime)).not.toBe(a.eventID);
  });
  test.each<[string, Partial<IftstaMessage>, Partial<ShipmentItem>, string | undefined]>([
    ['all good (GTIN at POL)', {}, {}, undefined],
    ['all good (GTOT at POD)', { statusCode: '397', location: 'TWKEL' }, {}, undefined],
    ['booking mismatch', { bookingRef: 'BLDEMO0000000000' }, {}, 'reference_mismatch'],
    ['container mismatch', { containerNumber: 'DMQU0000000' }, {}, 'reference_mismatch'],
    ['GTIN not at POL', { location: 'TWKEL' }, {}, 'location_mismatch'],
    ['DISC not at POD', { statusCode: '393', location: 'IDBLW' }, {}, 'location_mismatch'],
    ['simulated file, real shipment', {}, { synthetic: undefined }, 'synthetic_mismatch'],
    ['live file, simulated shipment', { consignorId: CONSIGNOR_LIVE }, {}, 'synthetic_mismatch'],
    ['unknown consignor', { consignorId: 'SOMEONE' }, {}, 'synthetic_mismatch'],
  ])('%s', (_n, m, s, expected) => {
    expect(checkAgainstShipment(msg(m), shipment(s))).toBe(expected);
  });
  test('late means more than 24 real hours after the event (H8)', () => {
    const t = '2026-12-18T14:10:00Z';
    expect(isLate(new Date(Date.parse(t) + 24 * 3_600_000 - 1000), t)).toBe(false);
    expect(isLate(new Date(Date.parse(t) + 24 * 3_600_000), t)).toBe(false);
    expect(isLate(new Date(Date.parse(t) + 24 * 3_600_000 + 1000), t)).toBe(true);
  });
  test('reason enumeration has 12 codes', () => {
    expect(EdiReasonSchema.options).toHaveLength(12);
  });
});

describe('IAM write attributes', () => {
  test('union of event and marker attributes, sorted, no META-only fields', () => {
    expect(EDI_WRITE_ATTRIBUTES).toEqual([...new Set([...EQUIPMENT_EVENT_ATTRIBUTES, ...EDI_FILE_ATTRIBUTES])].sort());
    for (const f of ['status', 'version', 'tracking', 'carrier_booking_reference', 'equipment', 'atd', 'ata', 'eta', 'points']) {
      expect(EDI_WRITE_ATTRIBUTES).not.toContain(f);
    }
  });
});

// --- repo + handler ---
const ddb = mockClient(DynamoDBDocumentClient);
const s3mock = mockClient(S3Client);
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-east-2' }));
const NOW = new Date('2026-12-18T15:20:00.000Z');
const BUCKET = 'brewline-dev-lake-610935435571';
const KEY = 'edi/inbound/dt=2026-12-18/1500-0123456789ab.edi';

const cancelled = (codes: string[]) =>
  new TransactionCanceledException({ message: 'x', $metadata: {}, CancellationReasons: codes.map((Code) => ({ Code })) });

const s3Body = (text: string) => ({ transformToByteArray: async () => new Uint8Array(Buffer.from(text, 'latin1')) });
const s3Event = (key = KEY, bucket = BUCKET) => ({ 'detail-type': 'Object Created', detail: { bucket: { name: bucket }, object: { key, size: 400 } } });
const sha = (text: string) => createHash('sha256').update(Buffer.from(text, 'latin1')).digest('hex');

describe('EdiRepo', () => {
  beforeEach(() => ddb.reset());
  const repo = () => new EdiRepo(doc, 'tbl');
  const ev = () => toEquipmentEvent(msg(), shipment());

  test('archived: one transaction with the marker and the event, both attribute_not_exists', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    expect(await repo().recordArchived('a'.repeat(64), SID, ev(), { now: NOW, late: false, synthetic: true })).toBe('archived');
    const items = ddb.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!;
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.Put?.ConditionExpression === 'attribute_not_exists(pk)')).toBe(true);
    expect(EdiFileItemSchema.parse(items[0]!.Put!.Item)).toMatchObject({ outcome: 'archived', shipment_id: SID, synthetic: true });
    const evItem = EquipmentEventItemSchema.parse(items[1]!.Put!.Item);
    expect(evItem.sk).toBe(`EVT#${ev().eventDateTime}#${ev().eventID}`);
    // 寫入的欄位都在 IAM 允許清單內 / Every written attribute is in the IAM allow-list.
    for (const i of items) expect(Object.keys(i.Put!.Item!).every((k) => EDI_WRITE_ATTRIBUTES.includes(k))).toBe(true);
  });
  test('marker exists → duplicate_file, nothing else written', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled(['ConditionalCheckFailed', 'None']));
    expect(await repo().recordArchived('a'.repeat(64), SID, ev(), { now: NOW, late: false, synthetic: true })).toBe('duplicate_file');
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });
  test('event exists (same event in another file) → marker alone with duplicate_event', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled(['None', 'ConditionalCheckFailed']));
    ddb.on(PutCommand).resolves({});
    expect(await repo().recordArchived('a'.repeat(64), SID, ev(), { now: NOW, late: false, synthetic: true })).toBe('duplicate_event');
    const put = ddb.commandCalls(PutCommand)[0]!.args[0].input;
    expect(put.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(put.Item).toMatchObject({ duplicate_event: true, event_ids: [ev().eventID] });
  });
  test('other transaction failures propagate (→ Lambda retry → DLQ)', async () => {
    ddb.on(TransactWriteCommand).rejects(cancelled(['None', 'TransactionConflict']));
    await expect(repo().recordArchived('a'.repeat(64), SID, ev(), { now: NOW, late: false, synthetic: true })).rejects.toThrow();
  });
  test('quarantined marker; resending the same bad file returns false', async () => {
    ddb.on(PutCommand).resolvesOnce({}).rejects(new ConditionalCheckFailedException({ message: 'x', $metadata: {} }));
    expect(await repo().recordQuarantined('b'.repeat(64), 'syntax_error', NOW)).toBe(true);
    expect(await repo().recordQuarantined('b'.repeat(64), 'syntax_error', NOW)).toBe(false);
    const item = EdiFileItemSchema.parse(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item);
    expect(item).toMatchObject({ outcome: 'quarantined', reason: 'syntax_error' });
    expect(item.expires_at - Math.floor(NOW.getTime() / 1000)).toBe(400 * 86_400);
  });
});

describe('edi-parser handler', () => {
  const prev = { ...process.env };
  let logged: string[] = [];
  beforeEach(() => {
    ddb.reset();
    s3mock.reset();
    process.env.LAKE_BUCKET = BUCKET;
    process.env.TABLE_NAME = 'tbl';
    setDepsForTesting({ edi: new EdiRepo(doc, 'tbl'), shipments: new ShipmentRepo(doc, 'tbl'), s3: new S3Client({ region: 'ap-east-2' }), now: () => NOW });
    s3mock.on(CopyObjectCommand).resolves({});
    s3mock.on(DeleteObjectCommand).resolves({});
    logged = [];
    jest.spyOn(logger, 'info').mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args)));
    jest.spyOn(logger, 'warn').mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args)));
  });
  afterEach(() => {
    process.env = { ...prev };
    setDepsForTesting(undefined);
    jest.restoreAllMocks();
  });
  const givenFile = (text: string) => s3mock.on(GetObjectCommand).resolves({ Body: s3Body(text) as never });
  let marker: Record<string, unknown> | undefined;
  let ship: ShipmentItem | undefined;
  const givenMarker = (item?: Record<string, unknown>) => void (marker = item);
  const givenShipment = (item?: ShipmentItem) => void (ship = item);
  beforeEach(() => {
    marker = undefined;
    ship = undefined;
    ddb.on(GetCommand).callsFake((input: { Key: { pk: string } }) => ({ Item: input.Key.pk.startsWith('EDIFILE#') ? marker : ship }));
  });
  const moved = () => s3mock.commandCalls(CopyObjectCommand).map((c) => c.args[0].input.Key);
  const assertNoIdentifiers = () => {
    const all = logged.join('\n');
    for (const s of ['DMQU', 'BLDEMO', 'SIMV-', 'sh_', 'Demo Curlew']) expect(all).not.toContain(s);
  };

  test('good file → archived: event written, copied to archive, inbound deleted', async () => {
    const text = renderIftsta(msg());
    givenFile(text);
    givenMarker(undefined);
    givenShipment(shipment());
    ddb.on(TransactWriteCommand).resolves({});
    const r = await handler(s3Event());
    expect(r).toEqual({ outcome: 'archived', file: sha(text).slice(0, 12), late: false });
    expect(moved()).toEqual(['edi/archive/dt=2026-12-18/1500-0123456789ab.edi']);
    expect(s3mock.commandCalls(CopyObjectCommand)[0]!.args[0].input).not.toHaveProperty('ServerSideEncryption');
    expect(s3mock.commandCalls(DeleteObjectCommand)[0]!.args[0].input.Key).toBe(KEY);
    // DynamoDB 先寫，搬檔在後 / DynamoDB before the move.
    assertNoIdentifiers();
  });
  test('late event (> 24 h) is still written, with late = true', async () => {
    const text = renderIftsta(msg({ eventAt: '2026-12-17T14:10:00Z', issuedAt: '2026-12-17T14:40:00Z' }));
    givenFile(text);
    givenMarker(undefined);
    givenShipment(shipment());
    ddb.on(TransactWriteCommand).resolves({});
    expect(await handler(s3Event())).toMatchObject({ outcome: 'archived', late: true });
    const evItem = ddb.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems![1]!.Put!.Item!;
    expect(evItem.late).toBe(true);
  });
  test('same bytes again → duplicate_file: only the move, no write, no new notification', async () => {
    const text = renderIftsta(msg());
    givenFile(text);
    givenMarker({ pk: `EDIFILE#${sha(text)}`, sk: 'META', entity: 'EdiFile', outcome: 'archived', received_at: '2026-12-18T15:00:00Z', expires_at: 1 });
    const r = await handler(s3Event());
    expect(r.outcome).toBe('duplicate_file');
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
    expect(moved()).toEqual(['edi/archive/dt=2026-12-18/1500-0123456789ab.edi']);
  });
  test('same bad file again → stays in quarantine, no second marker (no second e-mail)', async () => {
    givenFile('UNH+1');
    givenMarker({ pk: 'EDIFILE#x', sk: 'META', entity: 'EdiFile', outcome: 'quarantined', reason: 'syntax_error', received_at: '2026-12-18T15:00:00Z', expires_at: 1 });
    expect(await handler(s3Event())).toMatchObject({ outcome: 'duplicate_file', reason: 'syntax_error' });
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
    expect(moved()[0]).toMatch(/^edi\/quarantine\//);
  });
  test.each<[string, () => string, string]>([
    ['syntax', () => 'UNH+1', 'syntax_error'],
    ['status 391', () => renderIftsta(msg()).replace('STS+1+386:24:6', 'STS+1+391:24:6'), 'unsupported_status'],
    ['wrong booking', () => renderIftsta(msg({ bookingRef: 'BLDEMO0000000000' })), 'reference_mismatch'],
  ])('bad file (%s) → quarantined marker, quarantine copy, no event', async (_n, make, reason) => {
    givenFile(make());
    givenMarker(undefined);
    givenShipment(shipment());
    ddb.on(PutCommand).resolves({});
    const r = await handler(s3Event());
    expect(r).toMatchObject({ outcome: 'quarantined', reason });
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    const marker = EdiFileItemSchema.parse(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item);
    expect(marker).toMatchObject({ outcome: 'quarantined', reason });
    expect(moved()[0]).toMatch(/^edi\/quarantine\/dt=2026-12-18\//);
    assertNoIdentifiers();
  });
  test('unknown shipment → reference_not_found', async () => {
    givenFile(renderIftsta(msg()));
    givenMarker(undefined);
    givenShipment(undefined);
    ddb.on(PutCommand).resolves({});
    expect(await handler(s3Event())).toMatchObject({ outcome: 'quarantined', reason: 'reference_not_found' });
  });
  test('file over 64 KiB → file_too_large', async () => {
    givenFile(`${renderIftsta(msg())}${'X'.repeat(70_000)}`);
    givenMarker(undefined);
    ddb.on(PutCommand).resolves({});
    expect(await handler(s3Event())).toMatchObject({ outcome: 'quarantined', reason: 'file_too_large' });
  });
  test('unexpected failures throw (retry → shipment-dlq) and nothing is moved', async () => {
    givenFile(renderIftsta(msg()));
    givenMarker(undefined);
    givenShipment(shipment());
    ddb.on(TransactWriteCommand).rejects(new Error('ProvisionedThroughputExceeded'));
    await expect(handler(s3Event())).rejects.toThrow();
    expect(moved()).toEqual([]);
  });
  test('objects outside the inbound prefix or bucket are ignored; malformed events throw', async () => {
    expect(await handler(s3Event('edi/archive/x.edi'))).toEqual({ outcome: 'ignored' });
    expect(await handler(s3Event('edi/inbound/x.txt'))).toEqual({ outcome: 'ignored' });
    expect(await handler(s3Event(KEY, 'other-bucket'))).toEqual({ outcome: 'ignored' });
    await expect(handler({ 'detail-type': 'Object Deleted' })).rejects.toThrow();
    expect(s3mock.commandCalls(GetObjectCommand)).toHaveLength(0);
  });
  test('repeated delivery after the file was moved (NoSuchKey) is ignored; AccessDenied still throws', async () => {
    const { NoSuchKey } = await import('@aws-sdk/client-s3');
    s3mock.on(GetObjectCommand).rejectsOnce(new NoSuchKey({ message: 'gone', $metadata: {} }));
    expect(await handler(s3Event())).toEqual({ outcome: 'ignored' });
    const denied = Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
    s3mock.on(GetObjectCommand).rejects(denied);
    await expect(handler(s3Event())).rejects.toThrow('Access Denied');
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });
  test('destination keys keep the file name under the processing date', () => {
    expect(destinationKey(KEY, 'quarantined', new Date('2026-12-19T00:00:01Z'))).toBe('edi/quarantine/dt=2026-12-19/1500-0123456789ab.edi');
  });
});

describe('shipment detail merges equipment events (R3)', () => {
  beforeEach(() => ddb.reset());
  test('transport and equipment events in one timeline; internal fields are not returned; unknown items skipped', async () => {
    const s = shipment({ status: 'DEPARTED' });
    const transport = (t: string, code: 'DEPA' | 'ARRI', loc: string) => ({
      pk: s.pk, sk: `EVT#${t}#t${code}`, entity: 'TransportEvent',
      event: { eventID: `t-${code}`, eventType: 'TRANSPORT', eventClassifierCode: 'ACT', transportEventTypeCode: code, eventDateTime: t, eventCreatedDateTime: t,
        documentReferences: [{ documentReferenceType: 'BKG', documentReferenceValue: BOOKING }],
        transportCall: { UNLocationCode: loc, modeOfTransport: 'VESSEL', facilityTypeCode: 'POTE', carrierVoyageNumber: 'D042E', vessel: { vesselName: 'Demo Curlew' } } },
    });
    const equipment = (code: '386' | '390', t: string) => {
      const e = toEquipmentEvent(msg({ statusCode: code, eventAt: t }), s);
      return { pk: s.pk, sk: `EVT#${t}#${e.eventID}`, entity: 'EquipmentEvent', event: e, received_at: t, source_file: 'c'.repeat(64), late: false, synthetic: true };
    };
    ddb.on(QueryCommand).resolves({
      Items: [
        transport('2026-12-19T00:10:00Z', 'DEPA', 'IDBLW'),
        equipment('390', '2026-12-18T21:10:00Z'),
        s,
        equipment('386', '2026-12-18T14:10:00Z'),
        { pk: s.pk, sk: 'EVT#2026-12-18T00:00:00Z#zz', entity: 'SomethingNew', event: {} },
      ],
    });
    const d = await new ShipmentRepo(doc, 'tbl').getDetail(SID);
    expect(d?.events.map((e) => (e.eventType === 'TRANSPORT' ? e.transportEventTypeCode : e.equipmentEventTypeCode))).toEqual(['GTIN', 'LOAD', 'DEPA']);
    for (const e of d!.events) {
      expect(e).not.toHaveProperty('received_at');
      expect(e).not.toHaveProperty('late');
      expect(e).not.toHaveProperty('source_file');
    }
  });
});
