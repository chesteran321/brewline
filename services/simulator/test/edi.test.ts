import { createHash } from 'node:crypto';
import { parseIftsta } from '../../shipment/src/edi/mig';
import { checkAgainstShipment, equipmentEventId, isLate, toEquipmentEvent } from '../../shipment/src/edi/mapping';
import { bookingReference, equipmentFor, ShipmentItem } from '../../shipment/src/model';
import { routeForLot, seeds } from '../../shipment/src/seeds';
import { SimulatorConfigSchema } from '../src/config';
import {
  EdiSettings,
  EVENT_OFFSETS,
  checkEdiSettings,
  ediDryRun,
  ediFilesForShipment,
  ediFilesForWindow,
  ediKey,
  faultFor,
} from '../src/edi';
import { DAY_MS, DWELL_MS, HOUR_MS, POSITION_INTERVAL_MS, VoyageSettings, shipmentsDeparting, voyageDryRun } from '../src/voyages';

const sd = seeds();
const DEV_SEED = 'brewline-dev-sim-2026';
const PROD_SEED = 'brewline-prod-sim-2026';
const DEV_V: VoyageSettings = { timeScale: 24, startDate: '2026-11-23' };
const PROD_V: VoyageSettings = { timeScale: 1, startDate: '2026-11-23' };
const DEV_E: EdiSettings = { startDate: '2026-12-09', faults: { duplicate: 0.03, outOfOrder: 0.02, malformed: 0.01, late: 0.01 } };
const PROD_E: EdiSettings = { startDate: '2026-12-09', faults: { duplicate: 0, outOfOrder: 0, malformed: 0, late: 0 } };
const START = Date.parse('2026-12-09T00:00:00Z');

/** 伺服器建立的 META（與 shipment-repo 同一組函數）/ The META the booking API would create. */
function metaFor(shipmentId: string, lotId: string): ShipmentItem {
  const route = routeForLot(lotId, sd)!;
  return {
    shipment_id: shipmentId,
    pol: route.pol.locode,
    pod: route.pod.locode,
    carrier_booking_reference: bookingReference(shipmentId),
    equipment: equipmentFor(shipmentId),
    synthetic: true,
  } as unknown as ShipmentItem;
}

/** Dev 三個月（×24 → 大量貨運）的所有檔，用來檢查比例與性質 / All Dev files over a month. */
const devShips = shipmentsDeparting(DEV_SEED, DEV_V, START, START + 90 * DAY_MS, sd);
const devFiles = devShips.flatMap((p) => ediFilesForShipment(DEV_SEED, DEV_E, p, sd).map((f) => ({ f, p })));

describe('generator output parses with the A1 parser (round trip through the real MIG)', () => {
  test('every archived / duplicate file parses and passes the business checks against the server-built META', () => {
    const good = devFiles.filter(({ f }) => f.expected !== 'quarantined');
    expect(good.length).toBeGreaterThan(500);
    for (const { f, p } of good) {
      const r = parseIftsta(f.body);
      if (!r.ok) throw new Error(`${f.key}: ${r.reason}`);
      const meta = metaFor(f.shipmentId, p.lot_id);
      expect(checkAgainstShipment(r.message, meta)).toBeUndefined();
      const ev = toEquipmentEvent(r.message, meta);
      expect(ev.equipmentEventTypeCode).toBe(f.code);
      expect(ev.eventDateTime).toBe(new Date(f.eventAt).toISOString().replace('.000Z', 'Z'));
    }
  });

  test.each([
    ['syntax_error', 'syntax_error'],
    ['unsupported_status', 'unsupported_status'],
  ] as const)('malformed variant %s → parser reason %s', (variant, reason) => {
    const bad = devFiles.filter(({ f }) => f.variant === variant);
    expect(bad.length).toBeGreaterThan(0);
    for (const { f } of bad) expect(parseIftsta(f.body)).toEqual({ ok: false, reason });
  });

  test('malformed variant reference_mismatch parses but fails the booking-reference check', () => {
    const bad = devFiles.filter(({ f }) => f.variant === 'reference_mismatch');
    expect(bad.length).toBeGreaterThan(0);
    for (const { f, p } of bad) {
      const r = parseIftsta(f.body);
      if (!r.ok) throw new Error(r.reason);
      expect(checkAgainstShipment(r.message, metaFor(f.shipmentId, p.lot_id))).toBe('reference_mismatch');
    }
  });

  test('files are simulated (NAD+CZ) and carry no vessel id (SIMV-)', () => {
    for (const { f } of devFiles.slice(0, 200)) {
      expect(f.body).toContain("NAD+CZ+BREWLINE-DEMO-SIM'");
      expect(f.body).not.toContain('SIMV-');
    }
  });
});

