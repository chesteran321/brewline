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

export interface WeatherBlock {
  readonly status: 'ok' | 'source_not_enabled' | 'baseline_missing';
  readonly baseline: string;
  readonly attribution: string;
}

export interface Dashboard {
  readonly schema: typeof DASHBOARD_SCHEMA;
  readonly generated_at: string;
  readonly env: string;
  readonly fx: FxBlock;
  readonly coffee_price: CoffeeBlock;
  readonly weather_anomaly: WeatherBlock;
  /** 各來源用的最新快照日期；沒有啟用或沒有快照 → null / Latest snapshot per source, or null. */
  readonly sources: { readonly fx_snapshot: string | null; readonly coffee_snapshot: string | null; readonly weather_snapshot: string | null };
}
