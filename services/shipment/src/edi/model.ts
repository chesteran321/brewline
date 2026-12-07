import { z } from 'zod';
import { ShipmentIdSchema, SHIP_PK_PREFIX, UtcTimestampSchema, VesselNameSchema, VoyageNumberSchema } from '../model';
import { UnLocodeSchema } from '../seeds';

/**
 * P2d IFTSTA 的資料模型（規格 §2、§4）。
 * Data model for P2d IFTSTA.
 *
 *   SHIP#<shipment_id> / EVT#<eventDateTime>#<eventID>   設備事件（與 P2b 運輸事件共用前綴，entity 區分）
 *   EDIFILE#<sha256>   / META                            檔案標記（兩層冪等的檔案層、稽核紀錄）
 *
 * 出處（C-03）：UNTDID D.24A（UNECE）、UN/ECE Rec 24 代碼表 Revision 6.1、Rec 19 第二版、DCSA T&T 2.2.0（Apache 2.0）。
 * Sources: UNTDID D.24A, UN/ECE Recommendation 24 code list rev 6.1, Recommendation 19 (2nd ed.), DCSA T&T 2.2.0.
 */

export const EDI_FILE_PK_PREFIX = 'EDIFILE#';
export const ediFilePk = (sha256: string) => `${EDI_FILE_PK_PREFIX}${sha256}`;
export const EDI_FILE_TTL_DAYS = 400;

/**
 * 預期失敗的原因代碼（固定列舉；寫進檔案標記與 EdiParseFailed detail）。不含檔案內容。
 * Reason codes for expected failures (fixed enumeration). Never file content.
 */
export const EdiReasonSchema = z.enum([
  // 語法 / syntax
  'syntax_error',
  'invalid_character',
  'file_too_large',
  // MIG
  'unsupported_version',
  'unsupported_segment',
  'missing_element',
  'unsupported_qualifier',
  'unsupported_status',
  // 業務核對 / business checks
  'reference_not_found',
  'reference_mismatch',
  'location_mismatch',
  'synthetic_mismatch',
]);
export type EdiReason = z.infer<typeof EdiReasonSchema>;

/** 檔案的 sha256（十六進位小寫）/ File sha256, lowercase hex. */
export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

// --- DCSA T&T 2.2.0 設備事件（EVENT_DOMAIN 1.0.4、DCSA_DOMAIN 1.0.3；子集）/ DCSA equipment event (subset) ---
export const EquipmentEventTypeCodeSchema = z.enum(['GTIN', 'LOAD', 'DISC', 'GTOT']);
export type EquipmentEventTypeCode = z.infer<typeof EquipmentEventTypeCodeSchema>;

/** DCSA 規定 eventID 為 uuid / DCSA specifies a uuid. */
export const UuidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const DcsaEquipmentEventSchema = z.strictObject({
  eventID: UuidSchema,
  eventType: z.literal('EQUIPMENT'),
  eventClassifierCode: z.literal('ACT'),
  eventDateTime: UtcTimestampSchema,
  eventCreatedDateTime: UtcTimestampSchema,
  equipmentEventTypeCode: EquipmentEventTypeCodeSchema,
  /** ≤ 15（DCSA_DOMAIN 1.0.3），BIC ISO 貨櫃號 / BIC ISO container number. */
  equipmentReference: z.string().max(15),
  /** ≤ 4，ISO 6346 尺寸型別 / ISO 6346 size-type. */
  ISOEquipmentCode: z.literal('22G1'),
  emptyIndicatorCode: z.literal('LADEN'),
  eventLocation: z.strictObject({ UNLocationCode: UnLocodeSchema }),
  documentReferences: z.array(z.strictObject({ documentReferenceType: z.literal('BKG'), documentReferenceValue: z.string() })).min(1),
});
export type DcsaEquipmentEvent = z.infer<typeof DcsaEquipmentEventSchema>;

export const EquipmentEventItemSchema = z.object({
  pk: z.string().startsWith(SHIP_PK_PREFIX),
  sk: z.string().startsWith('EVT#'),
  entity: z.literal('EquipmentEvent'),
  event: DcsaEquipmentEventSchema,
  received_at: UtcTimestampSchema,
  source_file: Sha256Schema,
  late: z.boolean(),
  synthetic: z.literal(true).optional(),
});
export type EquipmentEventItem = z.infer<typeof EquipmentEventItemSchema>;

export const EdiFileItemSchema = z.object({
  pk: z.string().startsWith(EDI_FILE_PK_PREFIX),
  sk: z.literal('META'),
  entity: z.literal('EdiFile'),
  outcome: z.enum(['archived', 'quarantined']),
  reason: EdiReasonSchema.optional(),
  shipment_id: ShipmentIdSchema.optional(),
  event_ids: z.array(UuidSchema).max(10).optional(),
  /** 事件已由別的檔寫入（跨檔重複，H7）/ The event was already written by another file. */
  duplicate_event: z.literal(true).optional(),
  received_at: UtcTimestampSchema,
  synthetic: z.literal(true).optional(),
  expires_at: z.number().int(),
});
export type EdiFileItem = z.infer<typeof EdiFileItemSchema>;

/**
 * 解析後的 IFTSTA 報文（MIG §2.2 的欄位；時間為 UTC 到分鐘）。
 * A parsed IFTSTA message (fields of MIG §2.2; times are UTC to the minute).
 */
export const IftstaMessageSchema = z.strictObject({
  messageRef: z.string().regex(/^[A-Z0-9]{1,14}$/),
  documentNumber: z.string().regex(/^[A-Z0-9-]{1,35}$/),
  issuedAt: UtcTimestampSchema,
  shipmentRef: ShipmentIdSchema,
  bookingRef: z.string().regex(/^[A-Z0-9]{1,35}$/),
  carrierId: z.string().regex(/^[A-Z0-9-]{1,35}$/),
  consignorId: z.string().regex(/^[A-Z0-9-]{1,35}$/),
  containerNumber: z.string().regex(/^[A-Z]{3}[UJZ]\d{7}$/),
  statusCode: z.enum(['386', '390', '393', '397']),
  location: UnLocodeSchema,
  eventAt: UtcTimestampSchema,
  voyageNumber: VoyageNumberSchema,
  vesselName: VesselNameSchema,
});
export type IftstaMessage = z.infer<typeof IftstaMessageSchema>;

/**
 * NAD+CZ 的託運人識別碼（BrewLine MIG 約定，虛構）：模擬器用 SIM、真實流程用 LIVE → 解析器據此核對 synthetic。
 * Consignor identifiers (BrewLine convention, fictional): simulated files vs live files.
 */
export const CONSIGNOR_SIMULATED = 'BREWLINE-DEMO-SIM';
export const CONSIGNOR_LIVE = 'BREWLINE-DEMO';
/** NAD+CA 的運送人識別碼（虛構）/ Fictional carrier identifier. */
export const DEMO_CARRIER_ID = 'DEMO-CARRIER';
