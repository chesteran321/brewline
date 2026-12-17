import { createHash } from 'node:crypto';
import { ANALYTICS_DATABASE, CURATED_DATABASE, RAW_DATABASE } from '../model';
import { SOURCES } from '../sources';
import { ORIGIN_POINTS } from '../sources/open-meteo';
import { BASELINE_DAYS, BASELINE_FROM, BASELINE_PERIOD_START, BASELINE_RAW_TABLE, BASELINE_TO } from '../sources/open-meteo-baseline';
import { divRound, toScaled } from './build';
import {
  BASELINE_PERIOD,
  DRY_SEASON_MM,
  NORMALS_DAYS_PER_LOT,
  NORMALS_PREFIX,
  NORMALS_TABLE,
  NORMALS_YEARS,
  WEATHER_MIN_OBS,
  WEATHER_WINDOW_DAYS,
  WeatherBlock,
  WeatherLot,
} from './model';

/**
 * 天氣異常（P2f A4，規格 §4、D5）：1991–2020 基準表與每日儀表板的異常區塊。
 * Weather anomaly: the 1991–2020 normals table and the dashboard block.
 *
 * 基準表 `brewline_analytics.origin_precip_normals`（`{build:"weather-normals"}`，手動、冪等）：
 * - `normal_30d_mm`＝1991–2020 每年「到該日為止 30 天累積降雨」的平均；每點 365 個 `month_day` × 30 年。
 * - 2/29 **不當結束日**（每個 month_day 都是 30 年）；2/29 的雨量仍算進 3 月的 30 天合計；
 *   實際資料最後一天是 2/29 時對照 2/28（2026-12-17 定案）。
 * - 30 天合計用 `ROWS` 視窗：DQ 先確認每點 10,988 天連續、沒有 null → 列數＝日曆天數。
 * - 一律 `decimal`（不用 double 相加）→ 重跑結果逐位相同（M6 checksum）。
 */

const RAW = `${RAW_DATABASE}.${BASELINE_RAW_TABLE}`;
const NORMALS = `${ANALYTICS_DATABASE}.${NORMALS_TABLE}`;

/** 同一點同一天可能有多份（不同天重跑）：值相同就合併，值不同算衝突 / Identical duplicates merge; differing ones conflict. */
const DEDUP = `SELECT lot_id, date, count(DISTINCT coalesce(precipitation_sum, 'null')) AS variants, max(precipitation_sum) AS p FROM ${RAW} GROUP BY lot_id, date`;

/** 建基準表前的 DQ：每點一列 / Pre-build data quality, one row per point. */
export function normalsDqSql(): string {
  return (
    `WITH d AS (${DEDUP}) ` +
    `SELECT lot_id, CAST(count(*) AS varchar) AS days, min(date) AS first_date, max(date) AS last_date, ` +
    `CAST(count_if(variants > 1) AS varchar) AS conflicts, ` +
    `CAST(count_if(p IS NULL) AS varchar) AS nulls, ` +
    `CAST(count_if(try_cast(date AS date) IS NULL) AS varchar) AS bad_dates, ` +
    `CAST(count_if(try_cast(p AS double) < 0 OR try_cast(p AS double) > 500 OR (p IS NOT NULL AND try_cast(p AS double) IS NULL)) AS varchar) AS out_of_range ` +
    `FROM d GROUP BY lot_id ORDER BY lot_id`
  );
}

/**
 * DQ 判斷：必須剛好是 origins.json 的 8 個點，每點 10,988 天、頭尾正確、沒有衝突、null、壞日期、超出 0–500 mm。
 * Exactly the 8 origin points, each with the full period and no conflicts, nulls, bad dates or out-of-range values.
 * 回傳問題清單（空＝通過）/ Returns the problems found (empty = pass).
 */
export function normalsDqProblems(rows: readonly string[][]): string[] {
  const problems: string[] = [];
  const byLot = new Map(rows.map((r) => [r[0]!, r]));
  for (const p of ORIGIN_POINTS) {
    const r = byLot.get(p.lot_id);
    if (!r) {
      problems.push(`${p.lot_id}: missing`);
      continue;
    }
    const [, days, first, last, conflicts, nulls, badDates, outOfRange] = r;
    if (days !== String(BASELINE_DAYS)) problems.push(`${p.lot_id}: days ${days} ≠ ${BASELINE_DAYS}`);
    if (first !== BASELINE_FROM || last !== BASELINE_TO) problems.push(`${p.lot_id}: period ${first}..${last}`);
    for (const [name, v] of [['conflicts', conflicts], ['nulls', nulls], ['bad_dates', badDates], ['out_of_range', outOfRange]] as const) {
      if (v !== '0') problems.push(`${p.lot_id}: ${name} ${v}`);
    }
  }
  for (const lot of byLot.keys()) if (!ORIGIN_POINTS.some((p) => p.lot_id === lot)) problems.push(`${lot}: unexpected lot`);
  return problems;
}

