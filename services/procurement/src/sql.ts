import { CURATED_DATABASE, RAW_DATABASE, SourceId, curatedPrefix } from './model';
import { SOURCES } from './sources';
import { IMF_PCPS_WINDOW_MONTHS } from './sources/imf-pcps';

/**
 * curate 狀態機的 SQL 範本（規格 §3.4、D3／D4／D5）。CDK 把範本寫死在狀態機定義裡；執行時只代入 `dt`（來自 S3 key，
 * 狀態機先驗證格式）。單元測試用 `render()` 代入值後檢查。
 * SQL templates baked into the curate state machine. Only `dt` (from the S3 key, validated first) is substituted
 * at run time. Unit tests render them with `render()`.
 *
 * - DQ：對「當天的 raw」回傳一列違規數。任何一個 > 0 → 隔離觸發的那個 raw 物件、不產生新快照。
 *   重複鍵：值相同 → 去重（不算違規，docs/12 §6）；同一個 key 不同值 → conflicting_duplicate。
 *   `injected = 'true'`（Dev 注入）一律算違規（安全網，原因仍回報真正被抓到的檢查）。
 * - UNLOAD：新快照＝早於 dt 的最新快照 ∪ 當天 raw，同一個 key 取 `retrieved_at` 最新的一筆 → 寫到空的 `snapshot=<dt>/`。
 * DQ returns one row of violation counts; UNLOAD rebuilds the snapshot from the previous one plus the day's raw.
 */

/** 範本中的佔位字串（不會出現在 SQL 其他地方）/ Placeholders that appear nowhere else in the SQL. */
export const DT_MARKER = '@@DT@@';
export const BUCKET_MARKER = '@@BUCKET@@';

/** DQ 結果欄位的順序＝狀態機判斷的優先順序 / Column order = the order the state machine checks them. */
export const DQ_COLUMNS = [
  ['n_rows', 'no_rows'],
  ['n_null', 'null_values'],
  ['n_bad_date', 'bad_date'],
  ['n_out_of_range', 'out_of_range'],
  ['n_conflict', 'conflicting_duplicate'],
  ['n_jump', 'jump_exceeded'],
  ['n_injected', 'injected'],
] as const;

export interface CurateSql {
  readonly table: string;
  readonly dq: string;
  readonly unload: string;
}

const CBC_FX_RANGE = { min: 20, max: 50 } as const;
/** 日變動上限（規格 §3.4 預設）/ Max day-over-day change. */
const CBC_FX_MAX_JUMP = 0.05;

