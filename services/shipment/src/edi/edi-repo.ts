import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { META_SK, shipPk } from '../model';
import { DcsaEquipmentEvent, EDI_FILE_TTL_DAYS, EdiFileItem, EdiFileItemSchema, EdiReason, EquipmentEventItem, ediFilePk } from './model';

/**
 * IFTSTA 解析器的資料存取（P2d，規格 §4.1）。函數自己的角色：GetItem／PutItem 限 `SHIP#*`、`EDIFILE#*`，
 * PutItem 的欄位限 EDI_WRITE_ATTRIBUTES；沒有 Update／Delete／Query。
 * Data access for the IFTSTA parser. GetItem/PutItem on SHIP# and EDIFILE# only; no update, delete or query.
 *
 * 兩層冪等（H7）：
 *   - 檔案層：標記 `EDIFILE#<sha256>` 以 attribute_not_exists 寫入；已存在 → duplicate_file。
 *   - 事件層：事件 sk 含決定性 eventID，以 attribute_not_exists 寫入；已存在 → 只寫標記（duplicate_event）。
 * Two idempotency layers: the file marker and the deterministic event id, both written with attribute_not_exists.
 */

export type ArchiveResult = 'archived' | 'duplicate_event' | 'duplicate_file';

const ttl = (now: Date) => Math.floor(now.getTime() / 1000) + EDI_FILE_TTL_DAYS * 86_400;
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

function cancellationCodes(err: unknown): string[] | undefined {
  return err instanceof TransactionCanceledException ? (err.CancellationReasons ?? []).map((r) => r.Code ?? 'None') : undefined;
}

export class EdiRepo {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async getFile(sha256: string): Promise<EdiFileItem | undefined> {
    const out = await this.doc.send(new GetCommand({ TableName: this.tableName, Key: { pk: ediFilePk(sha256), sk: META_SK }, ConsistentRead: true }));
    const p = EdiFileItemSchema.safeParse(out.Item);
    return p.success ? p.data : undefined;
  }

  /**
   * 預期失敗：只寫標記（outcome=quarantined）。標記的 INSERT 經 Streams 發布 EdiParseFailed（Outbox，D6）。
   * 標記已存在 → false（同一個壞檔重送：不再通知）。
   * Expected failure: write the quarantined marker only; its INSERT publishes EdiParseFailed via Streams.
   */
  async recordQuarantined(sha256: string, reason: EdiReason, now: Date, extra: { shipmentId?: string; synthetic?: boolean } = {}): Promise<boolean> {
    const item: EdiFileItem = {
      pk: ediFilePk(sha256),
      sk: META_SK,
      entity: 'EdiFile',
      outcome: 'quarantined',
      reason,
      ...(extra.shipmentId ? { shipment_id: extra.shipmentId } : {}),
      received_at: iso(now),
      ...(extra.synthetic ? { synthetic: true as const } : {}),
      expires_at: ttl(now),
    };
    try {
      await this.doc.send(new PutCommand({ TableName: this.tableName, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }));
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  }

  /**
   * 成功：一個交易＝標記（archived）＋設備事件。事件已存在（跨檔重複）→ 再寫一次只有標記的交易。
   * Success: marker + event in one transaction; if the event already exists, write the marker alone.
   */
  async recordArchived(
    sha256: string,
    shipmentId: string,
    event: DcsaEquipmentEvent,
    opts: { now: Date; late: boolean; synthetic: boolean },
  ): Promise<ArchiveResult> {
    const syn = opts.synthetic ? { synthetic: true as const } : {};
    const marker = (duplicateEvent: boolean): EdiFileItem => ({
      pk: ediFilePk(sha256),
      sk: META_SK,
      entity: 'EdiFile',
      outcome: 'archived',
      shipment_id: shipmentId,
      event_ids: [event.eventID],
      ...(duplicateEvent ? { duplicate_event: true as const } : {}),
      received_at: iso(opts.now),
      ...syn,
      expires_at: ttl(opts.now),
    });
    const eventItem: EquipmentEventItem = {
      pk: shipPk(shipmentId),
      sk: `EVT#${event.eventDateTime}#${event.eventID}`,
      entity: 'EquipmentEvent',
      event,
      received_at: iso(opts.now),
      source_file: sha256,
      late: opts.late,
      ...syn,
    };
    const putMarker = (dup: boolean) => ({ Put: { TableName: this.tableName, Item: marker(dup), ConditionExpression: 'attribute_not_exists(pk)' } });
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [putMarker(false), { Put: { TableName: this.tableName, Item: eventItem, ConditionExpression: 'attribute_not_exists(pk)' } }],
        }),
      );
      return 'archived';
    } catch (err) {
      const codes = cancellationCodes(err);
      if (!codes) throw err;
      if (codes[0] === 'ConditionalCheckFailed') return 'duplicate_file';
      if (codes[1] !== 'ConditionalCheckFailed') throw err;
    }
    // 事件已由別的檔寫入 / The event came in another file already.
    try {
      await this.doc.send(new PutCommand(putMarker(true).Put));
      return 'duplicate_event';
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return 'duplicate_file';
      throw err;
    }
  }
}
