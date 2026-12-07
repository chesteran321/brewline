import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { EDGE_ATTRIBUTES } from '../../shipment/src/edge-attributes';
import { LOT_SHIP_EDGE_PREFIX, ShipmentEdgeSchema, lotPk } from '../../shipment/src/model';
import { ShipmentRepo } from '../../shipment/src/shipment-repo';
import { ShipmentSeeds, seeds } from '../../shipment/src/seeds';
import {
  EDGE_QUERY_LIMIT,
  PublicVoyage,
  candidateEdges,
  cutoffFor,
  edgeSkUpperBound,
  hasSeaLeg,
  pickShipment,
  seaVoyage,
} from './voyage';

/**
 * 投影函數讀海運資料（P2c，只讀）。IAM（trace stack）：
 * - Query 只限 `LOT#*`，而且必須 `Select = SPECIFIC_ATTRIBUTES`、只能取 `EDGE_ATTRIBUTES`（F8）→ 這裡**一定**帶
 *   `Select` 與 `ProjectionExpression`，否則會被拒。
 * - GetItem `SHIP#*`（META、TRACK），強一致讀取。
 * Read-only access to shipment data. The Query must send Select=SPECIFIC_ATTRIBUTES and project only the edge
 * attributes, or IAM denies it.
 */

export interface VoyageReader {
  voyageFor(input: { lotId: string; roastDate: string; synthetic: boolean }): Promise<PublicVoyage>;
}

/** Query 的投影運算式（`status` 是保留字，一律用名稱代號）/ Projection with placeholders for every name. */
export const EDGE_PROJECTION = {
  ProjectionExpression: EDGE_ATTRIBUTES.map((_, i) => `#a${i}`).join(', '),
  ExpressionAttributeNames: Object.fromEntries(EDGE_ATTRIBUTES.map((a, i) => [`#a${i}`, a])) as Record<string, string>,
};

export class VoyageRepo implements VoyageReader {
  private readonly shipments: ShipmentRepo;

  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly seedData: ShipmentSeeds = seeds(),
  ) {
    this.shipments = new ShipmentRepo(doc, tableName, seedData);
  }

  async voyageFor({ lotId, roastDate, synthetic }: { lotId: string; roastDate: string; synthetic: boolean }): Promise<PublicVoyage> {
    if (!hasSeaLeg(lotId, this.seedData)) return { kind: 'domestic' };
    const out = await this.doc.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk AND sk BETWEEN :lo AND :hi',
        ExpressionAttributeValues: { ':pk': lotPk(lotId), ':lo': LOT_SHIP_EDGE_PREFIX, ':hi': edgeSkUpperBound(cutoffFor(roastDate)) },
        ...EDGE_PROJECTION,
        Select: 'SPECIFIC_ATTRIBUTES',
        ScanIndexForward: false,
        Limit: EDGE_QUERY_LIMIT,
        ConsistentRead: true,
      }),
    );
    const edges = (out.Items ?? []).flatMap((raw) => {
      const p = ShipmentEdgeSchema.safeParse(raw);
      return p.success && p.data.entity === 'LotShipment' ? [p.data] : [];
    });
    const metas = [];
    for (const e of candidateEdges(edges, synthetic)) {
      const m = await this.shipments.getShipment(e.shipment_id, true);
      // 邊說 ARRIVED 但 META 讀不到或格式不符 → 資料不一致：丟錯 → 重試 → 投影 DLQ（告警）
      // An ARRIVED edge without a valid META is an inconsistency: throw → retries → projector DLQ alarm.
      if (!m) throw new Error('Shipment META missing or invalid for an arrived edge');
      metas.push(m);
    }
    const chosen = pickShipment(metas, roastDate, synthetic);
    if (!chosen) return { kind: 'none' };
    return seaVoyage(chosen, await this.shipments.getTrack(chosen.shipment_id), this.seedData);
  }
}