function cbcFx(): CurateSql {
  const spec = SOURCES['cbc-fx'];
  const raw = `${RAW_DATABASE}.${spec.rawTable}`;
  const cur = `${CURATED_DATABASE}.${spec.curatedTable}`;
  const prevSnapshot = `(SELECT max(snapshot) FROM ${cur} WHERE snapshot < '${DT_MARKER}')`;
  const dq = [
    'WITH cand AS (',
    `  SELECT date, ntd_usd, injected, try(CAST(date_parse(date, '%Y%m%d') AS date)) AS obs_date, try_cast(ntd_usd AS decimal(10,4)) AS v`,
    `  FROM ${raw} WHERE dt = '${DT_MARKER}'`,
    '), prev AS (',
    `  SELECT obs_date, ntd_per_usd AS v FROM ${cur} WHERE snapshot = ${prevSnapshot}`,
    '), seq AS (',
    "  SELECT obs_date, max(v) AS v, 'c' AS src FROM cand WHERE obs_date IS NOT NULL AND v IS NOT NULL GROUP BY obs_date",
    '  UNION ALL',
    "  SELECT obs_date, v, 'p' AS src FROM prev WHERE obs_date NOT IN (SELECT obs_date FROM cand WHERE obs_date IS NOT NULL)",
    '), lagged AS (',
    '  SELECT src, v, lag(v) OVER (ORDER BY obs_date) AS pv FROM seq',
    ')',
    'SELECT',
    '  (SELECT count(*) FROM cand) AS n_rows,',
    '  (SELECT count_if(date IS NULL OR ntd_usd IS NULL) FROM cand) AS n_null,',
    '  (SELECT count_if(date IS NOT NULL AND obs_date IS NULL) FROM cand) AS n_bad_date,',
    `  (SELECT count_if(ntd_usd IS NOT NULL AND (v IS NULL OR v < ${CBC_FX_RANGE.min} OR v > ${CBC_FX_RANGE.max})) FROM cand) AS n_out_of_range,`,
    '  (SELECT count(*) FROM (SELECT date FROM cand GROUP BY date HAVING count(DISTINCT ntd_usd) > 1)) AS n_conflict,',
    `  (SELECT count_if(src = 'c' AND pv IS NOT NULL AND abs(CAST(v AS double) - CAST(pv AS double)) / CAST(pv AS double) > ${CBC_FX_MAX_JUMP}) FROM lagged) AS n_jump,`,
    "  (SELECT count_if(injected = 'true') FROM cand) AS n_injected",
  ].join('\n');
  const unload = [
    'UNLOAD (',
    '  SELECT obs_date, ntd_per_usd, retrieved_at FROM (',
    '    SELECT obs_date, ntd_per_usd, retrieved_at, row_number() OVER (PARTITION BY obs_date ORDER BY retrieved_at DESC) AS rn FROM (',
    `      SELECT obs_date, ntd_per_usd, retrieved_at FROM ${cur} WHERE snapshot = ${prevSnapshot}`,
    '      UNION ALL',
    "      SELECT CAST(date_parse(date, '%Y%m%d') AS date), CAST(ntd_usd AS decimal(10,4)), CAST(from_iso8601_timestamp(retrieved_at) AS timestamp)",
    `      FROM ${raw} WHERE dt = '${DT_MARKER}'`,
    '    )',
    '  ) WHERE rn = 1',
    `) TO 's3://${BUCKET_MARKER}/${curatedPrefix(spec.curatedTable)}snapshot=${DT_MARKER}/' WITH (format = 'PARQUET', compression = 'SNAPPY')`,
  ].join('\n');
  return { table: spec.curatedTable, dq, unload };
}

/** 天氣的合理範圍（規格 §3.4 預設）/ Plausible weather ranges. */
const WEATHER_RANGE = { precipMax: 500, tempMin: -30, tempMax: 50 } as const;

/**
 * Open-Meteo（ERA5）：鍵＝(lot_id, date)。沒有「跳動」檢查（天氣本來就會劇烈變化）→ n_jump 固定 0。
 * Open-Meteo: key = (lot_id, date). No jump check for weather, so n_jump is always 0.
 */
