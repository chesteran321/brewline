import { z } from 'zod';
import type { AdapterResult, Injection, RawCommon } from '../model';

/**
 * 央行「銀行間市場新臺幣對美元收盤匯率」（DS-05，data.gov.tw dataset 7232，政府資料開放授權條款第 1 版）。
 * CBC interbank NTD/USD closing rate (DS-05).
 *
 * WebAPI 回傳 2008 年起的完整 JSON 陣列 `[{"日期":"YYYYMMDD","NTD_USD":"33.096"}, …]`（約 170 KB，免 key）。
 * 規格 D2：只把陣列拆成一行一筆、欄名改成 ASCII，**數值保留原始字串**；平常只寫最近 31 天，`backfill` 寫完整歷史。
 * The API returns the full history; we split it into lines, rename keys to ASCII, keep values as strings, and
 * write only the last 31 days unless backfilling.
 */
export const CBC_FX_URL = 'https://cpx.cbc.gov.tw/api/OpenData/FTDOpenData_Day';
export const CBC_FX_SOURCE_ID = 'DS-05';
export const CBC_FX_WINDOW_DAYS = 31;

/** 顯名（政府資料開放授權條款附件格式）/ Attribution in the licence's prescribed form. */
export const CBC_FX_ATTRIBUTION =
  '中央銀行 銀行間市場新臺幣對美元收盤匯率（data.gov.tw/dataset/7232）。此開放資料依政府資料開放授權條款（Open Government Data License）進行公眾釋出，使用者於遵守本條款各項規定之前提下，得利用之。政府資料開放授權條款：https://data.gov.tw/license';
export const CBC_FX_LICENSE = 'Open Government Data License, version 1.0 (Taiwan)';

const ItemSchema = z.object({
  日期: z.string().regex(/^\d{8}$/),
  // 格式只檢查「是數字字串」；範圍（20–50）在 curate 的 SQL DQ 檢查（D5）/ Range is checked by the curate SQL.
  NTD_USD: z.string().regex(/^\d{1,4}(\.\d{1,8})?$/),
});
const PayloadSchema = z.array(z.unknown());

export interface CbcFxRow extends RawCommon {
  readonly date: string;
  readonly ntd_usd: string;
}

export interface AdapterOptions {
  readonly now: Date;
  readonly backfill: boolean;
  readonly injected: boolean;
}

/** `YYYYMMDD` 是否在「今天（UTC）往前 windowDays 天」之內 / Within the last windowDays (UTC). */
export function inWindow(yyyymmdd: string, now: Date, windowDays: number): boolean {
  const start = new Date(now.getTime() - windowDays * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
  return yyyymmdd >= start;
}

export function parseCbcFx(body: string, opts: AdapterOptions): AdapterResult<CbcFxRow> {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'http_payload_unparseable' };
  }
  const arr = PayloadSchema.safeParse(json);
  if (!arr.success) return { ok: false, reason: 'schema_mismatch' };
  if (arr.data.length === 0) return { ok: false, reason: 'empty_payload' };
  const items: Array<z.infer<typeof ItemSchema>> = [];
  for (const raw of arr.data) {
    const r = ItemSchema.safeParse(raw);
    if (!r.success) return { ok: false, reason: 'schema_mismatch' };
    items.push(r.data);
  }
  const common = {
    ingest_source: 'cbc-fx' as const,
    retrieved_at: opts.now.toISOString(),
    source_url: CBC_FX_URL,
    backfill: opts.backfill ? ('true' as const) : ('false' as const),
    injected: opts.injected ? ('true' as const) : ('false' as const),
  };
  const rows = items
    .filter((i) => opts.backfill || opts.injected || inWindow(i.日期, opts.now, CBC_FX_WINDOW_DAYS))
    .map((i) => ({ date: i.日期, ntd_usd: i.NTD_USD, ...common }));
  if (rows.length === 0) return { ok: false, reason: 'empty_payload' };
  return { ok: true, rows };
}

/**
 * Dev 注入用的假回應（D8；不連外部）。日期用 1999 年：萬一 DQ 沒擋下，也不會和真實日期混在一起。
 * Fake responses for Dev injection (no network). Dates are in 1999 so they never mix with real ones.
 * - malformed：截斷的 JSON → 擷取層隔離 / truncated JSON → quarantined at ingest
 * - out_of_range：格式正確、數值 3.3 → curate 的範圍檢查隔離 / valid format, value out of range
 * - duplicate：同一天兩個不同的值 → curate 的衝突重複檢查隔離 / same date, two values
 */
export function cbcFxInjection(kind: Injection): string {
  switch (kind) {
    case 'malformed':
      return '[{"日期":"19990104","NTD_USD":"32.6';
    case 'out_of_range':
      return JSON.stringify([{ 日期: '19990104', NTD_USD: '3.3' }]);
    case 'duplicate':
      return JSON.stringify([
        { 日期: '19990104', NTD_USD: '32.600' },
        { 日期: '19990104', NTD_USD: '32.900' },
      ]);
  }
}
