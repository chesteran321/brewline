/**
 * IFTSTA 解析器（P2d）允許寫入的欄位。解析器的 IAM 以 dynamodb:Attributes 限定只能寫這些欄位名稱；
 * 沒有相依套件：CDK（infra/app）也匯入這個檔案（比照 edge-attributes.ts）。
 * Attributes the IFTSTA parser may write. Its IAM policy pins dynamodb:Attributes to this list.
 * Dependency-free because the CDK app imports it too.
 *
 * 注意：IAM 只能限制欄位「名稱」，不能限制 sk（例如禁止寫 SHIP#…/META）。蓋掉 META 由程式的
 * attribute_not_exists 條件擋下（規格 §6.1）。
 * IAM restricts attribute names, not sort keys; overwriting META is prevented by attribute_not_exists in code.
 */

/** 設備事件項目（SHIP#…/EVT#…）/ Equipment event item. */
export const EQUIPMENT_EVENT_ATTRIBUTES = ['pk', 'sk', 'entity', 'event', 'received_at', 'source_file', 'late', 'synthetic'] as const;

/** 檔案標記項目（EDIFILE#<sha256>/META）/ File marker item. */
export const EDI_FILE_ATTRIBUTES = [
  'pk',
  'sk',
  'entity',
  'outcome',
  'reason',
  'shipment_id',
  'event_ids',
  'duplicate_event',
  'received_at',
  'synthetic',
  'expires_at',
] as const;

/** 解析器 IAM 的 dynamodb:Attributes（兩者聯集，排序後去重）/ Union used by the parser's IAM policy. */
export const EDI_WRITE_ATTRIBUTES: readonly string[] = [...new Set<string>([...EQUIPMENT_EVENT_ATTRIBUTES, ...EDI_FILE_ATTRIBUTES])].sort();
