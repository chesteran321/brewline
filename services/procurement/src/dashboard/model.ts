/**
 * 採購儀表板的預先計算結果（P2f，規格 2026-12-15 §1、D1）。
 * Pre-computed procurement dashboard (P2f).
 *
 * 每日由 `procurement-analytics` 函數寫成一個固定鍵的 JSON；staff API 只讀這個檔（ADR-032 D10：請求路徑不跑 Athena）。
 * Written daily to one fixed key by the analytics function; the staff API only reads this file.
 *
 * - 數值一律是**十進位字串**（匯率 `decimal(10,4)`、價格 `decimal(12,4)`）：到岸成本要用十進位運算（D4），
 *   JSON 的 number 會變成浮點數。/ Values are decimal strings: landed cost uses decimal arithmetic.
 * - 不含租戶、訂單、貨運識別碼（RSK-019 的原則延伸到內部 JSON）。/ No tenant, order or shipment identifiers.
 */

/** 固定的物件鍵（IAM 只允許這一個鍵）/ The one key the IAM policy allows. */
export const SERVING_KEY = 'analytics/serving/procurement/dashboard.json';
export const DASHBOARD_SCHEMA = 1;

/** 匯率：最近 365 天、30 個營業日移動平均 / FX: last 365 days, 30-business-day moving average. */
export const FX_DAILY_DAYS = 365;
export const FX_MA_WINDOW = 30;
/** 價格：最近 36 個月、12 個月移動平均（PRC-F-005）/ Prices: last 36 months, 12-month moving average. */
export const COFFEE_MONTHS = 36;
export const COFFEE_MA_WINDOW = 12;
/** 小數位數（與 curated 表的 decimal 相同）/ Decimal places, as in the curated tables. */
export const SCALE = 4;

export const BASELINE_PERIOD = '1991-2020';

/** IMF 序列代碼 → 儀表板名稱 / IMF series code → dashboard name. */
export const COFFEE_SERIES = { PCOFFOTM: 'arabica', PCOFFROB: 'robusta' } as const;
export type CoffeeSeriesCode = keyof typeof COFFEE_SERIES;
export type CoffeeSeriesName = (typeof COFFEE_SERIES)[CoffeeSeriesCode];

/**
 * 區塊狀態：`source_not_enabled`＝這個環境沒有啟用來源（例：Prod 在 IMF 書面確認前，D2）；
 * `no_data`＝有啟用但還沒有快照；`baseline_missing`＝天氣基準表還沒建立（A4 之前）。
 * Block status; `source_not_enabled` means the source is off in this environment (e.g. IMF in Prod).
 */
export type BlockStatus = 'ok' | 'source_not_enabled' | 'no_data' | 'baseline_missing';

/** `[日期或月份, 十進位字串]` / `[date or month, decimal string]`. */
export type Point = readonly [string, string];

export interface FxBlock {
  readonly status: 'ok' | 'no_data';
  readonly latest?: { readonly obs_date: string; readonly ntd_per_usd: string };
  readonly daily?: readonly Point[];
  readonly ma30?: readonly Point[];
  readonly attribution: string;
}

export interface CoffeeSeries {
  readonly code: CoffeeSeriesCode;
  readonly latest: { readonly month: string; readonly usc_per_lb: string };
  readonly monthly: readonly Point[];
  readonly ma12: readonly Point[];
}

export interface CoffeeBlock {
  readonly status: 'ok' | 'source_not_enabled' | 'no_data';
  readonly unit: 'US cents per pound';
  readonly series?: Readonly<Record<CoffeeSeriesName, CoffeeSeries>>;
  readonly attribution: string;
}

