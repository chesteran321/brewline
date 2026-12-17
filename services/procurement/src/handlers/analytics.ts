import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand } from '@aws-sdk/client-athena';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient, PutEventsCommand, PutEventsRequestEntry } from '@aws-sdk/client-eventbridge';
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { readDashboard } from '../api/serving-reader';
import { ArrivalReader, greenAgingBlock, newlyAging, parseThreshold } from '../dashboard/aging';
import { LotArrivalRepo } from '../dashboard/aging-repo';
import { buildDashboard } from '../dashboard/build';
import { NORMALS_PREFIX, Point, SERVING_KEY } from '../dashboard/model';
import { coffeeSql, fxSql } from '../dashboard/sql';
import {
  normalsChecksum,
  normalsDqProblems,
  normalsDqSql,
  normalsReadSql,
  normalsTableProblems,
  normalsUnloadSql,
  weatherAnomalyBlock,
  weatherSql,
} from '../dashboard/weather';
import { greenLotAging } from '../events';
import { latestSnapshot } from '../freshness';
import { SourceId, curatedPrefix, isSourceId } from '../model';
import { SOURCES } from '../sources';

/**
 * 採購儀表板預先計算（P2f A1，規格 2026-12-15 §2、D1）。每日排程 `{build: "dashboard"}`：
 * Pre-computes the procurement dashboard (daily schedule):
 *
 * 1. 每個啟用來源：列出 `curated/<table>/snapshot=…/` → 最新快照 → 一個只讀該分區的 Athena 查詢。
 * 2. 組好**整份** JSON（純函數）之後才寫入固定鍵 → 失敗時不會留下半份檔案，前一天的檔案保留。
 * 3. 任何 AWS 錯誤都丟出 → 非同步重試 2 次 → procurement-dlq → 既有告警（不新增告警）。
 * 4. A3 生豆老化（§5、D6／D7）：讀 DynamoDB（只讀、只有 Query）→ 和**寫入前**的 `dashboard.json` 比對 →
 *    剛跨過門檻的批次各發一個 `GreenLotAging` → 最後才寫檔。順序是「先發事件、再寫檔」：
 *    寫檔失敗時重試會再發一次（重複的信），反過來則會永遠漏發；重複比漏掉好。
 *    `now`（**只有 Dev**，`ALLOW_TEST_HOOKS=true`）只影響老化判斷；`generated_at` 與事件時間一律是實際時鐘。
 *
 * 日誌只記各區塊狀態、筆數、大小、耗時；不記數值（規格 §2）。
 * Logs carry block statuses, counts, size and duration only — never the values.
 */

export const logger = new Logger();
const tracer = new Tracer();

const ATHENA_POLL_MS = 1_000;
const ATHENA_MAX_WAIT_MS = 60_000;

const EventSchema = z.union([
  z.object({ build: z.literal('dashboard'), now: z.string().datetime().optional() }).strict(),
  // A4：1991–2020 基準表（手動；沒有 now）/ The normals table (manual; no `now`).
  z.object({ build: z.literal('weather-normals') }).strict(),
]);

let s3: S3Client | undefined;
let athena: AthenaClient | undefined;
let eb: EventBridgeClient | undefined;
let arrivals: ArrivalReader | undefined;
let clock = () => new Date();
let pollMs = ATHENA_POLL_MS;

export function setDepsForTesting(
  d: { s3?: S3Client; athena?: AthenaClient; eb?: EventBridgeClient; arrivals?: ArrivalReader; now?: () => Date; pollMs?: number } | undefined,
): void {
  s3 = d?.s3;
  athena = d?.athena;
  eb = d?.eb;
  arrivals = d?.arrivals;
  clock = d?.now ?? (() => new Date());
  pollMs = d?.pollMs ?? ATHENA_POLL_MS;
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}
const s3c = () => (s3 ??= tracer.captureAWSv3Client(new S3Client({})));
const athenac = () => (athena ??= tracer.captureAWSv3Client(new AthenaClient({})));
const ebc = () => (eb ??= tracer.captureAWSv3Client(new EventBridgeClient({})));
const arrivalReader = () =>
  (arrivals ??= new LotArrivalRepo(DynamoDBDocumentClient.from(tracer.captureAWSv3Client(new DynamoDBClient({}))), env('TABLE_NAME')));
const testHooksAllowed = () => process.env.ALLOW_TEST_HOOKS === 'true';

