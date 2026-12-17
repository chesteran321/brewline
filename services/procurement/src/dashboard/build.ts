import { SourceId } from '../model';
import { SOURCES } from '../sources';
import {
  BASELINE_PERIOD,
  COFFEE_MA_WINDOW,
  COFFEE_MONTHS,
  COFFEE_SERIES,
  CoffeeBlock,
  CoffeeSeries,
  CoffeeSeriesCode,
  CoffeeSeriesName,
  DASHBOARD_SCHEMA,
  Dashboard,
  FX_DAILY_DAYS,
  FX_MA_WINDOW,
  FxBlock,
  GreenAgingBlock,
  Point,
  SCALE,
  WeatherBlock,
} from './model';

/**
 * 組裝 `dashboard.json`（純函數，P2f A1）。輸入是 Athena 查到的列（字串），輸出整份 JSON。
 * Builds dashboard.json from query rows (pure). Everything stays a decimal string; no floats.
 */

const DECIMAL = /^-?\d+(\.\d+)?$/;

/** 十進位字串 → 放大 10^SCALE 的整數（多出的小數位四捨五入）/ Decimal string → integer scaled by 10^SCALE. */
export function toScaled(v: string): bigint {
  if (!DECIMAL.test(v)) throw new Error('not a decimal string');
  const neg = v.startsWith('-');
  const [i = '0', f = ''] = (neg ? v.slice(1) : v).split('.');
  const padded = (f + '0'.repeat(SCALE + 1)).slice(0, SCALE + 1);
  let n = BigInt(i + padded.slice(0, SCALE));
  if (Number(padded[SCALE]) >= 5) n += 1n;
  return neg ? -n : n;
}

/** 放大的整數 → 十進位字串（固定 SCALE 位）/ Scaled integer → decimal string with SCALE places. */
export function fromScaled(n: bigint): string {
  const neg = n < 0n;
  const s = (neg ? -n : n).toString().padStart(SCALE + 1, '0');
  return `${neg ? '-' : ''}${s.slice(0, -SCALE)}.${s.slice(-SCALE)}`;
}

/** 整數除法四捨五入（half up，遠離 0）/ Integer division rounded half away from zero. */
export function divRound(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  if (2n * (r < 0n ? -r : r) >= b) return q + (a < 0n ? -1n : 1n);
  return q;
}

/**
 * 簡單移動平均：每個點取「含自己在內的前 window 筆」；不足 window 筆的點不輸出（不畫不完整的平均）。
 * Simple moving average over the previous `window` rows; points without a full window are omitted.
 */
export function movingAverage(points: readonly Point[], window: number): Point[] {
  const out: Point[] = [];
  let sum = 0n;
  const vals = points.map(([, v]) => toScaled(v));
  for (let i = 0; i < points.length; i++) {
    sum += vals[i]!;
    if (i >= window) sum -= vals[i - window]!;
    if (i >= window - 1) out.push([points[i]![0], fromScaled(divRound(sum, BigInt(window)))]);
  }
  return out;
}

const dayMs = 86_400_000;
const isoDay = (d: string) => Date.parse(`${d}T00:00:00Z`);

/** 匯率區塊 / FX block. rows：`[obs_date, ntd_per_usd]`，日期由舊到新。 */
export function fxBlock(rows: readonly Point[] | undefined): FxBlock {
  const attribution = SOURCES['cbc-fx'].attribution;
  if (!rows || rows.length === 0) return { status: 'no_data', attribution };
  const sorted = [...rows].sort((a, b) => a[0].localeCompare(b[0]));
  const latest = sorted.at(-1)!;
  const from = isoDay(latest[0]) - (FX_DAILY_DAYS - 1) * dayMs; // 含最新一天共 365 天 / 365 days incl. the latest
  const inWindow = ([d]: Point) => isoDay(d) >= from;
  // 移動平均用整段（含前段），輸出只留視窗內的點 / MA over everything, output only inside the window.
  const ma = movingAverage(sorted, FX_MA_WINDOW).filter(inWindow);
  return {
    status: 'ok',
    latest: { obs_date: latest[0], ntd_per_usd: fromScaled(toScaled(latest[1])) },
    daily: sorted.filter(inWindow).map(([d, v]) => [d, fromScaled(toScaled(v))] as const),
    ma30: ma,
    attribution,
  };
}

/** `YYYY-MM-DD`（月初）→ `YYYY-MM` / First-of-month date → `YYYY-MM`. */
const toMonth = (d: string) => d.slice(0, 7);
const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;

/**
 * 每月序列的移動平均只用**連續**的 window 個月（中間缺月就不算）。
 * Monthly MA only over `window` consecutive months (a gap breaks the window).
 */
