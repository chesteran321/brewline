import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand } from '@aws-sdk/client-athena';
import { EventBridgeClient, PutEventsCommand, PutEventsRequestEntry } from '@aws-sdk/client-eventbridge';
import { ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { dataQualityFailed, dataStale } from '../events';
import { freshnessSql, judge, latestSnapshot } from '../freshness';
import { CURATED_DATABASE, INJECTIONS, SOURCE_IDS, SourceId, curatedPrefix, isSourceId, utcDate } from '../model';
import { gzipJsonl, quarantineKey, rawKey, sha256Hex } from '../raw-writer';
import { SOURCES } from '../sources';
import { BaselineLotsSchema, baselineKey, baselinePoint, baselineUrl, parseBaseline } from '../sources/open-meteo-baseline';
import { OPEN_METEO_SOURCE_ID } from '../sources/open-meteo';

/**
 * 採購資料擷取函數（P2e，規格 D1／D2／D5／D7／D8）。一個函數、每個來源一個排程，payload 決定做什麼：
 * Procurement ingest function; the payload decides what it does:
 *
 * | payload | 動作 |
 * |---|---|
 * | `{source}` | 取得來源 → zod 檢查 → raw/<source>/（最近視窗）；格式錯誤 → quarantine/ ＋ DataQualityFailed |
 * | `{source, backfill: true}` | 同上，但寫完整歷史（第一個快照用）|
 * | `{source, inject}` | **只有 Dev**（`ALLOW_TEST_HOOKS=true`）：用程式內的假回應，不連外部 |
 * | `{check: "freshness"}` | 每張表最新快照的最後觀測日 → 過期發 DataStale |
 * | `{source: "open-meteo", baseline: {lots}}` | P2f A4：1991–2020 降雨基準回補（一次性、手動、每批 ≤ 4 點）→ raw/open-meteo-baseline/；任何錯誤都丟出 |
 *
 * - 預期失敗（格式錯誤、過期）：不丟錯，發事件 → ops-alerts（每次都通知）。
 * - 非預期失敗（HTTP 非 2xx、逾時、AWS 錯誤）：丟錯 → 非同步重試 2 次 → procurement-dlq → 告警。
 * - 日誌只記來源、筆數、原因、回應雜湊前 12 碼、耗時；不記回應內容、數值、URL（規格 §4）。
 * Expected failures publish events; unexpected ones throw to the DLQ. Logs never carry the data.
 */

export const logger = new Logger();
const tracer = new Tracer();

const FETCH_TIMEOUT_MS = 20_000;
/** 回補一個點（30 年）的請求逾時；4 點 × 25 秒仍在函數逾時 120 秒內 / Per-point timeout for the 30-year request. */
const BASELINE_FETCH_TIMEOUT_MS = 25_000;
const ATHENA_POLL_MS = 1_000;
const ATHENA_MAX_WAIT_MS = 60_000;

const EventSchema = z.union([
  z.object({
    source: z.enum(SOURCE_IDS),
    backfill: z.boolean().optional(),
    inject: z.enum(INJECTIONS).optional(),
    now: z.string().datetime().optional(),
  }).strict(),
  z.object({ check: z.literal('freshness'), now: z.string().datetime().optional() }).strict(),
  // A4：沒有 inject、now、backfill（一律真實資料、實際時鐘）/ No inject, now or backfill.
  z.object({ source: z.literal('open-meteo'), baseline: z.object({ lots: BaselineLotsSchema }).strict() }).strict(),
]);
export type IngestEvent = z.infer<typeof EventSchema>;
type SourceEvent = Exclude<Extract<IngestEvent, { source: SourceId }>, { baseline: unknown }>;

let s3: S3Client | undefined;
let eb: EventBridgeClient | undefined;
let athena: AthenaClient | undefined;
let fetcher: typeof fetch = (...a) => fetch(...a);
let clock = () => new Date();
let pollMs = ATHENA_POLL_MS;

export function setDepsForTesting(
  d: { s3?: S3Client; eb?: EventBridgeClient; athena?: AthenaClient; fetch?: typeof fetch; now?: () => Date; pollMs?: number } | undefined,
): void {
  s3 = d?.s3;
  eb = d?.eb;
  athena = d?.athena;
  fetcher = d?.fetch ?? ((...a) => fetch(...a));
  clock = d?.now ?? (() => new Date());
  pollMs = d?.pollMs ?? ATHENA_POLL_MS;
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}
const testHooksAllowed = () => process.env.ALLOW_TEST_HOOKS === 'true';
const s3c = () => (s3 ??= tracer.captureAWSv3Client(new S3Client({})));
const ebc = () => (eb ??= tracer.captureAWSv3Client(new EventBridgeClient({})));
const athenac = () => (athena ??= tracer.captureAWSv3Client(new AthenaClient({})));

export type IngestSummary =
  | { readonly outcome: 'raw'; readonly source: SourceId; readonly rows: number; readonly response: string; readonly injected: boolean }
  | { readonly outcome: 'quarantined'; readonly source: SourceId; readonly reason: string; readonly response: string; readonly injected: boolean }
  | { readonly outcome: 'freshness'; readonly checked: number; readonly stale: number }
  | { readonly outcome: 'baseline'; readonly lots: readonly string[]; readonly rows: number };

async function publish(entries: PutEventsRequestEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const out = await ebc().send(new PutEventsCommand({ Entries: entries }));
  if ((out.FailedEntryCount ?? 0) > 0) throw new Error(`PutEvents failed for ${out.FailedEntryCount} entries`);
}

/** 環境變數 ENABLED_SOURCES（逗號分隔；CDK 由 config 設定）/ Enabled sources, set by CDK from config. */
export function enabledSources(): SourceId[] {
  const list = env('ENABLED_SOURCES').split(',').map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((s) => !isSourceId(s));
  if (bad.length > 0) throw new Error(`unknown source in ENABLED_SOURCES: ${bad.join(',')}`);
  return list as SourceId[];
}

/**
 * A4 回補：點依序處理，每點寫完才做下一點（中途失敗時，已完成的點保留；同一天重跑同一份回應會覆寫同一個鍵）。
 * 非 2xx（含 429）→ 丟錯。手動以同步呼叫執行 → Lambda 不重試，不會連續打 Open-Meteo（規格 §4 風險）。
 * Points are processed in order; HTTP errors (including 429) throw. Invoked synchronously, so Lambda does not retry.
 */
async function baseline(lots: readonly string[], now: Date): Promise<IngestSummary> {
  if (!enabledSources().includes('open-meteo')) throw new Error('source open-meteo disabled in this environment');
  const bucket = env('LAKE_BUCKET');
  let rows = 0;
  for (const lot of lots) {
    const point = baselinePoint(lot);
    const t0 = Date.now();
    const res = await fetcher(baselineUrl(point), { signal: AbortSignal.timeout(BASELINE_FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`open-meteo baseline ${lot}: HTTP ${res.status}`);
    const body = await res.text();
    const fetchMs = Date.now() - t0;
    const sha = sha256Hex(body);
    const parsed = parseBaseline(body, point, now);
    if (!parsed.ok) throw new Error(`open-meteo baseline ${lot}: ${parsed.reason}`);
    await s3c().send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: baselineKey(lot, now, sha),
        Body: gzipJsonl(parsed.rows),
        ContentType: 'application/x-ndjson',
        ContentEncoding: 'gzip',
        Metadata: meta(OPEN_METEO_SOURCE_ID, sha),
      }),
    );
    rows += parsed.rows.length;
    // 量測用：耗時與回應大小（不記內容）/ For the M6 measurement: timing and size only.
    logger.info('baseline point', { lot, rows: parsed.rows.length, response: sha.slice(0, 12), fetch_ms: fetchMs, bytes: body.length });
  }
  return { outcome: 'baseline', lots, rows };
}

