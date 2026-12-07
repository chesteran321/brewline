import { createHash } from 'node:crypto';
import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, NoSuchKey, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { EdiRepo } from '../edi/edi-repo';
import { checkAgainstShipment, fileIsSynthetic, isLate, toEquipmentEvent } from '../edi/mapping';
import { parseIftsta } from '../edi/mig';
import type { EdiReason } from '../edi/model';
import { ShipmentRepo } from '../shipment-repo';

/**
 * IFTSTA 解析函數（P2d，規格 §5，D4）：lake 的 `edi/inbound/` 新物件 → S3 → EventBridge（預設 bus）→ 規則 → 這個函數。
 * IFTSTA parser: new edi/inbound/ objects arrive through S3 → EventBridge (default bus) → rule.
 *
 * 順序：讀檔 → sha256 → 已有標記？（duplicate_file：只補搬檔）→ 解析 → 讀貨運 → 一個交易（標記＋事件）
 *       → CopyObject 到 archive／quarantine → DeleteObject inbound。先寫 DynamoDB、再搬檔：搬檔失敗重試時讀到標記，只補搬檔。
 * Order: read → hash → marker? → parse → shipment → transaction → copy → delete. DynamoDB first, so a retry
 * after a failed move only finishes the move.
 *
 * - 預期失敗（檔案本身壞掉）：不丟錯；寫 quarantined 標記（Streams → EdiParseFailed → ops-alerts）、搬到 quarantine。
 * - 非預期失敗（DynamoDB、S3、程式錯誤）：丟錯 → Lambda 重試 2 次 → shipment-dlq（告警）。
 * - 日誌只記結果、原因代碼、檔案雜湊前 12 碼、耗時；不記貨運 ID、貨櫃號、訂艙號、檔案內容（CLAUDE.md、E10）。
 * Expected failures are quarantined without throwing; unexpected ones throw to the DLQ. Logs carry no identifiers.
 */

export const logger = new Logger();
const tracer = new Tracer();

export const INBOUND_PREFIX = 'edi/inbound/';
export const ARCHIVE_PREFIX = 'edi/archive/';
export const QUARANTINE_PREFIX = 'edi/quarantine/';
/** 一個事件一個檔案，正常約 400 bytes；超過 64 KiB 視為壞檔 / One event per file; anything over 64 KiB is rejected. */
export const MAX_FILE_BYTES = 64 * 1024;
/** 連讀都不讀的上限（非預期）/ Above this the object is not even read. */
const MAX_READ_BYTES = 10 * 1024 * 1024;

const EventSchema = z.object({
  'detail-type': z.literal('Object Created'),
  detail: z.object({
    bucket: z.object({ name: z.string() }),
    object: z.object({ key: z.string(), size: z.number().int().min(0).optional() }),
  }),
});

let edi: EdiRepo | undefined;
let shipments: ShipmentRepo | undefined;
let s3: S3Client | undefined;
let clock = () => new Date();

