import { createHash } from 'node:crypto';
import type { ShipmentItem } from '../model';
import { CONSIGNOR_LIVE, CONSIGNOR_SIMULATED, DcsaEquipmentEvent, DcsaEquipmentEventSchema, EquipmentEventTypeCode, IftstaMessage } from './model';

/**
 * Rec 24（Revision 6.1）狀態代碼 ↔ DCSA T&T 2.2.0 設備事件（規格 §2.3，D2）。只有這 4 種；
 * 391／392（隨船離港／抵港）不收：DCSA 的設備事件沒有離港／抵港，DEPA／ARRI 只由 P2b 偵測器產生。
 * Rec 24 status codes to DCSA equipment events. Only these four; DEPA/ARRI come from the P2b detector only.
 */
export const STATUS_TO_DCSA: Readonly<Record<IftstaMessage['statusCode'], { readonly code: EquipmentEventTypeCode; readonly at: 'pol' | 'pod' }>> = {
  '386': { code: 'GTIN', at: 'pol' }, // Gate-In of Full Equipment by Road (Truck), Rail, or Barge
  '390': { code: 'LOAD', at: 'pol' }, // Load of Full Equipment onto Vessel
  '393': { code: 'DISC', at: 'pod' }, // Discharge of Laden Equipment from Vessel at Port terminal
  '397': { code: 'GTOT', at: 'pod' }, // Gate-Out of Full Equipment by Truck, Rail, or Barge
};

export const DCSA_TO_STATUS: Readonly<Record<EquipmentEventTypeCode, IftstaMessage['statusCode']>> = {
  GTIN: '386',
  LOAD: '390',
  DISC: '393',
  GTOT: '397',
};

/** 延遲到達門檻：24 小時實際時間（H8；解析器不知道時間尺度）/ Late threshold: 24 real hours. */
export const LATE_THRESHOLD_MS = 24 * 3_600_000;

export type BusinessFailure = 'reference_mismatch' | 'location_mismatch' | 'synthetic_mismatch';

/** 檔案是否為模擬資料（NAD+CZ 的託運人識別碼，MIG 約定）/ Whether the file is simulated (consignor id convention). */
export function fileIsSynthetic(m: IftstaMessage): boolean | undefined {
  if (m.consignorId === CONSIGNOR_SIMULATED) return true;
  if (m.consignorId === CONSIGNOR_LIVE) return false;
  return undefined;
}

/**
 * 業務核對（§2.4 第 3 步）：訂艙號、貨櫃號與 META 一致；地點等於 POL／POD；synthetic 一致。
 * 呼叫前已用 RFF+CU 讀到貨運（讀不到 → reference_not_found，由呼叫端處理）。
 * Business checks against the shipment found via RFF+CU.
 */
export function checkAgainstShipment(m: IftstaMessage, s: ShipmentItem): BusinessFailure | undefined {
  if (m.bookingRef !== s.carrier_booking_reference) return 'reference_mismatch';
  if (!s.equipment.some((e) => e.equipment_reference === m.containerNumber)) return 'reference_mismatch';
  const expected = STATUS_TO_DCSA[m.statusCode].at === 'pol' ? s.pol : s.pod;
  if (m.location !== expected) return 'location_mismatch';
  const fileSyn = fileIsSynthetic(m);
  if (fileSyn === undefined || fileSyn !== (s.synthetic === true)) return 'synthetic_mismatch';
  return undefined;
}

/**
 * 設備事件 ID：由（貨運、貨櫃、事件代碼、地點、事件時間）決定的 UUID（RFC 9562 version 8，內容雜湊）。
 * 同一個事件出現在不同檔案 → 同一個 ID → 條件寫入擋下重複（H7 的事件層）。
 * Deterministic UUID (RFC 9562 version 8) from the event content, so the same event in another file dedupes.
 */
export function equipmentEventId(shipmentId: string, container: string, code: EquipmentEventTypeCode, locode: string, eventDateTime: string): string {
  const b = createHash('sha256').update(['equipment', shipmentId, container, code, locode, eventDateTime].join('|')).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x80; // version 8
  b[8] = (b[8]! & 0x3f) | 0x80; // variant 10
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** 報文＋貨運 → DCSA 設備事件（白名單建構，schema 嚴格驗證）/ Build the DCSA equipment event. */
export function toEquipmentEvent(m: IftstaMessage, s: ShipmentItem): DcsaEquipmentEvent {
  const { code } = STATUS_TO_DCSA[m.statusCode];
  return DcsaEquipmentEventSchema.parse({
    eventID: equipmentEventId(s.shipment_id, m.containerNumber, code, m.location, m.eventAt),
    eventType: 'EQUIPMENT',
    eventClassifierCode: 'ACT',
    eventDateTime: m.eventAt,
    eventCreatedDateTime: m.issuedAt,
    equipmentEventTypeCode: code,
    equipmentReference: m.containerNumber,
    ISOEquipmentCode: '22G1',
    emptyIndicatorCode: 'LADEN',
    eventLocation: { UNLocationCode: m.location },
    documentReferences: [{ documentReferenceType: 'BKG', documentReferenceValue: m.bookingRef }],
  });
}

export function isLate(receivedAt: Date, eventDateTime: string): boolean {
  return receivedAt.getTime() - Date.parse(eventDateTime) > LATE_THRESHOLD_MS;
}
