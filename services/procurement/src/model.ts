/**
 * 採購分析（P2e，docs/05、ADR-032 D3／D8；規格 docs/session-notes/2026-12-13-p2e-implementation-spec.md）的共同定義。
 * Shared definitions for procurement analytics (P2e).
 *
 * 資料流：擷取函數 → raw/<source>/（JSONL）→ S3 事件 → curate 狀態機（SQL DQ → UNLOAD）→ curated/<table>/snapshot=<dt>/。
 * Flow: ingest → raw JSONL → S3 event → curate state machine (SQL DQ → UNLOAD) → curated snapshot.
 */

/**
 * 程式支援的來源（A1：央行；A2：Open-Meteo；A3：IMF）。每個環境實際啟用哪些由 config `procurement.sources` 決定
 * （IMF 在 Prod 等書面確認，規格 H1）。/ Sources the code supports; each environment enables a subset via config.
 */
export const SOURCE_IDS = ['cbc-fx', 'open-meteo', 'imf-pcps'] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

export function isSourceId(v: unknown): v is SourceId {
  return typeof v === 'string' && (SOURCE_IDS as readonly string[]).includes(v);
}

export const RAW_DATABASE = 'brewline_raw';
export const CURATED_DATABASE = 'brewline_curated';
/** 彙總與儀表板（P2f A4：`origin_precip_normals`）/ Aggregates (the A4 normals table). */
export const ANALYTICS_DATABASE = 'brewline_analytics';

export const rawPrefix = (source: SourceId): string => `raw/${source}/`;
export const quarantinePrefix = (source: SourceId): string => `quarantine/${source}/`;
export const curatedPrefix = (table: string): string => `curated/${table}/`;

/** 事件 source（D6）/ Event source for data-quality events. */
export const DATA_EVENT_SOURCE = 'brewline.data';
/** 採購判斷的事件 source（P2f A3：`GreenLotAging`）/ Event source for procurement findings (green-lot aging). */
export const PROCUREMENT_EVENT_SOURCE = 'brewline.procurement';

/**
 * DQ 失敗的原因（固定列舉，寫進事件 detail；不含資料內容）。
 * Data-quality failure reasons (fixed enum; never the data itself).
 */
export const DQ_REASONS = [
  // 擷取層（zod）/ Ingest layer
  'http_payload_unparseable',
  'schema_mismatch',
  'empty_payload',
  // curate 層（SQL）/ Curate layer
  'no_rows',
  'null_values',
  'bad_date',
  'out_of_range',
  'conflicting_duplicate',
  'jump_exceeded',
  'injected',
] as const;
export type DqReason = (typeof DQ_REASONS)[number];

/** Dev 手動注入（D8）/ Dev-only manual injection. */
export const INJECTIONS = ['malformed', 'out_of_range', 'duplicate'] as const;
export type Injection = (typeof INJECTIONS)[number];

/** raw JSONL 每一行都有的欄位（值一律是字串）/ Columns every raw line carries (all strings). */
export interface RawCommon {
  readonly ingest_source: SourceId;
  readonly retrieved_at: string;
  readonly source_url: string;
  readonly backfill: 'true' | 'false';
  /** 只有 Dev 注入的資料是 "true"；curate DQ 一律拒絕（安全網）/ "true" only for Dev injections; always rejected. */
  readonly injected: 'true' | 'false';
}

/** adapter 的結果 / Adapter result. */
export type AdapterResult<Row> =
  | { readonly ok: true; readonly rows: readonly Row[] }
  | { readonly ok: false; readonly reason: Extract<DqReason, 'http_payload_unparseable' | 'schema_mismatch' | 'empty_payload'> };

/** UTC 日期 YYYY-MM-DD / UTC date. */
export const utcDate = (d: Date): string => d.toISOString().slice(0, 10);
