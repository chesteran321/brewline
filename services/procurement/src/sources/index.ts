import type { AdapterResult, Injection, RawCommon, SourceId } from '../model';
import {
  OPEN_METEO_ATTRIBUTION,
  OPEN_METEO_BASE,
  OPEN_METEO_LICENSE,
  OPEN_METEO_SOURCE_ID,
  openMeteoInjection,
  openMeteoUrl,
  parseOpenMeteo,
} from './open-meteo';
import {
  IMF_PCPS_ACCEPT,
  IMF_PCPS_ATTRIBUTION,
  IMF_PCPS_HOMEPAGE,
  IMF_PCPS_LICENSE,
  IMF_PCPS_SOURCE_ID,
  imfPcpsInjection,
  imfPcpsUrl,
  parseImfPcps,
} from './imf-pcps';
import {
  CBC_FX_ATTRIBUTION,
  CBC_FX_LICENSE,
  CBC_FX_SOURCE_ID,
  CBC_FX_URL,
  AdapterOptions,
  cbcFxInjection,
  parseCbcFx,
} from './cbc-fx';

/**
 * 新鮮度門檻（D7）：最新快照的「最後觀測日」距今超過幾天算過期。
 * Freshness: how old the newest observation in the latest snapshot may be.
 */
export type FreshnessRule =
  | { readonly kind: 'days'; readonly maxAgeDays: number }
  /** 每月資料：最新月份 ≥ 本月 − maxAgeMonths / Monthly data: newest month ≥ this month − maxAgeMonths. */
  | { readonly kind: 'months'; readonly maxAgeMonths: number };

export interface SourceSpec {
  readonly id: SourceId;
  /** docs/12 的來源編號 / Source id in docs/12. */
  readonly dataSourceId: string;
  /** 這次要取的網址（不含任何 key）/ URL to fetch now (never carries a key). */
  readonly url: (now: Date, backfill: boolean) => string;
  /** Glue 表與每列的 source_url（不含查詢參數）/ source_url for the Glue table and rows (no query string). */
  readonly lineageUrl: string;
  /** HTTP Accept 標頭 / Accept header. */
  readonly accept: string;
  readonly license: string;
  readonly attribution: string;
  /** brewline_raw 的表名 / Raw table. */
  readonly rawTable: string;
  /** brewline_curated 的表名 / Curated table. */
  readonly curatedTable: string;
  /** curated 表的觀測日欄位（新鮮度用）/ Observation-date column of the curated table. */
  readonly observationColumn: string;
  readonly freshness: FreshnessRule;
  readonly parse: (body: string, opts: AdapterOptions) => AdapterResult<RawCommon>;
  readonly injection: (kind: Injection) => string;
}

export const SOURCES: Record<SourceId, SourceSpec> = {
  'cbc-fx': {
    id: 'cbc-fx',
    dataSourceId: CBC_FX_SOURCE_ID,
    url: () => CBC_FX_URL,
    lineageUrl: CBC_FX_URL,
    accept: 'application/json',
    license: CBC_FX_LICENSE,
    attribution: CBC_FX_ATTRIBUTION,
    rawTable: 'procurement_cbc_fx',
    curatedTable: 'fx_usd_twd_daily',
    observationColumn: 'obs_date',
    // 營業日資料；10 天涵蓋春節連假（規格 D7）/ Business days; 10 days covers Lunar New Year.
    freshness: { kind: 'days', maxAgeDays: 10 },
    parse: parseCbcFx,
    injection: cbcFxInjection,
  },
  'open-meteo': {
    id: 'open-meteo',
    dataSourceId: OPEN_METEO_SOURCE_ID,
    url: openMeteoUrl,
    lineageUrl: OPEN_METEO_BASE,
    accept: 'application/json',
    license: OPEN_METEO_LICENSE,
    attribution: OPEN_METEO_ATTRIBUTION,
    rawTable: 'procurement_open_meteo',
    curatedTable: 'origin_weather_daily',
    observationColumn: 'obs_date',
    // ERA5 延遲 5–6 天＋每日一次；10 天＝本身延遲的約 2 倍（規格 D7）/ ERA5 lags 5–6 days.
    freshness: { kind: 'days', maxAgeDays: 10 },
    parse: parseOpenMeteo,
    injection: openMeteoInjection,
  },
  'imf-pcps': {
    id: 'imf-pcps',
    dataSourceId: IMF_PCPS_SOURCE_ID,
    url: imfPcpsUrl,
    lineageUrl: IMF_PCPS_HOMEPAGE,
    accept: IMF_PCPS_ACCEPT,
    license: IMF_PCPS_LICENSE,
    attribution: IMF_PCPS_ATTRIBUTION,
    rawTable: 'procurement_imf_pcps',
    curatedTable: 'coffee_price_monthly',
    observationColumn: 'month',
    // 每月發布、約落後 1 個月；≥ 本月 − 3 才算新鮮（規格 D7）/ Monthly, ~1 month lag; fresh if ≥ this month − 3.
    freshness: { kind: 'months', maxAgeMonths: 3 },
    parse: parseImfPcps,
    injection: imfPcpsInjection,
  },
};