function openMeteo(): CurateSql {
  const spec = SOURCES['open-meteo'];
  const raw = `${RAW_DATABASE}.${spec.rawTable}`;
  const cur = `${CURATED_DATABASE}.${spec.curatedTable}`;
  const prevSnapshot = `(SELECT max(snapshot) FROM ${cur} WHERE snapshot < '${DT_MARKER}')`;
  const r = WEATHER_RANGE;
  const dq = [
    'WITH cand AS (',
    '  SELECT lot_id, date, injected, precipitation_sum AS ps, temperature_2m_max AS txs, temperature_2m_min AS tns,',
    '    try(from_iso8601_date(date)) AS obs_date, try_cast(precipitation_sum AS double) AS p,',
    '    try_cast(temperature_2m_max AS double) AS tx, try_cast(temperature_2m_min AS double) AS tn',
    `  FROM ${raw} WHERE dt = '${DT_MARKER}'`,
    ')',
    'SELECT',
    '  (SELECT count(*) FROM cand) AS n_rows,',
    '  (SELECT count_if(lot_id IS NULL OR date IS NULL OR ps IS NULL OR txs IS NULL OR tns IS NULL) FROM cand) AS n_null,',
    '  (SELECT count_if(date IS NOT NULL AND obs_date IS NULL) FROM cand) AS n_bad_date,',
    '  (SELECT count_if(',
    `    (ps IS NOT NULL AND (p IS NULL OR p < 0 OR p > ${r.precipMax}))`,
    `    OR (txs IS NOT NULL AND (tx IS NULL OR tx < ${r.tempMin} OR tx > ${r.tempMax}))`,
    `    OR (tns IS NOT NULL AND (tn IS NULL OR tn < ${r.tempMin} OR tn > ${r.tempMax}))`,
    '    OR (tx IS NOT NULL AND tn IS NOT NULL AND tx < tn)) FROM cand) AS n_out_of_range,',
    "  (SELECT count(*) FROM (SELECT lot_id, date FROM cand GROUP BY lot_id, date HAVING count(DISTINCT concat(coalesce(ps, '~'), '|', coalesce(txs, '~'), '|', coalesce(tns, '~'))) > 1)) AS n_conflict,",
    '  0 AS n_jump,',
    "  (SELECT count_if(injected = 'true') FROM cand) AS n_injected",
  ].join('\n');
  const unload = [
    'UNLOAD (',
    '  SELECT lot_id, geonameid, obs_date, precip_mm, tmax_c, tmin_c, retrieved_at FROM (',
    '    SELECT lot_id, geonameid, obs_date, precip_mm, tmax_c, tmin_c, retrieved_at,',
    '      row_number() OVER (PARTITION BY lot_id, obs_date ORDER BY retrieved_at DESC) AS rn FROM (',
    `      SELECT lot_id, geonameid, obs_date, precip_mm, tmax_c, tmin_c, retrieved_at FROM ${cur} WHERE snapshot = ${prevSnapshot}`,
    '      UNION ALL',
    '      SELECT lot_id, CAST(geonameid AS integer), from_iso8601_date(date), CAST(precipitation_sum AS double),',
    '        CAST(temperature_2m_max AS double), CAST(temperature_2m_min AS double), CAST(from_iso8601_timestamp(retrieved_at) AS timestamp)',
    `      FROM ${raw} WHERE dt = '${DT_MARKER}'`,
    '    )',
    '  ) WHERE rn = 1',
    `) TO 's3://${BUCKET_MARKER}/${curatedPrefix(spec.curatedTable)}snapshot=${DT_MARKER}/' WITH (format = 'PARQUET', compression = 'SNAPPY')`,
  ].join('\n');
  return { table: spec.curatedTable, dq, unload };
}

/** 咖啡價格範圍（美分／磅）與月變動上限（規格 §3.4 預設）/ Coffee price range (US cents/lb) and max month-over-month change. */
const COFFEE_RANGE = { min: 10, max: 1000 } as const;
const COFFEE_MAX_JUMP = 0.5;

/**
 * IMF PCPS：鍵＝(series, period)。`period` 是 `YYYY-Mmm`（例 `2026-M11`）→ 每月第一天的 date。
 * 範本不能含 `{` `}` `\`（States.Format）→ 月份格式用 length／substr 檢查，不用正規表示式。
 * 跳動：同一序列與前一個月（候選與上一個快照合併後排序）相比 > 50%，**只檢查最近 24 個月**（擷取視窗，月份 ≥ dt 所在月 − 23）。
 *   更早的歷史是官方已發布的定值，含真實極端行情（A3 M10：1994-07 阿拉比卡 +51%，巴西霜害）→ 只做空值、範圍、衝突檢查
 *   （Chester 2026-12-14 決定）。lag 仍以完整序列計算，所以視窗第一個月會和視窗外的前一個月比較。
 *   Jump is checked only for the last 24 months; older history (with real extremes such as 1994-07) is exempt.
 * IMF PCPS: key = (series, period); `YYYY-Mmm` → first day of the month. Jump: > 50% vs the previous month of the same series.
 */
