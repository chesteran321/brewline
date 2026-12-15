import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, StartQueryExecutionCommand } from '@aws-sdk/client-athena';
import { ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { buildDashboard } from '../dashboard/build';
import { Point, SERVING_KEY } from '../dashboard/model';
import { coffeeSql, fxSql } from '../dashboard/sql';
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
 *
 * 日誌只記各區塊狀態、筆數、大小、耗時；不記數值（規格 §2）。
 * Logs carry block statuses, counts, size and duration only — never the values.
 */

export const logger = new Logger();
const tracer = new Tracer();

const ATHENA_POLL_MS = 1_000;
const ATHENA_MAX_WAIT_MS = 60_000;

const EventSchema = z.object({ build: z.literal('dashboard') }).strict();

let s3: S3Client | undefined;
let athena: AthenaClient | undefined;
let clock = () => new Date();
let pollMs = ATHENA_POLL_MS;

export function setDepsForTesting(d: { s3?: S3Client; athena?: AthenaClient; now?: () => Date; pollMs?: number } | undefined): void {
  s3 = d?.s3;
  athena = d?.athena;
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

export interface AnalyticsSummary {
  readonly outcome: 'dashboard';
  readonly fx: string;
  readonly coffee_price: string;
  readonly weather_anomaly: string;
  readonly fx_rows: number;
  readonly coffee_rows: number;
  readonly bytes: number;
}

export async function handler(event: unknown): Promise<AnalyticsSummary> {
  const started = Date.now();
  if (!EventSchema.safeParse(event).success) throw new Error('unsupported event');
  const bucket = env('LAKE_BUCKET');
  const enabled = enabledSources();

  const snapshots: Partial<Record<SourceId, string>> = {};
  for (const s of enabled) {
    const snap = await latestSnapshotOf(bucket, s);
    if (snap) snapshots[s] = snap;
  }
  const fxRows = snapshots['cbc-fx'] ? (await queryRows(fxSql(snapshots['cbc-fx']))).map(([d = '', v = '']) => [d, v] as Point) : undefined;
  const coffeeRows = snapshots['imf-pcps']
    ? (await queryRows(coffeeSql(snapshots['imf-pcps']))).map(([s = '', m = '', v = '']) => [s, m, v] as const)
    : undefined;

  const dashboard = buildDashboard({ env: env('ENV_NAME'), generatedAt: clock(), enabled, snapshots, fxRows, coffeeRows });
  const body = JSON.stringify(dashboard);
  // 不帶加密標頭：由 bucket 預設加密套用 CMK（P2a 教訓）/ No SSE headers: the bucket default applies the CMK.
  await s3c().send(new PutObjectCommand({ Bucket: bucket, Key: SERVING_KEY, Body: body, ContentType: 'application/json; charset=utf-8' }));

  const summary: AnalyticsSummary = {
    outcome: 'dashboard',
    fx: dashboard.fx.status,
    coffee_price: dashboard.coffee_price.status,
    weather_anomaly: dashboard.weather_anomaly.status,
    fx_rows: fxRows?.length ?? 0,
    coffee_rows: coffeeRows?.length ?? 0,
    bytes: Buffer.byteLength(body),
  };
  logger.info('procurement dashboard', { ...summary, ms: Date.now() - started });
  return summary;
}
