import { z } from 'zod';
import type { AdapterResult, Injection, RawCommon } from '../model';
import type { AdapterOptions } from './cbc-fx';

/**
 * IMF Primary Commodity Price System（PCPS，取代 DS-02 的 FRED，規格 H1）：咖啡每月價格。
 * IMF PCPS monthly coffee prices (replaces FRED, spec H1).
 *
 * 2026-12-14 CloudShell 實測（M10 前半）/ Verified 2026-12-14:
 * - SDMX 3.0 REST，**不需要 key**（3.0 與 2.1 皆 200）/ No key needed.
 * - dataflow `IMF.RES:PCPS` v9.0.0；維度 COUNTRY.INDICATOR.DATA_TRANSFORMATION.FREQUENCY；COUNTRY＝`G001`（世界）。
 * - `PCOFFOTM`（Other Mild Arabicas）、`PCOFFROB`（Robustas）：**US cents per pound**（代碼表說明），
 *   基準價＝ICO 紐約現貨價（ex-dock New York），IMF 換算成月平均。
 * - TIME_PERIOD 格式 `YYYY-Mmm`（例 `2026-M11`）；回應格式 SDMX-JSON 2.0（Chester 選定，不用 CSV）。
 *
 * - 觀測值以「索引 → 時間維度 values[索引]」對應 → **索引超出範圍或時間格式不符一律 schema_mismatch**（不會默默放錯月份）。
 * - 每個序列的四個維度都要等於預期值（單位改變 → 隔離，不會默默寫入錯誤單位）。
 * - 視窗：最近 24 個月（IMF 會回溯修正舊值）；backfill 不加時間條件（1990 起）。
 */
export const IMF_PCPS_BASE = 'https://api.imf.org/external/sdmx/3.0/data/dataflow/IMF.RES/PCPS/+/*';
export const IMF_PCPS_HOMEPAGE = 'https://data.imf.org/en/datasets/IMF.RES:PCPS';
export const IMF_PCPS_SOURCE_ID = 'DS-02';
export const IMF_PCPS_ACCEPT = 'application/vnd.sdmx.data+json;version=2.0.0';
export const IMF_PCPS_WINDOW_MONTHS = 24;
export const IMF_PCPS_SERIES = ['PCOFFOTM', 'PCOFFROB'] as const;
export const IMF_PCPS_EXPECTED = { COUNTRY: 'G001', DATA_TRANSFORMATION: 'USD', FREQUENCY: 'M' } as const;
export const IMF_PCPS_UNIT = 'US cents per pound';
export const IMF_PCPS_LICENSE =
  'IMF Copyright and Usage, special terms for statistical data (download, extract, derive and publish with attribution; commercial reuse requires permission). Prod use pending IMF written confirmation (DATA-001).';
export const IMF_PCPS_ATTRIBUTION =
  'Source: International Monetary Fund, Primary Commodity Price System (PCPS), https://data.imf.org/en/datasets/IMF.RES:PCPS. Benchmark prices: International Coffee Organization New York cash prices (ex-dock New York), monthly averages compiled by the IMF.';

