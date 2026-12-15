import { CURATED_DATABASE } from '../model';
import { SOURCES } from '../sources';
import { COFFEE_MA_WINDOW, COFFEE_MONTHS, FX_DAILY_DAYS } from './model';

/**
 * 儀表板的 Athena 查詢（P2f A1）。每個查詢只讀**一個分區**（最新快照），表名與欄名來自程式常數，
 * 唯一的變數是快照日期，先驗證格式才代入。
 * Dashboard queries: one partition each (the latest snapshot); the only variable is a validated date.
 *
 * - 數值用 `CAST(... AS varchar)` 取得十進位字串（不經過浮點數）；價格是 double → 先轉 `decimal(12,4)`，
 *   避免 Athena 把 double 印成科學記號。/ Values come back as decimal strings, never floats.
 * - 多取一段歷史給移動平均使用（第一個點也有完整的視窗）。/ Extra history so the first point has a full window.
 */
function assertDate(snapshot: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshot)) throw new Error('invalid snapshot date');
  return snapshot;
}

/** 匯率：最近 365 天＋移動平均需要的前段（多取 60 天）/ FX with lead-in for the moving average. */
export function fxSql(snapshot: string): string {
  const s = assertDate(snapshot);
  const t = `${CURATED_DATABASE}.${SOURCES['cbc-fx'].curatedTable}`;
  // 29 個營業日的前段約 41 天，加上春節等長假多取到 60 天 / ~41 calendar days of lead-in, 60 with long holidays.
  const lookback = FX_DAILY_DAYS + 60;
  return (
    `SELECT CAST(obs_date AS varchar) AS obs_date, CAST(ntd_per_usd AS varchar) AS ntd_per_usd FROM ${t} ` +
    `WHERE snapshot = '${s}' AND obs_date > date_add('day', -${lookback}, (SELECT max(obs_date) FROM ${t} WHERE snapshot = '${s}')) ` +
    `ORDER BY obs_date`
  );
}

/** 咖啡價格：最近 36 個月＋12 個月移動平均的前 11 個月 / Prices with 11 months of lead-in for the MA. */
export function coffeeSql(snapshot: string): string {
  const s = assertDate(snapshot);
  const t = `${CURATED_DATABASE}.${SOURCES['imf-pcps'].curatedTable}`;
  const lookback = COFFEE_MONTHS + COFFEE_MA_WINDOW - 1;
  return (
    `SELECT series, CAST(month AS varchar) AS month, CAST(CAST(usc_per_lb AS decimal(12,4)) AS varchar) AS usc_per_lb FROM ${t} ` +
    `WHERE snapshot = '${s}' AND month > date_add('month', -${lookback}, (SELECT max(month) FROM ${t} WHERE snapshot = '${s}')) ` +
    `ORDER BY series, month`
  );
}
