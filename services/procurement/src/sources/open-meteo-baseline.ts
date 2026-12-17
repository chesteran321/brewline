import { z } from 'zod';
import { OPEN_METEO_BASE, ORIGIN_POINTS, OriginPoint } from './open-meteo';

/**
 * 1991–2020 降雨基準的一次性回補（P2f A4，規格 §4、D5）。擷取函數的 `{source:"open-meteo", baseline:{lots}}` 模式。
 * One-off backfill for the 1991–2020 precipitation baseline.
 *
 * - **一個點一個請求**、只取 `precipitation_sum`、ERA5、`timezone=auto`（與每日擷取相同，日期是產地當地日）。
 * - 期間固定在程式裡（不由 payload 決定）：**1990-12-02** ～ 2020-12-31。多 30 天前段，讓 1991-01-01 的
 *   「到該日為止 30 天」也有完整視窗 → 每個 `month_day` 都是 30 年（規格修訂，2026-12-17 定案）。
 *   The range is fixed in code; 30 days of lead-in so every month_day has 30 full years.
 * - Open-Meteo 以 2 週為單位加權計次：每點約 10,988 ÷ 14 ≈ 785 次（官方說明；回應沒有用量標頭）。
 *   免費上限每小時 5,000、每日 10,000 → 每批最多 4 點、兩批不同小時、Dev 與 Prod 不同天。
 * - 寫到 `raw/open-meteo-baseline/dt=<UTC 日>/<lot>-<sha12>.jsonl.gz`：**不在** curate 規則的前綴
 *   `raw/open-meteo/dt=` 內 → 不會觸發 curate。同一天重跑同一份回應＝同一個鍵（覆寫）。
 * - 任何錯誤都丟出（同步呼叫的人看得到；不走隔離區與事件：一次性、手動）。
 */
export const BASELINE_FROM = '1990-12-02';
export const BASELINE_TO = '2020-12-31';
/** 基準期的第一天（之前的 30 天只當視窗前段）/ First day of the baseline period. */
export const BASELINE_PERIOD_START = '1991-01-01';
export const BASELINE_PREFIX = 'raw/open-meteo-baseline/';
export const BASELINE_RAW_TABLE = 'procurement_open_meteo_baseline';
/** 每批最多幾個點（計次上限，見上）/ Max points per invocation. */
export const BASELINE_MAX_LOTS = 4;

/** 兩個日期之間（含頭尾）的天數 / Days between two dates, inclusive. */
export function daysInclusive(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
}
/** 每點應有的筆數＝10,988（1990-12-02～2020-12-31）/ Rows expected per point. */
export const BASELINE_DAYS = daysInclusive(BASELINE_FROM, BASELINE_TO);

export const BaselineLotsSchema = z
  .array(z.enum(ORIGIN_POINTS.map((p) => p.lot_id) as [string, ...string[]]))
  .min(1)
  .max(BASELINE_MAX_LOTS)
  .refine((l) => new Set(l).size === l.length, 'duplicate lot');

export function baselinePoint(lotId: string): OriginPoint {
  const p = ORIGIN_POINTS.find((x) => x.lot_id === lotId);
  if (!p) throw new Error(`unknown lot ${lotId}`);
  return p;
}

export function baselineUrl(p: OriginPoint): string {
  const q = new URLSearchParams({
    latitude: String(p.lat),
    longitude: String(p.lon),
    start_date: BASELINE_FROM,
    end_date: BASELINE_TO,
    daily: 'precipitation_sum',
    timezone: 'auto',
    models: 'era5',
  });
  return `${OPEN_METEO_BASE}?${q.toString()}`;
}

const LocationSchema = z.object({
  daily_units: z.object({ precipitation_sum: z.literal('mm') }),
  daily: z.object({
    time: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
    precipitation_sum: z.array(z.number().nullable()),
  }),
});

export interface BaselineRow {
  readonly lot_id: string;
  readonly geonameid: string;
  readonly date: string;
  /** JSON 原始文字；null 保留 null（建基準表前的 DQ 會擋下）/ Raw text; nulls are kept and rejected by the normals DQ. */
  readonly precipitation_sum: string | null;
  readonly model: 'era5';
  readonly units: string;
  readonly retrieved_at: string;
  readonly source_url: string;
}

export type BaselineParse = { ok: true; rows: BaselineRow[] } | { ok: false; reason: 'http_payload_unparseable' | 'schema_mismatch' | 'incomplete_period' };

/**
 * 一個點的回應 → 列。日期必須剛好是 1990-12-02 起連續的 10,988 天（不連續、缺頭尾 → incomplete_period）。
 * One point's response → rows. Dates must be exactly the 10,988 consecutive days of the period.
 */
export function parseBaseline(body: string, p: OriginPoint, now: Date): BaselineParse {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'http_payload_unparseable' };
  }
  const loc = LocationSchema.safeParse(Array.isArray(json) && json.length === 1 ? json[0] : json);
  if (!loc.success) return { ok: false, reason: 'schema_mismatch' };
  const { time, precipitation_sum: precip } = loc.data.daily;
  if (precip.length !== time.length) return { ok: false, reason: 'schema_mismatch' };
  if (time.length !== BASELINE_DAYS || time[0] !== BASELINE_FROM || time.at(-1) !== BASELINE_TO) return { ok: false, reason: 'incomplete_period' };
  const start = Date.parse(`${BASELINE_FROM}T00:00:00Z`);
  for (let k = 0; k < time.length; k++) {
    if (Date.parse(`${time[k]}T00:00:00Z`) !== start + k * 86_400_000) return { ok: false, reason: 'incomplete_period' };
  }
  const common = { model: 'era5' as const, units: JSON.stringify(loc.data.daily_units), retrieved_at: now.toISOString(), source_url: OPEN_METEO_BASE };
  return {
    ok: true,
    rows: time.map((date, k) => ({
      lot_id: p.lot_id,
      geonameid: String(p.geonameid),
      date,
      precipitation_sum: precip[k] === null ? null : String(precip[k]),
      ...common,
    })),
  };
}

/** `raw/open-meteo-baseline/dt=<UTC 日>/<lot>-<sha12>.jsonl.gz` */
export function baselineKey(lotId: string, now: Date, responseSha: string): string {
  return `${BASELINE_PREFIX}dt=${now.toISOString().slice(0, 10)}/${lotId}-${responseSha.slice(0, 12)}.jsonl.gz`;
}