describe('event times (§4.5)', () => {
  test.each([
    ['Dev', DEV_SEED, DEV_V, DEV_E],
    ['Prod', PROD_SEED, PROD_V, PROD_E],
  ] as const)('%s: GTIN < LOAD < etd ≤ eta < DISC < GTOT, all inside the 12 h port dwell, whole minutes', (_n, seed, v, e) => {
    const ships = shipmentsDeparting(seed, v, START + 2 * DAY_MS, START + 60 * DAY_MS, sd).slice(0, 80);
    expect(ships.length).toBeGreaterThan(5);
    for (const p of ships) {
      const fs = ediFilesForShipment(seed, e, p, sd).filter((f) => f.expected === 'archived');
      const at = Object.fromEntries(fs.map((f) => [f.code, f.eventAt]));
      expect(Object.keys(at).sort()).toEqual(['DISC', 'GTIN', 'GTOT', 'LOAD']);
      expect(at.GTIN!).toBeLessThan(at.LOAD!);
      expect(at.LOAD!).toBeLessThan(p.etd);
      expect(at.GTIN!).toBeGreaterThanOrEqual(p.etd - DWELL_MS);
      expect(at.DISC!).toBeGreaterThan(p.eta);
      expect(at.DISC!).toBeLessThan(at.GTOT!);
      expect(at.GTOT!).toBeLessThanOrEqual(p.eta + DWELL_MS);
      for (const t of Object.values(at)) expect(t % 60_000).toBe(0);
    }
  });

  test('startDate: no event before 2026-12-09T00:00Z; a later startDate drops more', () => {
    const ships = shipmentsDeparting(DEV_SEED, DEV_V, START - 3 * DAY_MS, START + 3 * DAY_MS, sd);
    const all = ships.flatMap((p) => ediFilesForShipment(DEV_SEED, DEV_E, p, sd));
    expect(all.length).toBeGreaterThan(0);
    for (const f of all) expect(f.eventAt).toBeGreaterThanOrEqual(START);
    const later = ships.flatMap((p) => ediFilesForShipment(DEV_SEED, { ...DEV_E, startDate: '2026-12-10' }, p, sd));
    expect(later.length).toBeLessThan(all.length);
  });
});

