import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { EDGE_ATTRIBUTES } from '../../../shipment/src/edge-attributes';
import { LOT_SHIP_EDGE_PREFIX, META_SK, ShipmentEdgeSchema, UtcTimestampSchema, lotPk, shipPk } from '../../../shipment/src/model';
import { Arrival, ArrivalReader } from './aging';

/**
 * 讀批次最後一次抵達（P2f A3，規格 §5；P2c 的讀法）。只讀，兩次都是 **Query**（規格修訂：原寫 GetItem）：
 * Reads a lot's latest arrival; both reads are Queries:
 *
 * 1. Query `LOT#<lot>`、`sk BETWEEN 'SHIP#' AND 'SHIP#<now>'`、新到舊、Limit 10、只取 `EDGE_ATTRIBUTES` → ARRIVED 的邊最多 3 筆。
 * 2. 每筆 Query `SHIP#<id>`、`sk = META`、只取 `META_ATTRIBUTES` → `ata` 最晚的一筆（`ata ≤ now`）。
 *
 * IAM 要求兩者都 `Select = SPECIFIC_ATTRIBUTES`，且欄位在白名單內（`ForAllValues` 對空集合為 true → Select 不可省略）。
 * GetItem 沒有 `Select` 參數、文件沒說明它是否帶這個條件鍵 → 改用 Query，條件行為與 P2c 相同、確定。
 * 讀不到訂艙號、貨櫃號、船舶 ID（不在投影內，IAM 也不允許）。
 * IAM requires Select=SPECIFIC_ATTRIBUTES and allow-listed attributes on both Queries, so booking references and
 * container numbers can never be read. GetItem has no Select parameter, hence Query for META too.
 */

/** 邊的 Query 上限（每 28 天一櫃 → 10 筆約 9 個月）/ Edge query limit (~9 months at one box per 28 days). */
export const EDGE_QUERY_LIMIT = 10;
/** 讀幾筆 META（航速差造成的重疊，同 P2c）/ META reads per lot (as in P2c). */
export const META_CANDIDATES = 3;
/** META 只讀這些欄位（IAM 白名單相同；CDK 匯入這個常數）/ META attributes read (same list as the IAM allow-list). */
export const META_ATTRIBUTES = ['pk', 'sk', 'ata', 'status', 'synthetic'] as const;

/** 投影（`status` 是保留字，一律用名稱代號）/ Projection with placeholders for every name. */
export function projection(attrs: readonly string[]): { ProjectionExpression: string; ExpressionAttributeNames: Record<string, string> } {
  return {
    ProjectionExpression: attrs.map((_, i) => `#a${i}`).join(', '),
    ExpressionAttributeNames: Object.fromEntries(attrs.map((a, i) => [`#a${i}`, a])),
  };
}

/** 邊的 sk 上限：開航晚於 now 的邊不會被查到 / Upper sk bound: edges departing after `now` are excluded. */
export function edgeSkUpperBound(now: Date): string {
  return `${LOT_SHIP_EDGE_PREFIX}${now.toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
}

const MetaSchema = z.object({
  pk: z.string(),
  sk: z.literal(META_SK),
  status: z.string(),
  ata: UtcTimestampSchema.optional(),
  synthetic: z.literal(true).optional(),
});

export class LotArrivalRepo implements ArrivalReader {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async lastArrival(lotId: string, now: Date): Promise<Arrival | undefined> {
    const out = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk AND sk BETWEEN :lo AND :hi',
        ExpressionAttributeValues: { ':pk': lotPk(lotId), ':lo': LOT_SHIP_EDGE_PREFIX, ':hi': edgeSkUpperBound(now) },
        ...projection(EDGE_ATTRIBUTES),
        Select: 'SPECIFIC_ATTRIBUTES',
        ScanIndexForward: false,
        Limit: EDGE_QUERY_LIMIT,
      }),
    );
    const arrived = (out.Items ?? [])
      .flatMap((raw) => {
        const p = ShipmentEdgeSchema.safeParse(raw);
        return p.success && p.data.entity === 'LotShipment' && p.data.status === 'ARRIVED' ? [p.data] : [];
      })
      .sort((a, b) => b.sk.localeCompare(a.sk))
      .slice(0, META_CANDIDATES);

    let best: Arrival | undefined;
    for (const e of arrived) {
      const m = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'pk = :pk AND sk = :sk',
          ExpressionAttributeValues: { ':pk': shipPk(e.shipment_id), ':sk': META_SK },
          ...projection(META_ATTRIBUTES),
          Select: 'SPECIFIC_ATTRIBUTES',
        }),
      );
      const p = MetaSchema.safeParse(m.Items?.[0]);
      // 邊說 ARRIVED 但 META 讀不到或格式不符 → 資料不一致：丟錯 → 重試 → DLQ（同 P2c）
      // An ARRIVED edge without a valid META is an inconsistency: throw → retries → DLQ alarm.
      if (!p.success) throw new Error('Shipment META missing or invalid for an arrived edge');
      const { status, ata, synthetic } = p.data;
      if (status !== 'ARRIVED' || !ata || Date.parse(ata) > now.getTime()) continue;
      if (!best || Date.parse(ata) > Date.parse(best.ata)) best = { ata, synthetic: synthetic === true };
    }
    return best;
  }
}
