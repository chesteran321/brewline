import type { AdapterResult, Injection, RawCommon, SourceId } from '../model';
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
export type FreshnessRule = { readonly kind: 'days'; readonly maxAgeDays: number };

export interface SourceSpec {
  readonly id: SourceId;
  /** docs/12 的來源編號 / Source id in docs/12. */
  readonly dataSourceId: string;
  readonly url: string;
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
    url: CBC_FX_URL,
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
};