/** 基準表 UNLOAD（目的地必須先清空）/ UNLOAD of the normals table; the destination must be empty first. */
export function normalsUnloadSql(bucket: string): string {
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('invalid bucket name');
  const win = 'PARTITION BY lot_id ORDER BY obs_date ROWS BETWEEN 29 PRECEDING AND CURRENT ROW';
  return (
    `UNLOAD (` +
    `WITH d AS (SELECT lot_id, CAST(date AS date) AS obs_date, CAST(max(precipitation_sum) AS decimal(12,4)) AS p FROM ${RAW} GROUP BY lot_id, date), ` +
    `w AS (SELECT lot_id, obs_date, sum(p) OVER (${win}) AS s30, count(p) OVER (${win}) AS n FROM d) ` +
    `SELECT lot_id, date_format(obs_date, '%m-%d') AS month_day, CAST(avg(s30) AS decimal(12,4)) AS normal_30d_mm, CAST(count(*) AS integer) AS years ` +
    `FROM w WHERE n = ${WEATHER_WINDOW_DAYS} AND obs_date BETWEEN DATE '${BASELINE_PERIOD_START}' AND DATE '${BASELINE_TO}' ` +
    `AND date_format(obs_date, '%m-%d') <> '02-29' ` +
    `GROUP BY lot_id, date_format(obs_date, '%m-%d')` +
    `) TO 's3://${bucket}/${NORMALS_PREFIX}' WITH (format = 'PARQUET', compression = 'SNAPPY')`
  );
}

/** 寫完後整張讀回（2,920 列）：檢查＋checksum / Read the whole table back to check it and hash it. */
export function normalsReadSql(): string {
  return `SELECT lot_id, month_day, CAST(normal_30d_mm AS varchar) AS normal_30d_mm, CAST(years AS varchar) AS years FROM ${NORMALS} ORDER BY lot_id, month_day`;
}

/** 平年的 365 個 `MM-DD` / The 365 month-days of a common year. */
export function calendarMonthDays(): string[] {
  const out: string[] = [];
  for (let t = Date.UTC(2019, 0, 1); t < Date.UTC(2020, 0, 1); t += 86_400_000) out.push(new Date(t).toISOString().slice(5, 10));
  return out;
}

/** 讀回的檢查：8 點 × 365 天、沒有 02-29、每列 30 年 / Post-write checks. */
export function normalsTableProblems(rows: readonly string[][]): string[] {
  const problems: string[] = [];
  const expected = ORIGIN_POINTS.length * NORMALS_DAYS_PER_LOT;
  if (rows.length !== expected) problems.push(`rows ${rows.length} ≠ ${expected}`);
  // 和平年的 365 個 MM-DD 逐一比對（只比數量會漏掉「少一天、多一個 02-29」）/ Compare with the 365 calendar days, not just the count.
  const expectedDays = calendarMonthDays();
  for (const p of ORIGIN_POINTS) {
    const days = new Set(rows.filter((r) => r[0] === p.lot_id).map((r) => r[1]));
    const missing = expectedDays.filter((d) => !days.has(d)).length;
    if (missing > 0 || days.size !== NORMALS_DAYS_PER_LOT) problems.push(`${p.lot_id}: month_days ${days.size}, missing ${missing}`);
  }
  if (rows.some((r) => r[1] === '02-29')) problems.push('02-29 present');
  const badYears = rows.filter((r) => r[3] !== String(NORMALS_YEARS)).length;
  if (badYears > 0) problems.push(`years ≠ ${NORMALS_YEARS} in ${badYears} rows`);
  return problems;
}

/** 內容雜湊（排序後的列）→ 重跑應相同 / Content hash over the sorted rows; a rerun must match. */
export function normalsChecksum(rows: readonly string[][]): string {
  return createHash('sha256').update(rows.map((r) => r.join('\t')).join('\n')).digest('hex');
}