export function setDepsForTesting(d: { edi?: EdiRepo; shipments?: ShipmentRepo; s3?: S3Client; now?: () => Date } | undefined): void {
  edi = d?.edi;
  shipments = d?.shipments;
  s3 = d?.s3;
  clock = d?.now ?? (() => new Date());
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export type ParserOutcome = 'archived' | 'quarantined' | 'duplicate_event' | 'duplicate_file' | 'ignored';

export interface ParserSummary {
  readonly outcome: ParserOutcome;
  readonly reason?: EdiReason;
  /** sha256 前 12 碼（不是識別碼）/ First 12 hex characters of the file hash. */
  readonly file?: string;
  readonly late?: boolean;
}

/** `edi/inbound/dt=…/<name>.edi` → `edi/<archive|quarantine>/dt=<處理的 UTC 日期>/<name>.edi` */
export function destinationKey(key: string, outcome: 'archived' | 'quarantined', now: Date): string {
  const name = key.slice(key.lastIndexOf('/') + 1);
  const prefix = outcome === 'archived' ? ARCHIVE_PREFIX : QUARANTINE_PREFIX;
  return `${prefix}dt=${now.toISOString().slice(0, 10)}/${name}`;
}

/** 搬檔＝複製（不帶加密標頭，由預設加密套用 CMK）＋刪除 / Copy without SSE headers (default encryption) then delete. */
async function move(client: S3Client, bucket: string, key: string, dest: string): Promise<void> {
  await client.send(new CopyObjectCommand({ Bucket: bucket, Key: dest, CopySource: `${bucket}/${key.split('/').map(encodeURIComponent).join('/')}` }));
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export const handler = async (event: unknown): Promise<ParserSummary> => {
  const started = Date.now();
  const parsed = EventSchema.safeParse(event);
  if (!parsed.success) throw new Error('not an S3 Object Created event');
  const { bucket, object } = parsed.data.detail;
  // 規則已經限定 bucket 與前綴；這裡再檢查一次（縱深防禦）/ The rule filters already; check again.
  if (bucket.name !== env('LAKE_BUCKET') || !object.key.startsWith(INBOUND_PREFIX) || !object.key.endsWith('.edi')) {
    logger.warn('object outside the EDI inbound prefix ignored');
    return { outcome: 'ignored' };
  }
  if ((object.size ?? 0) > MAX_READ_BYTES) throw new Error('EDI object too large to read');

  const doc = () => DynamoDBDocumentClient.from(tracer.captureAWSv3Client(new DynamoDBClient({})), { marshallOptions: { removeUndefinedValues: true } });
  edi ??= new EdiRepo(doc(), env('TABLE_NAME'));
  shipments ??= new ShipmentRepo(doc(), env('TABLE_NAME'));
  s3 ??= tracer.captureAWSv3Client(new S3Client({}));

  // S3 → EventBridge 是「至少一次」：同一個上傳事件第二次送到時，檔案已經搬走 → NoSuchKey → 略過（不進 DLQ）。
  // 要拿到 404 而不是 403，角色需要 edi/inbound/ 前綴的 s3:ListBucket；AccessDenied 仍丟錯（不吞掉權限問題）。
  // Delivery is at least once: a repeated event finds the object gone (NoSuchKey) and is ignored. AccessDenied throws.
  let res;
  try {
    res = await s3.send(new GetObjectCommand({ Bucket: bucket.name, Key: object.key }));
  } catch (err) {
    if (err instanceof NoSuchKey || (err as Error).name === 'NoSuchKey') {
      logger.info('edi object already processed', { outcome: 'ignored' });
      return { outcome: 'ignored' };
    }
    throw err;
  }
  const bytes = Buffer.from(await res.Body!.transformToByteArray());
  if (bytes.length > MAX_READ_BYTES) throw new Error('EDI object too large to read');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = sha256.slice(0, 12);
  const now = clock();

  const finish = async (summary: ParserSummary, dest: 'archived' | 'quarantined'): Promise<ParserSummary> => {
    await move(s3!, bucket.name, object.key, destinationKey(object.key, dest, now));
    logger.info('edi file processed', { ...summary, ms: Date.now() - started });
    return summary;
  };

  // 檔案層冪等：處理過的檔（含壞檔）只補搬檔，不再寫入或通知 / Seen before: only finish the move.
  const seen = await edi.getFile(sha256);
  if (seen) return finish({ outcome: 'duplicate_file', file, ...(seen.reason ? { reason: seen.reason } : {}) }, seen.outcome);

  const quarantine = async (reason: EdiReason, extra: { shipmentId?: string; synthetic?: boolean } = {}) => {
    const fresh = await edi!.recordQuarantined(sha256, reason, now, extra);
    return finish({ outcome: fresh ? 'quarantined' : 'duplicate_file', reason, file }, 'quarantined');
  };

  if (bytes.length > MAX_FILE_BYTES) return quarantine('file_too_large');
  // MIG 只允許 ASCII；latin1 解碼讓非 ASCII 位元組保留下來、由語法層拒絕 / Non-ASCII bytes survive and are rejected.
  const mig = parseIftsta(bytes.toString('latin1'));
  if (!mig.ok) return quarantine(mig.reason);
  const msg = mig.message;

  const shipment = await shipments.getShipment(msg.shipmentRef, true);
  if (!shipment) return quarantine('reference_not_found', { synthetic: fileIsSynthetic(msg) === true });
  const synthetic = shipment.synthetic === true;
  const failure = checkAgainstShipment(msg, shipment);
  if (failure) return quarantine(failure, { shipmentId: shipment.shipment_id, synthetic });

  const ev = toEquipmentEvent(msg, shipment);
  const late = isLate(now, ev.eventDateTime);
  const result = await edi.recordArchived(sha256, shipment.shipment_id, ev, { now, late, synthetic });
  return finish({ outcome: result, file, late }, 'archived');
};