/** 基準表（A4）/ The 1991–2020 normals table. */
export const NORMALS_TABLE = 'origin_precip_normals';
export const NORMALS_PREFIX = `analytics/${NORMALS_TABLE}/`;
/** 每點 365 個 `month_day`（2/29 不當結束日）× 30 年 / 365 month_days per point, 30 years each. */
export const NORMALS_DAYS_PER_LOT = 365;
export const NORMALS_YEARS = 30;
/** 實際值：最後 30 個觀測日；最近 30 個日曆天少於 25 筆 → insufficient_data / Window and minimum observations. */
export const WEATHER_WINDOW_DAYS = 30;
export const WEATHER_MIN_OBS = 25;
/** 基準 < 1 mm（乾季）→ 不算百分比，只給 mm 差 / Dry season: no percentage below 1 mm. */
export const DRY_SEASON_MM = '1';

/**
 * 每個批次的天氣異常（A4，規格 §4）。數值是十進位字串（mm、% 都是 1 位小數）。
 * Per-lot weather anomaly; decimal strings with one place.
 */
export type WeatherLot =
  | {
      readonly lot_id: string;
      readonly status: 'ok';
      readonly last_obs_date: string;
      readonly precip_30d_mm: string;
      readonly normal_30d_mm: string;
      readonly diff_mm: string;
      /** 基準 < 1 mm → null / null in the dry season. */
      readonly anomaly_pct: string | null;
    }
  | { readonly lot_id: string; readonly status: 'insufficient_data'; readonly last_obs_date: string; readonly obs_in_30d: number }
  | { readonly lot_id: string; readonly status: 'baseline_missing'; readonly last_obs_date: string }
  | { readonly lot_id: string; readonly status: 'no_data' };

export interface WeatherBlock {
  /** 每個有資料的批次都沒有基準 → baseline_missing（A4 回補前、Prod 回補前）/ No lot has a baseline yet. */
  readonly status: 'ok' | 'source_not_enabled' | 'baseline_missing' | 'no_data';
  readonly baseline: string;
  readonly attribution: string;
  readonly window_days?: number;
  readonly lots?: readonly WeatherLot[];
}

/**
 * 生豆老化（P2f A3，D6／D7）。「入庫」是**推定**：每個批次最後一筆已抵達貨運的 `ata`（同 P2c G1）；沒有公斤數、沒有入庫紀錄。
 * Green-lot aging. "Intake" is estimated as the ata of the lot's latest arrived shipment; there is no stock ledger.
 *
 * - `ok`：有抵達紀錄 → `last_arrival_date`（台北日期）、`months_in_stock`（整月差）、`aging`（> 門檻）。
 * - `no_arrival_yet`：有海運航線但還沒有抵達的貨運。
 * - `no_intake_record`：沒有海運航線（國產批次 L-2026-008）。
 * 每一筆都有 `aging`（後兩種一律 false），讀的人不必判斷狀態。/ Every entry carries `aging` (false unless `ok`).
 */
export const INTAKE_BASIS = 'estimated: ata of the latest arrived shipment';

export type GreenLot =
  | {
      readonly lot_id: string;
      readonly status: 'ok';
      readonly last_arrival_date: string;
      readonly months_in_stock: number;
      readonly aging: boolean;
      readonly synthetic: boolean;
    }
  | { readonly lot_id: string; readonly status: 'no_arrival_yet' | 'no_intake_record'; readonly aging: false };

export interface GreenAgingBlock {
  readonly status: 'ok';
  readonly threshold_months: number;
  readonly intake_basis: typeof INTAKE_BASIS;
  readonly lots: readonly GreenLot[];
}

export interface Dashboard {
  readonly schema: typeof DASHBOARD_SCHEMA;
  readonly generated_at: string;
  readonly env: string;
  readonly fx: FxBlock;
  readonly coffee_price: CoffeeBlock;
  readonly weather_anomaly: WeatherBlock;
  /** A3 起才有；A1／A2 產生的檔案沒有這個區塊 / Present from A3 on; older files lack it. */
  readonly green_aging?: GreenAgingBlock;
  /** 各來源用的最新快照日期；沒有啟用或沒有快照 → null / Latest snapshot per source, or null. */
  readonly sources: { readonly fx_snapshot: string | null; readonly coffee_snapshot: string | null; readonly weather_snapshot: string | null };
}