async function publish(entries: PutEventsRequestEntry[]): Promise<void> {
  // PutEvents 一次最多 10 筆；批次最多 7 個 / At most 10 entries per call; there are at most 7 sea lots.
  for (let i = 0; i < entries.length; i += 10) {
    const out = await ebc().send(new PutEventsCommand({ Entries: entries.slice(i, i + 10) }));
    if ((out.FailedEntryCount ?? 0) > 0) throw new Error(`PutEvents failed for ${out.FailedEntryCount} entries`);
  }
}

/** 環境變數 ENABLED_SOURCES（CDK 由 config 設定，與擷取函數相同）/ Enabled sources, same as the ingest function. */
export function enabledSources(): SourceId[] {
  const list = env('ENABLED_SOURCES').split(',').map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((s) => !isSourceId(s));
  if (bad.length > 0) throw new Error(`unknown source in ENABLED_SOURCES: ${bad.join(',')}`);
  return list as SourceId[];
}

/** 執行查詢並取回所有列（不含標題列；結果超過 1000 列時翻頁）/ Runs a query and returns all data rows (paged). */
export async function queryRows(sql: string): Promise<string[][]> {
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
  const rows: string[][] = [];
  let token: string | undefined;
  let first = true;
  do {
    const r = await athenac().send(new GetQueryResultsCommand({ QueryExecutionId: id, MaxResults: 1000, NextToken: token }));
    const page = (r.ResultSet?.Rows ?? []).map((row) => (row.Data ?? []).map((c) => c.VarCharValue ?? ''));
    // 標題列只在第一頁 / The header row is only on the first page.
    rows.push(...(first ? page.slice(1) : page));
    first = false;
    token = r.NextToken;
  } while (token);
  return rows;
}

async function latestSnapshotOf(bucket: string, source: SourceId): Promise<string | undefined> {
  const prefixes: string[] = [];
  let token: string | undefined;
  do {
    const out = await s3c().send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: curatedPrefix(SOURCES[source].curatedTable), Delimiter: '/', ContinuationToken: token }),
    );
    for (const p of out.CommonPrefixes ?? []) if (p.Prefix) prefixes.push(p.Prefix);
    token = out.IsTruncated ? out.NextContinuationToken : undefined;
  } while (token);
  return latestSnapshot(prefixes);
}

export interface NormalsSummary {
  readonly outcome: 'weather-normals';
  readonly lots: number;
  readonly rows: number;
  readonly deleted: number;
  /** 內容雜湊前 16 碼（重跑應相同，M6）/ Content hash prefix; a rerun must match. */
  readonly checksum: string;
}

/** 刪掉基準表的所有物件（UNLOAD 要求目的地為空）/ Empties the normals prefix (UNLOAD needs an empty destination). */
async function emptyNormalsPrefix(bucket: string): Promise<number> {
  let deleted = 0;
  let token: string | undefined;
  do {
    const out = await s3c().send(new ListObjectsV2Command({ Bucket: bucket, Prefix: NORMALS_PREFIX, ContinuationToken: token }));
    const keys = (out.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
    if (keys.length > 0) {
      const r = await s3c().send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }));
      if ((r.Errors ?? []).length > 0) throw new Error(`DeleteObjects failed for ${r.Errors!.length} objects`);
      deleted += keys.length;
    }
    token = out.IsTruncated ? out.NextContinuationToken : undefined;
  } while (token);
  return deleted;
}

/**
 * A4 `{build:"weather-normals"}`：DQ（raw baseline）→ 不通過丟錯、什麼都不寫 → 清空 → UNLOAD → 讀回檢查＋checksum。
 * 重跑：同樣的 raw → 同樣的表（decimal 運算）→ 同樣的 checksum。
 * DQ on the raw baseline (throw without writing on failure) → empty → UNLOAD → read back, check and hash.
 */
async function buildNormals(bucket: string, started: number): Promise<NormalsSummary> {
  if (!enabledSources().includes('open-meteo')) throw new Error('source open-meteo disabled in this environment');
  const dq = normalsDqProblems(await queryRows(normalsDqSql()));
  // 問題清單只有批次、筆數與計數（沒有降雨值）/ Problems carry lot ids and counts only.
  if (dq.length > 0) throw new Error(`weather normals DQ failed: ${dq.join('; ')}`);
  const deleted = await emptyNormalsPrefix(bucket);
  await queryRows(normalsUnloadSql(bucket));
  const rows = await queryRows(normalsReadSql());
  const problems = normalsTableProblems(rows);
  if (problems.length > 0) throw new Error(`weather normals check failed: ${problems.join('; ')}`);
  const summary: NormalsSummary = {
    outcome: 'weather-normals',
    lots: new Set(rows.map((r) => r[0])).size,
    rows: rows.length,
    deleted,
    checksum: normalsChecksum(rows).slice(0, 16),
  };
  logger.info('procurement weather normals', { ...summary, ms: Date.now() - started });
  return summary;
}