describe('fault injection (D7)', () => {
  test('Prod: all rates 0 → only normal files over two months', () => {
    const ships = shipmentsDeparting(PROD_SEED, PROD_V, START, START + 60 * DAY_MS, sd);
    const fs = ships.flatMap((p) => ediFilesForShipment(PROD_SEED, PROD_E, p, sd));
    expect(fs.length).toBeGreaterThan(ships.length * 4 - 4); // 只有最早一筆可能有事件早於 startDate / only the first may lose events to startDate
    expect(fs.every((f) => f.fault === 'none' && f.expected === 'archived' && !f.late)).toBe(true);
  });

  test('Dev: each event has at most one fault; observed rates are near the configured rates', () => {
    const events = new Map<string, Set<string>>();
    for (const { f } of devFiles) {
      const k = `${f.shipmentId}|${f.code}`;
      events.set(k, (events.get(k) ?? new Set()).add(f.fault));
    }
    for (const faults of events.values()) expect(faults.size).toBe(1);
    const n = events.size;
    expect(n).toBeGreaterThan(1500);
    const rate = (fault: string) => [...events.values()].filter((s) => s.has(fault)).length / n;
    expect(rate('duplicate')).toBeGreaterThan(0.015);
    expect(rate('duplicate')).toBeLessThan(0.045);
    expect(rate('outOfOrder')).toBeGreaterThan(0.003); // 只有 GTIN／DISC → 約 1% / GTIN and DISC only → about 1%
    expect(rate('outOfOrder')).toBeLessThan(0.02);
    expect(rate('malformed')).toBeGreaterThan(0.003);
    expect(rate('late')).toBeGreaterThan(0.003);
  });

  test('out-of-order: only GTIN / DISC, delayed 10 h, and written after the next event of the same shipment', () => {
    const ooo = devFiles.filter(({ f }) => f.fault === 'outOfOrder');
    expect(ooo.length).toBeGreaterThan(0);
    for (const { f } of ooo) {
      expect(['GTIN', 'DISC']).toContain(f.code);
      expect(f.emitAt - f.eventAt).toBe(10 * HOUR_MS);
      const next = devFiles.find(({ f: g }) => g.shipmentId === f.shipmentId && g.code === (f.code === 'GTIN' ? 'LOAD' : 'GTOT') && g.expected === 'archived');
      // 寫出時已晚於下一個事件的發生時間；下一個事件正常時，連寫出順序也顛倒
      // Written after the next event happened; when that event is normal, the files also arrive in reverse order.
      if (next) {
        expect(f.eventAt).toBeLessThan(next.f.eventAt);
        expect(f.emitAt).toBeGreaterThan(next.f.eventAt);
        if (next.f.fault === 'none') expect(f.emitAt).toBeGreaterThan(next.f.emitAt);
      }
      expect(f.late).toBe(false);
    }
  });

  test('late: written 25–30 real hours after the event; the parser marks it late', () => {
    const late = devFiles.filter(({ f }) => f.fault === 'late' && f.expected === 'archived');
    expect(late.length).toBeGreaterThan(0);
    for (const { f } of late) {
      expect(f.emitAt - f.eventAt).toBeGreaterThanOrEqual(25 * HOUR_MS);
      expect(f.emitAt - f.eventAt).toBeLessThanOrEqual(30 * HOUR_MS);
      expect(f.late).toBe(true);
      expect(isLate(new Date(f.emitAt), new Date(f.eventAt).toISOString())).toBe(true);
    }
    // 反向：其他檔都不 late / Negative: nothing else is late.
    expect(devFiles.filter(({ f }) => f.fault !== 'late' && f.late)).toHaveLength(0);
  });

  test('duplicate: a second file 30 min later, different bytes and document number, same DCSA eventID', () => {
    const dups = devFiles.filter(({ f }) => f.expected === 'duplicate_event');
    expect(dups.length).toBeGreaterThan(0);
    for (const { f, p } of dups) {
      const orig = devFiles.find(({ f: g }) => g.shipmentId === f.shipmentId && g.code === f.code && g.expected === 'archived')!.f;
      expect(f.emitAt - orig.emitAt).toBe(30 * 60_000);
      expect(f.body).not.toBe(orig.body);
      expect(f.key).not.toBe(orig.key);
      const a = parseIftsta(orig.body);
      const b = parseIftsta(f.body);
      if (!a.ok || !b.ok) throw new Error('parse');
      expect(a.message.documentNumber).not.toBe(b.message.documentNumber);
      const meta = metaFor(f.shipmentId, p.lot_id);
      expect(toEquipmentEvent(b.message, meta).eventID).toBe(toEquipmentEvent(a.message, meta).eventID);
      expect(toEquipmentEvent(a.message, meta).eventID).toBe(
        equipmentEventId(f.shipmentId, a.message.containerNumber, f.code, a.message.location, a.message.eventAt),
      );
    }
  });

  test('malformed: an extra bad file in the same window; the good file is still written', () => {
    const bad = devFiles.filter(({ f }) => f.expected === 'quarantined');
    for (const { f } of bad) {
      const good = devFiles.find(({ f: g }) => g.shipmentId === f.shipmentId && g.code === f.code && g.expected === 'archived')!.f;
      expect(Math.floor(good.emitAt / POSITION_INTERVAL_MS)).toBe(Math.floor(f.emitAt / POSITION_INTERVAL_MS));
      expect(f.key).not.toBe(good.key);
    }
    expect(new Set(bad.map(({ f }) => f.variant)).size).toBe(3);
  });

  test('negative: fault rates outside 0–0.1 and bad dates are rejected (generator and config schema)', () => {
    expect(() => checkEdiSettings({ ...DEV_E, faults: { ...DEV_E.faults, duplicate: 0.11 } })).toThrow(/0–0.1/);
    expect(() => checkEdiSettings({ ...DEV_E, faults: { ...DEV_E.faults, late: -0.01 } })).toThrow();
    expect(() => checkEdiSettings({ ...DEV_E, startDate: '2026-13-01' })).toThrow();
    const base = {
      poolSize: 40, initialActive: 30, ordersPerDay: { min: 2, max: 6 }, linesPerOrder: { min: 1, max: 3 }, kgPerLine: { min: 1, max: 5 },
      duplicateOrderRate: 0.02, seed: 's', activationStartMonth: '2026-11',
    };
    expect(() => SimulatorConfigSchema.parse({ ...base, voyages: DEV_V, edi: DEV_E })).not.toThrow();
    expect(() => SimulatorConfigSchema.parse({ ...base, voyages: DEV_V, edi: { ...DEV_E, faults: { ...DEV_E.faults, malformed: 0.2 } } })).toThrow();
    expect(() => SimulatorConfigSchema.parse({ ...base, edi: DEV_E })).toThrow(/edi requires voyages/);
    expect(() => SimulatorConfigSchema.parse({ ...base, voyages: DEV_V, edi: { ...DEV_E, extra: 1 } })).toThrow();
  });

  test('faultFor is deterministic and code-aware', () => {
    expect(faultFor(DEV_SEED, DEV_E.faults, 'sh_X', 'GTIN')).toBe(faultFor(DEV_SEED, DEV_E.faults, 'sh_X', 'GTIN'));
    const zero = { duplicate: 0, outOfOrder: 0, malformed: 0, late: 0 };
    expect(faultFor(DEV_SEED, zero, 'sh_X', 'GTIN')).toBe('none');
    // 亂序 100%：LOAD／GTOT 不會亂序 / 100% out-of-order still leaves LOAD and GTOT alone.
    const allOoo = { ...zero, outOfOrder: 1 };
    expect(faultFor(DEV_SEED, allOoo, 'sh_X', 'GTIN')).toBe('outOfOrder');
    expect(faultFor(DEV_SEED, allOoo, 'sh_X', 'LOAD')).toBe('none');
  });
});