/** `now` 往前 n 個月的 `YYYY-MM` / `YYYY-MM` n months before `now` (UTC). */
export function monthsAgo(now: Date, n: number): string {
  const total = now.getUTCFullYear() * 12 + now.getUTCMonth() - n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

export function imfPcpsUrl(now: Date, backfill: boolean): string {
  // c[...] 篩選（實測可用）；`[` `]` 要編碼 / Filters as tested; brackets must be encoded.
  const q = [
    `c%5BINDICATOR%5D=${IMF_PCPS_SERIES.join(',')}`,
    `c%5BDATA_TRANSFORMATION%5D=${IMF_PCPS_EXPECTED.DATA_TRANSFORMATION}`,
    `c%5BFREQUENCY%5D=${IMF_PCPS_EXPECTED.FREQUENCY}`,
    ...(backfill ? [] : [`c%5BTIME_PERIOD%5D=ge:${monthsAgo(now, IMF_PCPS_WINDOW_MONTHS - 1)}`]),
    'attributes=all',
    'dimensionAtObservation=TIME_PERIOD',
  ];
  return `${IMF_PCPS_BASE}?${q.join('&')}`;
}

const PERIOD = /^\d{4}-M(0[1-9]|1[0-2])$/;
const DimValue = z.object({ id: z.string().optional(), value: z.string().optional() }).passthrough();
const Dimension = z.object({ id: z.string(), values: z.array(DimValue) }).passthrough();
const Obs = z.array(z.union([z.number(), z.string(), z.null()])).min(1);
const Body = z.object({
  data: z.object({
    structures: z.array(z.object({ dimensions: z.object({ series: z.array(Dimension), observation: z.array(Dimension).length(1) }) }).passthrough()).min(1),
    dataSets: z.array(z.object({ series: z.record(z.string(), z.object({ observations: z.record(z.string(), Obs) }).passthrough()) }).passthrough()).min(1),
  }).passthrough(),
}).passthrough();

export interface ImfPcpsRow extends RawCommon {
  readonly series: string;
  readonly period: string;
  readonly value: string | null;
  readonly unit: string;
}

const dimId = (v: z.infer<typeof DimValue> | undefined): string | undefined => v?.id ?? v?.value;

export function parseImfPcps(body: string, opts: AdapterOptions): AdapterResult<ImfPcpsRow> {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'http_payload_unparseable' };
  }
  const p = Body.safeParse(json);
  if (!p.success) return { ok: false, reason: 'schema_mismatch' };
  const st = p.data.data.structures[0]!.dimensions;
  const time = st.observation[0]!;
  if (time.id !== 'TIME_PERIOD') return { ok: false, reason: 'schema_mismatch' };
  const periods = time.values.map(dimId);
  if (periods.some((t) => t === undefined || !PERIOD.test(t))) return { ok: false, reason: 'schema_mismatch' };
  const ids = st.series.map((d) => d.id);
  const common = {
    ingest_source: 'imf-pcps' as const,
    retrieved_at: opts.now.toISOString(),
    source_url: IMF_PCPS_HOMEPAGE,
    backfill: opts.backfill ? ('true' as const) : ('false' as const),
    injected: opts.injected ? ('true' as const) : ('false' as const),
  };
  const since = opts.backfill || opts.injected ? undefined : monthsAgo(opts.now, IMF_PCPS_WINDOW_MONTHS - 1);
  const seen = new Set<string>();
  const rows: ImfPcpsRow[] = [];
  for (const [key, s] of Object.entries(p.data.data.dataSets[0]!.series)) {
    const idx = key.split(':').map(Number);
    if (idx.length !== ids.length || idx.some((i) => !Number.isInteger(i))) return { ok: false, reason: 'schema_mismatch' };
    const dims = Object.fromEntries(ids.map((id, i) => [id, dimId(st.series[i]!.values[idx[i]!])]));
    const expectedOk = Object.entries(IMF_PCPS_EXPECTED).every(([k, v]) => dims[k] === v);
    const series = dims.INDICATOR;
    if (!expectedOk || !series || !(IMF_PCPS_SERIES as readonly string[]).includes(series)) return { ok: false, reason: 'schema_mismatch' };
    seen.add(series);
    for (const [oi, obs] of Object.entries(s.observations)) {
      const t = periods[Number(oi)];
      if (!Number.isInteger(Number(oi)) || t === undefined) return { ok: false, reason: 'schema_mismatch' };
      if (since && t.replace('-M', '-') < since) continue;
      const v = obs[0];
      rows.push({ series, period: t, value: v === null || v === undefined || v === '' ? null : String(v), unit: IMF_PCPS_UNIT, ...common });
    }
  }
  if (!opts.injected && seen.size !== IMF_PCPS_SERIES.length) return { ok: false, reason: 'schema_mismatch' };
  if (rows.length === 0) return { ok: false, reason: 'empty_payload' };
  return { ok: true, rows };
}

/**
 * Dev 注入用的假回應（D8；1999 年）/ Fake responses for Dev injection (1999).
 * - malformed：截斷的 JSON；out_of_range：5000 美分／磅；duplicate：同一序列同一月出現兩次、值不同（時間維度重複一個月份）。
 */
export function imfPcpsInjection(kind: Injection): string {
  if (kind === 'malformed') return '{"data":{"dataSets":[{"series":';
  const dims = [
    { id: 'COUNTRY', values: [{ value: 'G001' }] },
    { id: 'INDICATOR', values: [{ value: 'PCOFFOTM' }] },
    { id: 'DATA_TRANSFORMATION', values: [{ value: 'USD' }] },
    { id: 'FREQUENCY', values: [{ value: 'M' }] },
  ];
  const dup = kind === 'duplicate';
  const time = { id: 'TIME_PERIOD', values: dup ? [{ value: '1999-M01' }, { value: '1999-M01' }] : [{ value: '1999-M01' }] };
  const observations = dup ? { '0': [120.5], '1': [130.5] } : { '0': [5000] };
  return JSON.stringify({ data: { structures: [{ dimensions: { series: dims, observation: [time] } }], dataSets: [{ series: { '0:0:0:0': { observations } } }] } });
}
