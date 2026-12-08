import { createHash } from 'node:crypto';
import { CONSIGNOR_SIMULATED, DEMO_CARRIER_ID, EquipmentEventTypeCode, IftstaMessage } from '../../shipment/src/edi/model';
import { DCSA_TO_STATUS } from '../../shipment/src/edi/mapping';
import { renderIftsta } from '../../shipment/src/edi/render';
import { bookingReference, equipmentFor, shipmentIdFromKey } from '../../shipment/src/model';
import { ShipmentSeeds, seeds as defaultSeeds } from '../../shipment/src/seeds';
import { rng } from './generator';
import { DAY_MS, DWELL_MS, HOUR_MS, PlannedShipment, VoyageSettings, maxLifetimeMs, shipmentsDeparting } from './voyages';

/**
 * 模擬 IFTSTA 產生器（P2d-2，ADR-032 D12、SIM-F-007／008；規格 §4.5、D3、D7）。純函數：同樣的（種子、設定、時間窗）
 * 永遠得到同樣的檔名與位元組，所以重跑只是覆寫（解析器回 duplicate_file）。
 * Pure IFTSTA generator: the same (seed, settings, window) always yields the same keys and bytes.
 *
 * - 事件錨定在航程產生器的 etd／eta，落在港口停泊（12 小時，不壓縮）之內：
 *   GTIN etd−10 h、LOAD etd−3 h、DISC eta+2 h、GTOT eta+8 h，各加種子抖動 ±1 h（整分鐘）。
 * - 欄位全部由訂艙的冪等鍵推得：貨運 ID（伺服器同一個函數）、訂艙號、貨櫃號；地點＝航線 POL／POD。
 * - 一個事件一個檔（D3）；每個事件最多一種異常（D7）。
 * - startDate（UTC）之前的事件不產生（E12：不回補）。
 * - 時間窗與 dry-run 以 **UTC** 計（S3 key 的 dt= 是 UTC 日期；與 voyages dry-run 的台北日不同）。
 */

export const EDI_INBOUND_PREFIX = 'edi/inbound/';

export interface EdiFaultRates {
  readonly duplicate: number;
  readonly outOfOrder: number;
  readonly malformed: number;
  readonly late: number;
}

export interface EdiSettings {
  /** YYYY-MM-DD（UTC）：事件時間早於這天 00:00Z 的不產生 / No events before this UTC day. */
  readonly startDate: string;
  readonly faults: EdiFaultRates;
}

export type EdiFault = 'none' | 'duplicate' | 'outOfOrder' | 'malformed' | 'late';
/** 格式錯誤的三種壞法（§4.5）/ The three malformed variants. */
export type MalformedVariant = 'syntax_error' | 'unsupported_status' | 'reference_mismatch';
/** 解析器對這個檔的預期結果（M1／M4／M5 對照用）/ What the parser is expected to do with the file. */
export type ExpectedOutcome = 'archived' | 'duplicate_event' | 'quarantined';

export interface EdiFile {
  readonly key: string;
  readonly body: string;
  /** 寫出時刻（毫秒，UTC）/ When the simulator writes the file. */
  readonly emitAt: number;
  /** 事件發生時刻（毫秒，UTC）/ Event time carried in DTM 334. */
  readonly eventAt: number;
  readonly shipmentId: string;
  readonly code: EquipmentEventTypeCode;
  readonly fault: EdiFault;
  readonly variant?: MalformedVariant;
  readonly expected: ExpectedOutcome;
  /** 預期 late 標記（實際時間 > 24 h）/ Expected late flag. */
  readonly late: boolean;
}

/** 事件相對 etd／eta 的偏移（不可在開始產生後修改：會改變同一時間窗的內容）/ Offsets; never change once emitting. */
export const EVENT_OFFSETS: ReadonlyArray<{ code: EquipmentEventTypeCode; anchor: 'etd' | 'eta'; offsetMs: number }> = [
  { code: 'GTIN', anchor: 'etd', offsetMs: -10 * HOUR_MS },
  { code: 'LOAD', anchor: 'etd', offsetMs: -3 * HOUR_MS },
  { code: 'DISC', anchor: 'eta', offsetMs: 2 * HOUR_MS },
  { code: 'GTOT', anchor: 'eta', offsetMs: 8 * HOUR_MS },
];
export const JITTER_MS = HOUR_MS;
export const OUT_OF_ORDER_DELAY_MS = 10 * HOUR_MS;
export const LATE_DELAY_MS = { min: 25 * HOUR_MS, max: 30 * HOUR_MS } as const;
export const DUPLICATE_GAP_MS = 30 * 60_000;
/** 亂序只對這兩種（延後 10 h 必定晚於下一個事件）/ Out-of-order applies to these only. */
const OUT_OF_ORDER_CODES: readonly EquipmentEventTypeCode[] = ['GTIN', 'DISC'];
const MAX_FAULT_RATE = 0.1;
/** 最晚的寫出時刻相對 eta：GTOT +8 h＋抖動 1 h＋延遲 30 h＋重複 30 分 / Latest emit relative to eta. */
const MAX_EMIT_AFTER_ETA_MS = 8 * HOUR_MS + JITTER_MS + LATE_DELAY_MS.max + DUPLICATE_GAP_MS;
/** 最早的寫出時刻相對 etd / Earliest emit relative to etd. */
const MAX_EMIT_BEFORE_ETD_MS = 10 * HOUR_MS + JITTER_MS;

