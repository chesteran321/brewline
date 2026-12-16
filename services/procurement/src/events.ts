import { randomUUID } from 'node:crypto';
import type { PutEventsRequestEntry } from '@aws-sdk/client-eventbridge';
import { DATA_EVENT_SOURCE, DqReason, PROCUREMENT_EVENT_SOURCE, SourceId } from './model';

/**
 * `DataQualityFailed`／`DataStale`（D6）：擷取函數與 curate 狀態機直接 `PutEvents` 到 brewline bus（角色在白名單）。
 * detail 是白名單：不含回應內容、URL、數值（規格 §4）。
 * DataQualityFailed / DataStale go straight to the brewline bus; the detail is an allow-list (no data, no URL).
 */
export interface DataQualityFailedDetail {
  readonly event_id: string;
  readonly occurred_at: string;
  readonly source: SourceId;
  readonly stage: 'ingest' | 'curate';
  readonly reason: DqReason;
  readonly dt: string;
  readonly injected: boolean;
}

export interface DataStaleDetail {
  readonly event_id: string;
  readonly occurred_at: string;
  readonly source: SourceId;
  readonly table: string;
  /** 最新快照的最後觀測日；沒有任何快照時是 "none" / Last observation, or "none" when there is no snapshot. */
  readonly last_observation: string;
  readonly threshold: string;
}

export function dataQualityFailed(
  busName: string,
  d: Omit<DataQualityFailedDetail, 'event_id' | 'occurred_at'>,
  now: Date,
): PutEventsRequestEntry {
  const detail: DataQualityFailedDetail = { event_id: randomUUID(), occurred_at: now.toISOString(), ...d };
  return { EventBusName: busName, Source: DATA_EVENT_SOURCE, DetailType: 'DataQualityFailed', Detail: JSON.stringify(detail) };
}

export function dataStale(busName: string, d: Omit<DataStaleDetail, 'event_id' | 'occurred_at'>, now: Date): PutEventsRequestEntry {
  const detail: DataStaleDetail = { event_id: randomUUID(), occurred_at: now.toISOString(), ...d };
  return { EventBusName: busName, Source: DATA_EVENT_SOURCE, DetailType: 'DataStale', Detail: JSON.stringify(detail) };
}

/**
 * `GreenLotAging`（P2f A3，D7）：批次剛跨過老化門檻的那一天發一次（analytics 函數，角色在 bus 白名單）。
 * detail 是白名單：批次 ID、推定的最後抵達日、月數、門檻、synthetic；沒有貨運 ID、訂艙號、貨櫃號。
 * Sent once on the day a lot crosses the aging threshold; allow-listed detail with no shipment identifiers.
 */
export interface GreenLotAgingDetail {
  readonly event_id: string;
  readonly occurred_at: string;
  readonly lot_id: string;
  readonly last_arrival_date: string;
  readonly months_in_stock: number;
  readonly threshold_months: number;
  readonly synthetic: boolean;
}

export function greenLotAging(busName: string, d: Omit<GreenLotAgingDetail, 'event_id' | 'occurred_at'>, now: Date): PutEventsRequestEntry {
  const detail: GreenLotAgingDetail = {
    event_id: randomUUID(),
    occurred_at: now.toISOString(),
    lot_id: d.lot_id,
    last_arrival_date: d.last_arrival_date,
    months_in_stock: d.months_in_stock,
    threshold_months: d.threshold_months,
    synthetic: d.synthetic,
  };
  return { EventBusName: busName, Source: PROCUREMENT_EVENT_SOURCE, DetailType: 'GreenLotAging', Detail: JSON.stringify(detail) };
}