async function ingest(e: SourceEvent, now: Date, eventTime: Date): Promise<IngestSummary> {
  // 這個環境沒有啟用的來源（例：Prod 在 IMF 書面確認前）→ 拒絕，不連外部、不寫任何東西。
  // Sources not enabled here (e.g. IMF in Prod before written confirmation) are rejected without any I/O.
  if (!enabledSources().includes(e.source)) throw new Error(`source ${e.source} disabled in this environment`);
  const spec = SOURCES[e.source];
  const bucket = env('LAKE_BUCKET');
  const injected = e.inject !== undefined;
  let body: string;
  if (e.inject) {
    // Prod 收到注入：丟錯，不寫任何東西（同步呼叫的人看得到錯誤）/ Prod rejects injection without writing anything.
    if (!testHooksAllowed()) throw new Error('injection disabled in this environment');
    body = spec.injection(e.inject);
  } else {
    const res = await fetcher(spec.url(now, e.backfill === true), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: spec.accept } });
    // 非 2xx 是來源或網路問題（非預期）→ 丟錯重試 / Non-2xx is unexpected → throw and retry.
    if (!res.ok) throw new Error(`${e.source}: HTTP ${res.status}`);
    body = await res.text();
  }
  const sha = sha256Hex(body);
  const parsed = spec.parse(body, { now, backfill: e.backfill === true, injected });
  if (!parsed.ok) {
    const key = quarantineKey(e.source, now, sha);
    await s3c().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'application/json', Metadata: meta(spec.dataSourceId, sha) }));
    await publish([dataQualityFailed(env('EVENT_BUS_NAME'), { source: e.source, stage: 'ingest', reason: parsed.reason, dt: utcDate(now), injected }, eventTime)]);
    return { outcome: 'quarantined', source: e.source, reason: parsed.reason, response: sha.slice(0, 12), injected };
  }
  const key = rawKey(e.source, now, sha);
  await s3c().send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: gzipJsonl(parsed.rows), ContentType: 'application/x-ndjson', ContentEncoding: 'gzip', Metadata: meta(spec.dataSourceId, sha) }),
  );
  return { outcome: 'raw', source: e.source, rows: parsed.rows.length, response: sha.slice(0, 12), injected };
}

