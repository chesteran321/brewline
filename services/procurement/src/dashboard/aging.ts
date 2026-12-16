import { seeds } from '../../../shipment/src/seeds';
import { ORIGIN_POINTS } from '../sources/open-meteo';
import { Dashboard, GreenAgingBlock, GreenLot, INTAKE_BASIS } from './model';

/**
 * 生豆老化判斷（P2f A3，規格 2026-12-15 §5、D6／D7）。純函數：不碰 AWS。
 * Green-lot aging (pure functions only).
 *
 * - 批次清單＝`origins.json` 的 8 個批次（Dev 測試批次 L-9999 不在裡面）。
 * - 不在 `lot-routes.json` → `no_intake_record`（國產批次 L-2026-008，沒有海運）。
 * - 在庫月數＝台北日期的**整月差**（同 P2e `monthsBetween`：只看年月，不看日）；`> 門檻` 才算老化。
 * - D7：只有「這次老化、上一份 `dashboard.json` 沒有老化」的批次才通知；上一份不存在或沒有這個區塊 → 視為沒有。
 */

/** 台北時區固定 UTC+8（台灣不實施日光節約時間）/ Taipei is UTC+8 all year. */
const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** 批次的抵達（推定入庫）/ A lot's latest arrival (estimated intake). */
export interface Arrival {
  /** UTC 時間戳 / UTC timestamp. */
  readonly ata: string;
  readonly synthetic: boolean;
}

export interface ArrivalReader {
  /** `now` 以前最後一筆已抵達的貨運；沒有 → undefined / Latest arrival at or before `now`. */
  lastArrival(lotId: string, now: Date): Promise<Arrival | undefined>;
}

/** 時間 → 台北日期 YYYY-MM-DD / Instant → Taipei calendar date. */
export function taipeiDate(t: Date | string): string {
  const ms = typeof t === 'string' ? Date.parse(t) : t.getTime();
  if (Number.isNaN(ms)) throw new Error('invalid timestamp');
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

/** 兩個日期的整月差（只看年月）/ Whole-month difference between two dates (year and month only). */
export function monthsInStock(fromDate: string, toDate: string): number {
  if (!ISO_DATE.test(fromDate) || !ISO_DATE.test(toDate)) throw new Error('invalid date');
  const idx = (d: string) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1;
  return idx(toDate) - idx(fromDate);
}

/** 門檻（config `procurement.agingThresholdMonths`）必須是 1–36 的整數 / Threshold must be an integer 1–36. */
export function parseThreshold(v: string | undefined): number {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n < 1 || n > 36) throw new Error('AGING_THRESHOLD_MONTHS must be an integer 1–36');
  return n;
}

/** 要判斷的批次（origins.json 的順序）/ Lots to evaluate, in origins.json order. */
export function agingLotIds(): string[] {
  return ORIGIN_POINTS.map((p) => p.lot_id);
}

export function hasSeaLeg(lotId: string): boolean {
  return seeds().lotRoutes.has(lotId);
}

/** 一個批次的結果 / One lot's entry. */
export function greenLot(lotId: string, seaLeg: boolean, arrival: Arrival | undefined, now: Date, threshold: number): GreenLot {
  if (!seaLeg) return { lot_id: lotId, status: 'no_intake_record', aging: false };
  if (!arrival) return { lot_id: lotId, status: 'no_arrival_yet', aging: false };
  const last = taipeiDate(arrival.ata);
  const months = monthsInStock(last, taipeiDate(now));
  return { lot_id: lotId, status: 'ok', last_arrival_date: last, months_in_stock: months, aging: months > threshold, synthetic: arrival.synthetic };
}

/** 讀每個有海運的批次 → 整個區塊（批次依序讀，最多 7 個）/ Reads each sea lot in order → the block. */
export async function greenAgingBlock(reader: ArrivalReader, now: Date, threshold: number): Promise<GreenAgingBlock> {
  const lots: GreenLot[] = [];
  for (const id of agingLotIds()) {
    const sea = hasSeaLeg(id);
    lots.push(greenLot(id, sea, sea ? await reader.lastArrival(id, now) : undefined, now, threshold));
  }
  return { status: 'ok', threshold_months: threshold, intake_basis: INTAKE_BASIS, lots };
}

/** 上一份 JSON 中老化的批次；沒有檔案或沒有這個區塊（A1／A2 的檔案）→ 空集合 / Lots aging in the previous file. */
export function previouslyAging(previous: Pick<Dashboard, 'green_aging'> | undefined): Set<string> {
  return new Set((previous?.green_aging?.lots ?? []).filter((l) => l.aging === true).map((l) => l.lot_id));
}

/** D7：這次老化、上一份沒有老化 → 要通知的批次 / Lots that crossed the threshold since the previous file. */
export function newlyAging(block: GreenAgingBlock, previous: Pick<Dashboard, 'green_aging'> | undefined): Extract<GreenLot, { status: 'ok' }>[] {
  const before = previouslyAging(previous);
  return block.lots.filter((l): l is Extract<GreenLot, { status: 'ok' }> => l.status === 'ok' && l.aging && !before.has(l.lot_id));
}