export interface AnalyticsSummary {
  readonly outcome: 'dashboard';
  readonly fx: string;
  readonly coffee_price: string;
  readonly weather_anomaly: string;
  readonly green_lots: number;
  readonly green_aging: number;
  readonly green_notified: number;
  readonly fx_rows: number;
  readonly coffee_rows: number;
  readonly weather_rows: number;
  readonly bytes: number;
}

export async function handler(event: unknown): Promise<AnalyticsSummary | NormalsSummary> {
  const started = Date.now();
  const parsed = EventSchema.safeParse(event);
  if (!parsed.success) throw new Error('unsupported event');
  if (parsed.data.build === 'weather-normals') return buildNormals(env('LAKE_BUCKET'), started);
  // `now` 只在 Dev 接受（M5 老化測試）/ `now` is a Dev-only test hook.
  if (parsed.data.now !== undefined && !testHooksAllowed()) throw new Error('now override disabled in this environment');
  const realNow = clock();
  const judgeNow = parsed.data.now !== undefined ? new Date(parsed.data.now) : realNow;
  const bucket = env('LAKE_BUCKET');
  const enabled = enabledSources();
  const threshold = parseThreshold(process.env.AGING_THRESHOLD_MONTHS);
  const busName = env('EVENT_BUS_NAME');

  const snapshots: Partial<Record<SourceId, string>> = {};
  for (const s of enabled) {
    const snap = await latestSnapshotOf(bucket, s);
    if (snap) snapshots[s] = snap;
  }
  const fxRows = snapshots['cbc-fx'] ? (await queryRows(fxSql(snapshots['cbc-fx']))).map(([d = '', v = '']) => [d, v] as Point) : undefined;
  const coffeeRows = snapshots['imf-pcps']
    ? (await queryRows(coffeeSql(snapshots['imf-pcps']))).map(([s = '', m = '', v = '']) => [s, m, v] as const)
    : undefined;
  // A4：天氣異常（最新快照一個分區＋基準表；基準表沒有檔案 → baseline_missing）/ Weather anomaly.
  const weatherRows = snapshots['open-meteo'] ? await queryRows(weatherSql(snapshots['open-meteo'])) : undefined;
  const weather = weatherAnomalyBlock(weatherRows, enabled.includes('open-meteo'));

  // A3：老化區塊 → 和寫入前的檔案比對 → 剛跨過門檻的才發事件（D7）/ Aging, compared with the file before overwriting.
  const greenAging = await greenAgingBlock(arrivalReader(), judgeNow, threshold);
  const previous = await readDashboard(s3c(), bucket);
  const crossed = newlyAging(greenAging, previous);
  await publish(
    crossed.map((l) =>
      greenLotAging(
        busName,
        { lot_id: l.lot_id, last_arrival_date: l.last_arrival_date, months_in_stock: l.months_in_stock, threshold_months: threshold, synthetic: l.synthetic },
        realNow,
      ),
    ),
  );

  const dashboard = buildDashboard({ env: env('ENV_NAME'), generatedAt: realNow, enabled, snapshots, fxRows, coffeeRows, greenAging, weather });
  const body = JSON.stringify(dashboard);
  // 不帶加密標頭：由 bucket 預設加密套用 CMK（P2a 教訓）/ No SSE headers: the bucket default applies the CMK.
  await s3c().send(new PutObjectCommand({ Bucket: bucket, Key: SERVING_KEY, Body: body, ContentType: 'application/json; charset=utf-8' }));

  const summary: AnalyticsSummary = {
    outcome: 'dashboard',
    fx: dashboard.fx.status,
    coffee_price: dashboard.coffee_price.status,
    weather_anomaly: dashboard.weather_anomaly.status,
    green_lots: greenAging.lots.length,
    green_aging: greenAging.lots.filter((l) => l.aging).length,
    green_notified: crossed.length,
    fx_rows: fxRows?.length ?? 0,
    coffee_rows: coffeeRows?.length ?? 0,
    weather_rows: weatherRows?.length ?? 0,
    bytes: Buffer.byteLength(body),
  };
  logger.info('procurement dashboard', { ...summary, ms: Date.now() - started });
  return summary;
}