/** S3 metadata：回應雜湊、來源編號（不加加密標頭：由 bucket 預設加密套用 CMK，P2a 教訓）/ No SSE headers (bucket default). */
function meta(dataSourceId: string, sha: string): Record<string, string> {
  return { 'response-sha256': sha, 'source-id': dataSourceId };
}

async function athenaScalar(sql: string): Promise<string | undefined> {
  const start = await athenac().send(new StartQueryExecutionCommand({ QueryString: sql, WorkGroup: env('WORKGROUP') }));
  const id = start.QueryExecutionId;
  if (!id) throw new Error('Athena returned no QueryExecutionId');
  const deadline = Date.now() + ATHENA_MAX_WAIT_MS;
  for (;;) {
    const q = await athenac().send(new GetQueryExecutionCommand({ QueryExecutionId: id }));
    const state = q.QueryExecution?.Status?.State;
    if (state === 'SUCCEEDED') break;
    if (state === 'FAILED' || state === 'CANCELLED') throw new Error(`Athena query ${state}: ${q.QueryExecution?.Status?.StateChangeReason ?? ''}`);
    if (Date.now() > deadline) throw new Error('Athena query timed out');
    await sleep(pollMs);
  }
  const r = await athenac().send(new GetQueryResultsCommand({ QueryExecutionId: id, MaxResults: 2 }));
  return r.ResultSet?.Rows?.[1]?.Data?.[0]?.VarCharValue;
}

async function listSnapshots(bucket: string, table: string): Promise<string[]> {
  const prefixes: string[] = [];
  let token: string | undefined;
  do {
    const out = await s3c().send(new ListObjectsV2Command({ Bucket: bucket, Prefix: curatedPrefix(table), Delimiter: '/', ContinuationToken: token }));
    for (const p of out.CommonPrefixes ?? []) if (p.Prefix) prefixes.push(p.Prefix);
    token = out.IsTruncated ? out.NextContinuationToken : undefined;
  } while (token);
  return prefixes;
}

async function freshness(now: Date, eventTime: Date): Promise<IngestSummary> {
  const bucket = env('LAKE_BUCKET');
  const entries: PutEventsRequestEntry[] = [];
  const sources = enabledSources();
  for (const source of sources) {
    const spec = SOURCES[source];
    const snapshot = latestSnapshot(await listSnapshots(bucket, spec.curatedTable));
    const last = snapshot ? await athenaScalar(freshnessSql(spec, CURATED_DATABASE, snapshot)) : undefined;
    const v = judge(spec, last, now);
    logger.info('freshness', { source, snapshot: snapshot ?? 'none', last_observation: last ?? 'none', stale: v.stale });
    if (v.stale) {
      entries.push(dataStale(env('EVENT_BUS_NAME'), { source, table: spec.curatedTable, last_observation: last ?? 'none', threshold: v.threshold }, eventTime));
    }
  }
  await publish(entries);
  return { outcome: 'freshness', checked: sources.length, stale: entries.length };
}

export async function handler(event: unknown): Promise<IngestSummary> {
  const started = Date.now();
  const parsed = EventSchema.safeParse(event);
  if (!parsed.success) throw new Error('unsupported event');
  const e = parsed.data;
  if ('baseline' in e) {
    const summary = await baseline(e.baseline.lots, clock());
    logger.info('procurement ingest', { ...summary, ms: Date.now() - started });
    return summary;
  }
  // `now` 只在 Dev 接受（M7 測試新鮮度）/ `now` is a Dev-only test hook.
  if (e.now !== undefined && !testHooksAllowed()) throw new Error('now override disabled in this environment');
  // `now` 只用於判斷（視窗、過期）；事件時間一律是實際時鐘（A1 M7 發現：信件曾顯示未來時間）。
  // `now` only drives the logic; event timestamps always use the real clock (found in A1 M7).
  const eventTime = clock();
  const now = e.now ? new Date(e.now) : eventTime;
  const summary = 'check' in e ? await freshness(now, eventTime) : await ingest(e, now, eventTime);
  logger.info('procurement ingest', { ...summary, ms: Date.now() - started });
  return summary;
}