describe('windows, keys and dry run (D3, M1)', () => {
  test('48 half-hour windows of a UTC day are exactly the day dry run (no file lost or doubled)', () => {
    const date = '2026-12-12';
    const day = ediDryRun(DEV_SEED, DEV_V, DEV_E, date, sd);
    const from = Date.parse(`${date}T00:00:00Z`);
    const keys: string[] = [];
    for (let w = from; w < from + DAY_MS; w += POSITION_INTERVAL_MS) keys.push(...ediFilesForWindow(DEV_SEED, DEV_V, DEV_E, w, w + POSITION_INTERVAL_MS, sd).map((f) => f.key));
    expect(keys).toEqual(day.files.map((f) => f.key));
    expect(day.files.length).toBeGreaterThan(5);
    expect(day.counts.archived + day.counts.duplicate_event + day.counts.quarantined).toBe(day.files.length);
    for (const k of keys) expect(k).toMatch(new RegExp(`^edi/inbound/dt=${date}/\\d{4}-[0-9a-f]{12}\\.edi$`));
  });

  test('same inputs → same keys, bytes and hash (re-run overwrites; parser answers duplicate_file)', () => {
    const w = Date.parse('2026-12-12T06:00:00Z');
    const a = ediFilesForWindow(DEV_SEED, DEV_V, DEV_E, w, w + DAY_MS, sd);
    const b = ediFilesForWindow(DEV_SEED, DEV_V, DEV_E, w, w + DAY_MS, sd);
    expect(b).toEqual(a);
    expect(ediDryRun(DEV_SEED, DEV_V, DEV_E, '2026-12-12', sd).hash).toBe(ediDryRun(DEV_SEED, DEV_V, DEV_E, '2026-12-12', sd).hash);
    // 反向：不同種子 → 不同計畫 / Negative: another seed gives another plan.
    expect(ediDryRun(PROD_SEED, DEV_V, DEV_E, '2026-12-12', sd).hash).not.toBe(ediDryRun(DEV_SEED, DEV_V, DEV_E, '2026-12-12', sd).hash);
  });

  test('key = dt=<UTC date of emit>/<HHmm>-<sha256(body)[0:12]>.edi', () => {
    const body = "UNH+X'";
    const at = Date.parse('2026-12-09T23:50:00Z');
    expect(ediKey(at, body)).toBe(`edi/inbound/dt=2026-12-09/2350-${createHash('sha256').update(body).digest('hex').slice(0, 12)}.edi`);
  });

  test('dry run before startDate is empty; a Prod day has only archived files', () => {
    expect(ediDryRun(DEV_SEED, DEV_V, DEV_E, '2026-12-08', sd).files).toHaveLength(0);
    const prod = ediDryRun(PROD_SEED, PROD_V, PROD_E, '2026-12-19', sd);
    expect(prod.counts.duplicate_event + prod.counts.quarantined).toBe(0);
  });

  test('negative: malformed dry-run dates are rejected', () => {
    expect(() => ediDryRun(DEV_SEED, DEV_V, DEV_E, '2026/12/12', sd)).toThrow();
  });
});