/**
 * 儀表板：每點最後 30 個觀測日的合計＋最近 30 個日曆天的筆數＋最後觀測日的基準（2/29 → 2/28）。只讀最新快照一個分區。
 * Dashboard query: last-30-observation total, observations in the last 30 calendar days, and that day's normal.
 */
export function weatherSql(snapshot: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshot)) throw new Error('invalid snapshot date');
  const t = `${CURATED_DATABASE}.${SOURCES['open-meteo'].curatedTable}`;
  return (
    `WITH w AS (SELECT lot_id, obs_date, precip_mm, ` +
    `row_number() OVER (PARTITION BY lot_id ORDER BY obs_date DESC) AS rn, max(obs_date) OVER (PARTITION BY lot_id) AS last_obs ` +
    `FROM ${t} WHERE snapshot = '${snapshot}'), ` +
    `l AS (SELECT lot_id, max(last_obs) AS last_obs, ` +
    `sum(CAST(precip_mm AS decimal(12,4))) FILTER (WHERE rn <= ${WEATHER_WINDOW_DAYS}) AS s30, ` +
    `count_if(obs_date > date_add('day', -${WEATHER_WINDOW_DAYS}, last_obs)) AS in30 FROM w GROUP BY lot_id) ` +
    `SELECT l.lot_id, CAST(l.last_obs AS varchar) AS last_obs, CAST(l.in30 AS varchar) AS in30, CAST(l.s30 AS varchar) AS s30, ` +
    `CAST(n.normal_30d_mm AS varchar) AS normal_30d_mm ` +
    `FROM l LEFT JOIN ${NORMALS} n ON n.lot_id = l.lot_id AND n.month_day = replace(date_format(l.last_obs, '%m-%d'), '02-29', '02-28') ` +
    `ORDER BY l.lot_id`
  );
}

/** 放大 10^4 的整數 → 1 位小數字串（四捨五入）/ Scaled-by-10^4 integer → one-decimal string. */
function oneDecimal(scaled: bigint): string {
  const t = divRound(scaled, 1000n);
  const neg = t < 0n;
  const a = neg ? -t : t;
  return `${neg ? '-' : ''}${a / 10n}.${a % 10n}`;
}

/** 一個點 / One lot. row：`[lot_id, last_obs, in30, s30, normal]`（null → ''）。 */
export function weatherLot(lotId: string, row: readonly string[] | undefined): WeatherLot {
  if (!row) return { lot_id: lotId, status: 'no_data' };
  const [, lastObs = '', in30 = '0', s30 = '', normal = ''] = row;
  const obs = Number(in30);
  if (obs < WEATHER_MIN_OBS || s30 === '') return { lot_id: lotId, status: 'insufficient_data', last_obs_date: lastObs, obs_in_30d: obs };
  if (normal === '') return { lot_id: lotId, status: 'baseline_missing', last_obs_date: lastObs };
  const p = toScaled(s30);
  const n = toScaled(normal);
  const diff = p - n;
  return {
    lot_id: lotId,
    status: 'ok',
    last_obs_date: lastObs,
    precip_30d_mm: oneDecimal(p),
    normal_30d_mm: oneDecimal(n),
    diff_mm: oneDecimal(diff),
    // (實際 − 基準) ÷ 基準 × 100，1 位小數；乾季 → null / One decimal; null in the dry season.
    anomaly_pct: n < toScaled(DRY_SEASON_MM) ? null : oneDecimal(divRound(diff * 1_000_000n, n)),
  };
}

/** 天氣區塊 / Weather block. rows＝`weatherSql` 的結果；undefined＝沒有快照。 */
export function weatherAnomalyBlock(rows: readonly string[][] | undefined, enabled: boolean): WeatherBlock {
  const base = { baseline: BASELINE_PERIOD, attribution: SOURCES['open-meteo'].attribution };
  if (!enabled) return { status: 'source_not_enabled', ...base };
  if (!rows || rows.length === 0) return { status: 'no_data', ...base };
  const byLot = new Map(rows.map((r) => [r[0]!, r]));
  const lots = ORIGIN_POINTS.map((p) => weatherLot(p.lot_id, byLot.get(p.lot_id)));
  const withData = lots.filter((l) => l.status !== 'no_data');
  const status = withData.length > 0 && withData.every((l) => l.status === 'baseline_missing') ? 'baseline_missing' : 'ok';
  return { status, ...base, window_days: WEATHER_WINDOW_DAYS, lots };
}