const minute = (ms: number) => Math.floor(ms / 60_000) * 60_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function checkEdiSettings(e: EdiSettings): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.startDate)) throw new Error('edi.startDate must be YYYY-MM-DD');
  const start = Date.parse(`${e.startDate}T00:00:00Z`);
  if (Number.isNaN(start)) throw new Error('edi.startDate is not a date');
  for (const [k, v] of Object.entries(e.faults)) {
    if (!(typeof v === 'number' && v >= 0 && v <= MAX_FAULT_RATE)) throw new Error(`edi.faults.${k} must be 0–${MAX_FAULT_RATE}`);
  }
  return start;
}

/** 依雜湊挑選異常；每個事件最多一種（D7）/ Pick at most one fault per event from a hash. */
export function faultFor(seed: string, faults: EdiFaultRates, shipmentId: string, code: EquipmentEventTypeCode): EdiFault {
  const r = rng(seed, 'edi-fault', shipmentId, code)();
  let edge = 0;
  for (const f of ['duplicate', 'outOfOrder', 'malformed', 'late'] as const) {
    edge += faults[f];
    if (r < edge) return f === 'outOfOrder' && !OUT_OF_ORDER_CODES.includes(code) ? 'none' : f;
  }
  return 'none';
}

export function ediKey(emitAt: number, body: string): string {
  const d = new Date(emitAt);
  const hhmm = `${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return `${EDI_INBOUND_PREFIX}dt=${d.toISOString().slice(0, 10)}/${hhmm}-${sha256(body).slice(0, 12)}.edi`;
}

/** 報文參考號與文件號（由內容決定；重複檔的文件號不同）/ Deterministic message and document numbers. */
function refs(shipmentId: string, code: EquipmentEventTypeCode, copy: string) {
  const h = sha256(`edi-ref|${shipmentId}|${code}|${copy}`).toUpperCase();
  return { messageRef: h.slice(0, 14), documentNumber: `SIM-${code}-${h.slice(14, 26)}` };
}

function malform(good: string, m: IftstaMessage, variant: MalformedVariant): string {
  switch (variant) {
    case 'syntax_error': // UNT 區段數錯 / Wrong segment count in UNT.
      return good.replace(/UNT\+13\+/, 'UNT+12+');
    case 'unsupported_status': // 391：Rec 24 有、MIG 不收 / A Rec 24 code outside the MIG.
      return good.replace(`STS+1+${m.statusCode}:24:6'`, "STS+1+391:24:6'");
    case 'reference_mismatch': // 訂艙號對不上 META / Booking reference does not match META.
      return renderIftsta({ ...m, bookingRef: bookingReference(`${m.shipmentRef}|mismatch`) });
  }
}

