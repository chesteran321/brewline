import { z } from 'zod';
import seed from '../../seed/origins.json';
import type { AdapterResult, Injection, RawCommon } from '../model';
import type { AdapterOptions } from './cbc-fx';

/**
 * Open-Meteo Historical Weather API（DS-03）：產區每日降雨、最高／最低氣溫，ERA5 再分析（`models=era5`）。
 * Open-Meteo historical weather (ERA5) for the origin points.
 *
 * - 一次請求帶 8 個座標（回應是陣列，順序與輸入相同；2026-12-14 CloudShell Node 24 實測）。
 *   One request with all points; the response is an array in input order (verified 2026-12-14).
 * - 視窗 `today−18 ～ today−5`（14 天、每點算 1 次）；backfill 取最近 365 天。
 * - **三個值全部是 null 的日子略過**（ERA5 還沒發布；實測視窗最後一天常是 null），隔天視窗前移就會補上。
 *   只有部分為 null → 照實寫入，交給 SQL DQ（null_values）。
 *   Days where all three values are null are skipped (not yet published); partial nulls go to the SQL DQ.
 * - 數值保留 JSON 的原始文字（`String(n)`），null 保留 null；不轉單位（mm、°C 由 daily_units 確認）。
 */
export const OPEN_METEO_BASE = 'https://archive-api.open-meteo.com/v1/archive';
export const OPEN_METEO_SOURCE_ID = 'DS-03';
export const OPEN_METEO_WINDOW = { startDaysAgo: 18, endDaysAgo: 5 } as const;
export const OPEN_METEO_BACKFILL_DAYS = 365;
export const OPEN_METEO_VARIABLES = ['precipitation_sum', 'temperature_2m_max', 'temperature_2m_min'] as const;
export const OPEN_METEO_LICENSE = 'CC BY 4.0 (Open-Meteo data; ERA5 by ECMWF / Copernicus); free API for non-commercial use only';
export const OPEN_METEO_ATTRIBUTION =
  'Weather data by Open-Meteo.com (https://open-meteo.com/), CC BY 4.0. ERA5 reanalysis, © ECMWF, Copernicus Climate Change Service, accessed via Open-Meteo. Locations: GeoNames (CC BY 4.0).';

export interface OriginPoint {
  readonly lot_id: string;
  readonly country: string;
  readonly region: string;
  readonly geonameid: number;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly elevation_m: number;
  readonly note: string;
}
export const ORIGIN_POINTS: readonly OriginPoint[] = seed.points;

const day = (now: Date, daysAgo: number) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10);

export function openMeteoUrl(now: Date, backfill: boolean): string {
  const q = new URLSearchParams({
    latitude: ORIGIN_POINTS.map((p) => p.lat).join(','),
    longitude: ORIGIN_POINTS.map((p) => p.lon).join(','),
    start_date: day(now, backfill ? OPEN_METEO_BACKFILL_DAYS : OPEN_METEO_WINDOW.startDaysAgo),
    end_date: day(now, OPEN_METEO_WINDOW.endDaysAgo),
    daily: OPEN_METEO_VARIABLES.join(','),
    timezone: 'auto',
    models: 'era5',
  });
  return `${OPEN_METEO_BASE}?${q.toString().replaceAll('%2C', ',')}`;
}

const num = z.number().nullable();
const LocationSchema = z.object({
  daily_units: z.object({ precipitation_sum: z.literal('mm'), temperature_2m_max: z.literal('°C'), temperature_2m_min: z.literal('°C') }),
  daily: z.object({
    time: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
    precipitation_sum: z.array(num),
    temperature_2m_max: z.array(num),
    temperature_2m_min: z.array(num),
  }),
});

export interface OpenMeteoRow extends RawCommon {
  readonly lot_id: string;
  readonly geonameid: string;
  readonly date: string;
  readonly precipitation_sum: string | null;
  readonly temperature_2m_max: string | null;
  readonly temperature_2m_min: string | null;
  readonly model: string;
  readonly units: string;
}

export function parseOpenMeteo(body: string, opts: AdapterOptions): AdapterResult<OpenMeteoRow> {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'http_payload_unparseable' };
  }
  // 一個座標時回應是物件，多個時是陣列 / An object for one location, an array for several.
  const list = Array.isArray(json) ? json : [json];
  if (list.length !== ORIGIN_POINTS.length) return { ok: false, reason: list.length === 0 ? 'empty_payload' : 'schema_mismatch' };
  const common = {
    ingest_source: 'open-meteo' as const,
    retrieved_at: opts.now.toISOString(),
    source_url: OPEN_METEO_BASE,
    backfill: opts.backfill ? ('true' as const) : ('false' as const),
    injected: opts.injected ? ('true' as const) : ('false' as const),
  };
  const rows: OpenMeteoRow[] = [];
  for (const [i, raw] of list.entries()) {
    const loc = LocationSchema.safeParse(raw);
    if (!loc.success) return { ok: false, reason: 'schema_mismatch' };
    const d = loc.data.daily;
    const n = d.time.length;
    if (d.precipitation_sum.length !== n || d.temperature_2m_max.length !== n || d.temperature_2m_min.length !== n) {
      return { ok: false, reason: 'schema_mismatch' };
    }
    const point = ORIGIN_POINTS[i]!;
    for (let k = 0; k < n; k++) {
      const values = [d.precipitation_sum[k], d.temperature_2m_max[k], d.temperature_2m_min[k]];
      if (values.every((v) => v === null)) continue; // 尚未發布 / not yet published
      const text = (v: number | null | undefined) => (v === null || v === undefined ? null : String(v));
      rows.push({
        lot_id: point.lot_id,
        geonameid: String(point.geonameid),
        date: d.time[k]!,
        precipitation_sum: text(values[0]),
        temperature_2m_max: text(values[1]),
        temperature_2m_min: text(values[2]),
        model: 'era5',
        units: JSON.stringify(loc.data.daily_units),
        ...common,
      });
    }
  }
  if (rows.length === 0) return { ok: false, reason: 'empty_payload' };
  return { ok: true, rows };
}

/**
 * Dev 注入用的假回應（D8；不連外部；日期 1999 年）。
 * Fake responses for Dev injection (no network; dates in 1999).
 * - malformed：截斷的 JSON → 擷取層隔離
 * - out_of_range：降雨 999 mm → curate 範圍檢查
 * - duplicate：同一點同一天出現兩次、值不同 → curate 衝突重複檢查
 */
export function openMeteoInjection(kind: Injection): string {
  if (kind === 'malformed') return '[{"daily_units":{"precipitation_sum":"mm"';
  const units = { precipitation_sum: 'mm', temperature_2m_max: '°C', temperature_2m_min: '°C' };
  const loc = (time: string[], p: number[], tx: number[], tn: number[]) => ({
    daily_units: units,
    daily: { time, precipitation_sum: p, temperature_2m_max: tx, temperature_2m_min: tn },
  });
  const rest = ORIGIN_POINTS.slice(1).map(() => loc([], [], [], []));
  const first =
    kind === 'out_of_range'
      ? loc(['1999-01-04'], [999], [25], [12])
      : loc(['1999-01-04', '1999-01-04'], [1.2, 3.4], [25, 25], [12, 12]);
  return JSON.stringify([first, ...rest]);
}