function imfPcps(): CurateSql {
  const spec = SOURCES['imf-pcps'];
  const raw = `${RAW_DATABASE}.${spec.rawTable}`;
  const cur = `${CURATED_DATABASE}.${spec.curatedTable}`;
  const prevSnapshot = `(SELECT max(snapshot) FROM ${cur} WHERE snapshot < '${DT_MARKER}')`;
  const month = "try(CAST(concat(substr(period, 1, 4), '-', substr(period, 7, 2), '-01') AS date))";
  const windowStart = `date_add('month', -${IMF_PCPS_WINDOW_MONTHS - 1}, date_trunc('month', CAST('${DT_MARKER}' AS date)))`;
  const validPeriod = "(length(period) = 8 AND substr(period, 5, 2) = '-M')";
  const dq = [
    'WITH cand AS (',
    `  SELECT series, period, value, injected, CASE WHEN ${validPeriod} THEN ${month} END AS month, try_cast(value AS double) AS v`,
    `  FROM ${raw} WHERE dt = '${DT_MARKER}'`,
    '), prev AS (',
    `  SELECT series, month, usc_per_lb AS v FROM ${cur} WHERE snapshot = ${prevSnapshot}`,
    '), seq AS (',
    "  SELECT series, month, max(v) AS v, 'c' AS src FROM cand WHERE month IS NOT NULL AND v IS NOT NULL GROUP BY series, month",
    '  UNION ALL',
    "  SELECT p.series, p.month, p.v, 'p' AS src FROM prev p",
    '  WHERE NOT EXISTS (SELECT 1 FROM cand c WHERE c.series = p.series AND c.month = p.month)',
    '), lagged AS (',
    '  SELECT src, month, v, lag(v) OVER (PARTITION BY series ORDER BY month) AS pv FROM seq',
    ')',
    'SELECT',
    '  (SELECT count(*) FROM cand) AS n_rows,',
    '  (SELECT count_if(series IS NULL OR period IS NULL OR value IS NULL) FROM cand) AS n_null,',
    '  (SELECT count_if(period IS NOT NULL AND month IS NULL) FROM cand) AS n_bad_date,',
    `  (SELECT count_if(value IS NOT NULL AND (v IS NULL OR v < ${COFFEE_RANGE.min} OR v > ${COFFEE_RANGE.max})) FROM cand) AS n_out_of_range,`,
    '  (SELECT count(*) FROM (SELECT series, period FROM cand GROUP BY series, period HAVING count(DISTINCT value) > 1)) AS n_conflict,',
    `  (SELECT count_if(src = 'c' AND month >= ${windowStart} AND pv IS NOT NULL AND pv > 0 AND abs(v - pv) / pv > ${COFFEE_MAX_JUMP}) FROM lagged) AS n_jump,`,
    "  (SELECT count_if(injected = 'true') FROM cand) AS n_injected",
  ].join('\n');
  const unload = [
    'UNLOAD (',
    '  SELECT series, month, usc_per_lb, retrieved_at FROM (',
    '    SELECT series, month, usc_per_lb, retrieved_at, row_number() OVER (PARTITION BY series, month ORDER BY retrieved_at DESC) AS rn FROM (',
    `      SELECT series, month, usc_per_lb, retrieved_at FROM ${cur} WHERE snapshot = ${prevSnapshot}`,
    '      UNION ALL',
    `      SELECT series, CAST(concat(substr(period, 1, 4), '-', substr(period, 7, 2), '-01') AS date), CAST(value AS double), CAST(from_iso8601_timestamp(retrieved_at) AS timestamp)`,
    `      FROM ${raw} WHERE dt = '${DT_MARKER}'`,
    '    )',
    '  ) WHERE rn = 1',
    `) TO 's3://${BUCKET_MARKER}/${curatedPrefix(spec.curatedTable)}snapshot=${DT_MARKER}/' WITH (format = 'PARQUET', compression = 'SNAPPY')`,
  ].join('\n');
  return { table: spec.curatedTable, dq, unload };
}

const BUILDERS: Record<SourceId, () => CurateSql> = { 'cbc-fx': cbcFx, 'open-meteo': openMeteo, 'imf-pcps': imfPcps };

export function curateSql(source: SourceId): CurateSql {
  return BUILDERS[source]();
}

/** 測試與手動檢查用：代入值 / Substitute values (tests and manual checks). */
export function render(template: string, values: { dt: string; bucket: string }): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.dt)) throw new Error('invalid dt');
  return template.replaceAll(DT_MARKER, values.dt).replaceAll(BUCKET_MARKER, values.bucket);
}