/** 一個貨運的所有 EDI 檔（已套用 startDate）/ All files for one planned shipment, after the start filter. */
export function ediFilesForShipment(seed: string, e: EdiSettings, p: PlannedShipment, sd: ShipmentSeeds = defaultSeeds()): EdiFile[] {
  const start = checkEdiSettings(e);
  const route = sd.routes.get(p.route_id);
  if (!route) throw new Error(`unknown route ${p.route_id}`);
  const shipmentId = shipmentIdFromKey(p.idempotencyKey);
  const bookingRef = bookingReference(shipmentId);
  const containerNumber = equipmentFor(shipmentId)[0]!.equipment_reference;
  const out: EdiFile[] = [];
  for (const ev of EVENT_OFFSETS) {
    const base = (ev.anchor === 'etd' ? p.etd : p.eta) + ev.offsetMs;
    const eventAt = minute(base + (rng(seed, 'edi-jitter', shipmentId, ev.code)() - 0.5) * 2 * JITTER_MS);
    if (eventAt < start) continue;
    const fault = faultFor(seed, e.faults, shipmentId, ev.code);
    const emitAt =
      fault === 'outOfOrder'
        ? eventAt + OUT_OF_ORDER_DELAY_MS
        : fault === 'late'
          ? minute(eventAt + LATE_DELAY_MS.min + rng(seed, 'edi-late', shipmentId, ev.code)() * (LATE_DELAY_MS.max - LATE_DELAY_MS.min))
          : eventAt;
    const message = (copy: string, issuedAt: number): IftstaMessage => ({
      ...refs(shipmentId, ev.code, copy),
      issuedAt: iso(issuedAt),
      shipmentRef: shipmentId,
      bookingRef,
      carrierId: DEMO_CARRIER_ID,
      consignorId: CONSIGNOR_SIMULATED,
      containerNumber,
      statusCode: DCSA_TO_STATUS[ev.code],
      location: ev.anchor === 'etd' ? route.pol.locode : route.pod.locode,
      eventAt: iso(eventAt),
      voyageNumber: p.carrier_voyage_number,
      vesselName: p.vessel_name,
    });
    const late = emitAt - eventAt > 24 * HOUR_MS;
    const common = { eventAt, shipmentId, code: ev.code, fault };
    const m = message('original', emitAt);
    const body = renderIftsta(m);
    out.push({ ...common, key: ediKey(emitAt, body), body, emitAt, expected: 'archived', late });
    if (fault === 'duplicate') {
      const at = emitAt + DUPLICATE_GAP_MS;
      const dup = renderIftsta(message('duplicate', at));
      out.push({ ...common, key: ediKey(at, dup), body: dup, emitAt: at, expected: 'duplicate_event', late: false });
    }
    if (fault === 'malformed') {
      const variants: readonly MalformedVariant[] = ['syntax_error', 'unsupported_status', 'reference_mismatch'];
      const variant = variants[Math.floor(rng(seed, 'edi-malformed', shipmentId, ev.code)() * variants.length)]!;
      const bad = malform(body, m, variant);
      out.push({ ...common, variant, key: ediKey(emitAt, bad), body: bad, emitAt, expected: 'quarantined', late: false });
    }
  }
  return out;
}

/**
 * 寫出時刻落在 [fromMs, toMs) 的檔（依時刻、key 排序）。
 * Files whose emit time falls in [fromMs, toMs), sorted by time then key.
 */
export function ediFilesForWindow(seed: string, s: VoyageSettings, e: EdiSettings, fromMs: number, toMs: number, sd: ShipmentSeeds = defaultSeeds()): EdiFile[] {
  checkEdiSettings(e);
  const ships = shipmentsDeparting(seed, s, fromMs - maxLifetimeMs(s, sd) - MAX_EMIT_AFTER_ETA_MS, toMs + MAX_EMIT_BEFORE_ETD_MS + DWELL_MS, sd);
  return ships
    .flatMap((p) => ediFilesForShipment(seed, e, p, sd))
    .filter((f) => f.emitAt >= fromMs && f.emitAt < toMs)
    .sort((a, b) => a.emitAt - b.emitAt || a.key.localeCompare(b.key));
}

export interface EdiDryRun {
  readonly date: string;
  readonly files: ReadonlyArray<{
    key: string;
    shipment_id: string;
    code: EquipmentEventTypeCode;
    event_at: string;
    fault: EdiFault;
    variant?: MalformedVariant;
    expected: ExpectedOutcome;
    late: boolean;
  }>;
  readonly counts: Readonly<Record<ExpectedOutcome, number>>;
  readonly hash: string;
}

/**
 * 一個 **UTC 日** 的 EDI 計畫（M1：與 edi/archive／quarantine 的 key 一對一比對）。本機與 Lambda 雜湊相同。
 * EDI plan for one UTC day; identical locally and in Lambda.
 */
export function ediDryRun(seed: string, s: VoyageSettings, e: EdiSettings, date: string, sd: ShipmentSeeds = defaultSeeds()): EdiDryRun {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`date must be YYYY-MM-DD, got ${date}`);
  const from = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(from)) throw new Error(`invalid date ${date}`);
  const files = ediFilesForWindow(seed, s, e, from, from + DAY_MS, sd);
  const counts: Record<ExpectedOutcome, number> = { archived: 0, duplicate_event: 0, quarantined: 0 };
  for (const f of files) counts[f.expected]++;
  return {
    date,
    files: files.map((f) => ({
      key: f.key,
      shipment_id: f.shipmentId,
      code: f.code,
      event_at: iso(f.eventAt),
      fault: f.fault,
      ...(f.variant ? { variant: f.variant } : {}),
      expected: f.expected,
      late: f.late,
    })),
    counts,
    hash: sha256(JSON.stringify(files.map((f) => [f.key, sha256(f.body)]))),
  };
}