describe('§11-8: the P2b voyage plan is unchanged by P2d-2', () => {
  // A2 開工前（main bee912a）以同一函數算出的雜湊 / Hashes computed on main bee912a before any A2 change.
  const BASELINE: Record<string, string> = {
    'brewline-dev-sim-2026|2026-12-09': 'c53587508e8a52b6414ef7e7a59e56e44645c2697bd5e8a22a7a793f40e65fcb',
    'brewline-dev-sim-2026|2026-12-10': 'ea12ce9280375666f1ced20883dfc4caa1e393f40683a5337bb12dbbeb9f5ddc',
    'brewline-dev-sim-2026|2026-12-19': '3a7f9723a24b25b80a400e626978c38aac990af2c36a5794c048b2fe6705b05d',
    'brewline-prod-sim-2026|2026-12-09': '33d76429f1c1137ff417840678115f9d064cb8959e8a22a5cad7465ca1931262',
    'brewline-prod-sim-2026|2026-12-10': '67881028644a2714c5c581ac62430c2c99b000b0f520c63e706e902e7c4c232c',
    'brewline-prod-sim-2026|2026-12-19': '577506b18c73891ae9ac3bd01f76004a4b4a3d4a95f56d8f61455e1c8976e655',
  };
  test.each(Object.entries(BASELINE))('%s', (k, hash) => {
    const [seed, date] = k.split('|') as [string, string];
    expect(voyageDryRun(seed, seed === DEV_SEED ? DEV_V : PROD_V, date!, sd).hash).toBe(hash);
  });

  test('event offsets are the spec values (changing them changes emitted files)', () => {
    expect(EVENT_OFFSETS.map((o) => [o.code, o.anchor, o.offsetMs / HOUR_MS])).toEqual([
      ['GTIN', 'etd', -10],
      ['LOAD', 'etd', -3],
      ['DISC', 'eta', 2],
      ['GTOT', 'eta', 8],
    ]);
  });
});