export function monthlyMovingAverage(points: readonly Point[], window: number): Point[] {
  const out: Point[] = [];
  for (let i = window - 1; i < points.length; i++) {
    const slice = points.slice(i - window + 1, i + 1);
    const consecutive = monthIndex(slice.at(-1)![0]) - monthIndex(slice[0]![0]) === window - 1;
    if (!consecutive) continue;
    const sum = slice.reduce((s, [, v]) => s + toScaled(v), 0n);
    out.push([points[i]![0], fromScaled(divRound(sum, BigInt(window)))]);
  }
  return out;
}

/**
 * 咖啡價格區塊 / Coffee price block.
 * rows：`[series, month(YYYY-MM-DD), usc_per_lb]`；enabled＝這個環境有沒有啟用 IMF（D2）。
 */
export function coffeeBlock(rows: readonly (readonly [string, string, string])[] | undefined, enabled: boolean): CoffeeBlock {
  const base = { unit: 'US cents per pound', attribution: SOURCES['imf-pcps'].attribution } as const;
  if (!enabled) return { status: 'source_not_enabled', ...base };
  if (!rows || rows.length === 0) return { status: 'no_data', ...base };
  const series = {} as Record<CoffeeSeriesName, CoffeeSeries>;
  for (const code of Object.keys(COFFEE_SERIES) as CoffeeSeriesCode[]) {
    const pts: Point[] = rows
      .filter(([s]) => s === code)
      .map(([, m, v]) => [toMonth(m), fromScaled(toScaled(v))] as const)
      .sort((a, b) => a[0].localeCompare(b[0]));
    // 任一序列缺資料 → 整個區塊 no_data（不顯示只有一半的比較）/ A missing series makes the whole block no_data.
    if (pts.length === 0) return { status: 'no_data', ...base };
    const latest = pts.at(-1)!;
    const from = monthIndex(latest[0]) - (COFFEE_MONTHS - 1);
    const inWindow = ([m]: Point) => monthIndex(m) >= from;
    series[COFFEE_SERIES[code]] = {
      code,
      latest: { month: latest[0], usc_per_lb: latest[1] },
      monthly: pts.filter(inWindow),
      ma12: monthlyMovingAverage(pts, COFFEE_MA_WINDOW).filter(inWindow),
    };
  }
  return { status: 'ok', ...base, series };
}

/**
 * 沒有傳入天氣區塊時的預設（A1／A2 的行為；A4 起 handler 一律用 `weather.ts` 的 `weatherAnomalyBlock` 傳入）。
 * Fallback when no weather block is passed (the A4 handler always passes one).
 */
export function weatherBlock(enabled: boolean): WeatherBlock {
  const base = { baseline: BASELINE_PERIOD, attribution: SOURCES['open-meteo'].attribution };
  return { status: enabled ? 'baseline_missing' : 'source_not_enabled', ...base };
}

export interface DashboardInput {
  readonly env: string;
  readonly generatedAt: Date;
  readonly enabled: readonly SourceId[];
  readonly snapshots: Partial<Record<SourceId, string>>;
  readonly fxRows?: readonly Point[];
  readonly coffeeRows?: readonly (readonly [string, string, string])[];
  /** A3：生豆老化（handler 一律提供）/ Green-lot aging (always provided by the handler from A3 on). */
  readonly greenAging?: GreenAgingBlock;
  /** A4：天氣異常（handler 一律提供；放在這裡避免 build ↔ weather 循環 import）/ Weather block, built by the handler. */
  readonly weather?: WeatherBlock;
}

export function buildDashboard(i: DashboardInput): Dashboard {
  const on = (s: SourceId) => i.enabled.includes(s);
  return {
    schema: DASHBOARD_SCHEMA,
    generated_at: i.generatedAt.toISOString(),
    env: i.env,
    // 央行匯率在每個環境都啟用（P2e）；萬一沒有 → no_data / CBC FX is enabled everywhere; otherwise no_data.
    fx: fxBlock(on('cbc-fx') ? i.fxRows : undefined),
    coffee_price: coffeeBlock(i.coffeeRows, on('imf-pcps')),
    weather_anomaly: i.weather ?? weatherBlock(on('open-meteo')),
    ...(i.greenAging ? { green_aging: i.greenAging } : {}),
    sources: {
      fx_snapshot: i.snapshots['cbc-fx'] ?? null,
      coffee_snapshot: i.snapshots['imf-pcps'] ?? null,
      weather_snapshot: i.snapshots['open-meteo'] ?? null,
    },
  };
}
