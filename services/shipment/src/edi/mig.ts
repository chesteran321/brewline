import { isValidContainerNumber } from '../iso6346';
import { IftstaMessage, IftstaMessageSchema } from './model';
import { EdiSyntaxError, Segment, tokenize } from './syntax';

/**
 * BrewLine IFTSTA MIG（規格 §2.2）：依 UNTDID D.24A 的 IFTSTA（SG5 以設備為主的分支）自行設計的嚴格子集。
 * 一個檔案＝一個報文，區段順序固定。
 * Strict subset of the D.24A IFTSTA message (SG5, equipment-centred branch). One message per file, fixed order.
 *
 *   UNH+<ref>+IFTSTA:D:24A:UN'              S009 依 D.24A IFTSTA 規定 / as required by the D.24A IFTSTA spec
 *   BGM+77+<doc>+9'                         1001 77 Consignment status report；1225 9 Original
 *   DTM+137:<CCYYMMDDHHMM>:203'             文件簽發時間（UTC，MIG 約定）/ document issue time (UTC by convention)
 *   RFF+CU:<shipment_id>'                   1153 CU Consignment identifier, consignor assigned
 *   RFF+BN:<booking>'                       1153 BN Consignment identifier, carrier assigned
 *   NAD+CA+<carrier>'                       3035 CA Carrier
 *   NAD+CZ+<consignor>'                     3035 CZ Consignor
 *   EQD+CN+<container>+22G1::5+++5'         8053 CN Container；8155 22G1（3055 5 ISO）；8169 5 Full
 *   STS+1+<code>:24:6'                      9015 1 Transport；4405 ∈ Rec 24 rev 6.1 {386,390,393,397}（3055 6 UN/ECE）
 *   LOC+175+<UN/LOCODE>::6'                 3227 175 Activity location
 *   DTM+334:<CCYYMMDDHHMM>:203'             2005 334 Status change date/time
 *   TDT+20+<voyage>+1+++++:::<vessel name>' 8051 20 Main-carriage；8067 1 Maritime transport（Rec 19）；C222 8212
 *   UNT+<segment count>+<ref>'
 */

export const MESSAGE_IDENTIFIER = ['IFTSTA', 'D', '24A', 'UN'] as const;
export const SUPPORTED_STATUS_CODES = ['386', '390', '393', '397'] as const;
export const REC24_LIST_ID = '24';
export const UNECE_AGENCY = '6';
export const ISO_AGENCY = '5';

const SEQUENCE = ['UNH', 'BGM', 'DTM', 'RFF', 'RFF', 'NAD', 'NAD', 'EQD', 'STS', 'LOC', 'DTM', 'TDT', 'UNT'] as const;
const KNOWN_TAGS = new Set<string>(SEQUENCE);

export type MigFailure =
  | 'syntax_error'
  | 'invalid_character'
  | 'unsupported_version'
  | 'unsupported_segment'
  | 'missing_element'
  | 'unsupported_qualifier'
  | 'unsupported_status'
  | 'reference_not_found';

export type MigResult = { readonly ok: true; readonly message: IftstaMessage } | { readonly ok: false; readonly reason: MigFailure };

class MigError extends Error {
  constructor(readonly reason: MigFailure) {
    super(reason);
  }
}

/** CCYYMMDDHHMM（UTC）→ ISO 8601 `…:00Z` / UTC to the minute. */
export function fromEdiDateTime(v: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(v);
  if (!m) throw new MigError('syntax_error');
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00Z`;
  const t = Date.parse(iso);
  if (Number.isNaN(t) || new Date(t).toISOString() !== iso.replace('Z', '.000Z')) throw new MigError('syntax_error');
  return iso;
}

/** ISO 8601 UTC（秒必須是 0）→ CCYYMMDDHHMM / To the minute; seconds must be zero. */
export function toEdiDateTime(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):00(\.000)?Z$/.exec(iso);
  if (!m) throw new Error('timestamp must be UTC with zero seconds');
  return `${m[1]}${m[2]}${m[3]}${m[4]}${m[5]}`;
}

/** 取第 i 個元素的第 j 個組成元素（不存在 → 空字串）/ Component j of element i, or ''. */
const at = (s: Segment, i: number, j = 0): string => s.elements[i]?.[j] ?? '';

/**
 * 元素數與每個元素的組成元素數不可超過 MIG 允許的形狀；上限 0 表示這個位置必須是空的。
 * No elements or components beyond the MIG shape; a limit of 0 means the position must be empty.
 */
function shape(s: Segment, maxComponents: readonly number[]): void {
  if (s.elements.length > maxComponents.length) throw new MigError('syntax_error');
  s.elements.forEach((el, i) => {
    const max = maxComponents[i]!;
    if (max === 0 ? el.some((c) => c !== '') : el.length > max) throw new MigError('syntax_error');
  });
}

function required(v: string): string {
  if (v === '') throw new MigError('missing_element');
  return v;
}

function expectQualifier(v: string, expected: string): void {
  if (required(v) !== expected) throw new MigError('unsupported_qualifier');
}

/** 文字 → 報文；任何不合格 → 原因代碼（不丟錯）/ Text to message; any failure becomes a reason code. */
export function parseIftsta(text: string): MigResult {
  try {
    return { ok: true, message: parseOrThrow(text) };
  } catch (err) {
    if (err instanceof EdiSyntaxError) return { ok: false, reason: err.reason };
    if (err instanceof MigError) return { ok: false, reason: err.reason };
    throw err;
  }
}

function parseOrThrow(text: string): IftstaMessage {
  const segs = tokenize(text);

  // 區段順序與種類 / Segment order and kinds.
  for (let i = 0; i < Math.max(segs.length, SEQUENCE.length); i++) {
    const got = segs[i]?.tag;
    const want = SEQUENCE[i];
    if (got === want) continue;
    if (got !== undefined && !KNOWN_TAGS.has(got)) throw new MigError('unsupported_segment');
    // 已知區段但位置不對、重複或缺少 / Known segment in the wrong place, repeated or missing.
    throw new MigError(got === undefined ? 'missing_element' : want === undefined ? 'unsupported_segment' : 'missing_element');
  }
  const [unh, bgm, dtmDoc, rffCu, rffBn, nadCa, nadCz, eqd, sts, loc, dtmEvt, tdt, unt] = segs as [
    Segment, Segment, Segment, Segment, Segment, Segment, Segment, Segment, Segment, Segment, Segment, Segment, Segment,
  ];

  // UNH / UNT
  shape(unh, [1, 4]);
  const messageRef = required(at(unh, 0));
  const id = [0, 1, 2, 3].map((j) => at(unh, 1, j));
  if (id.join(':') !== MESSAGE_IDENTIFIER.join(':')) throw new MigError('unsupported_version');
  shape(unt, [1, 1]);
  if (at(unt, 0) !== String(segs.length) || at(unt, 1) !== messageRef) throw new MigError('syntax_error');

  // BGM
  shape(bgm, [1, 1, 1]);
  expectQualifier(at(bgm, 0), '77');
  const documentNumber = required(at(bgm, 1));
  expectQualifier(at(bgm, 2), '9');

  // DTM 137 / 334
  shape(dtmDoc, [3]);
  expectQualifier(at(dtmDoc, 0, 0), '137');
  expectQualifier(at(dtmDoc, 0, 2), '203');
  const issuedAt = fromEdiDateTime(required(at(dtmDoc, 0, 1)));
  shape(dtmEvt, [3]);
  expectQualifier(at(dtmEvt, 0, 0), '334');
  expectQualifier(at(dtmEvt, 0, 2), '203');
  const eventAt = fromEdiDateTime(required(at(dtmEvt, 0, 1)));

  // RFF CU / BN
  shape(rffCu, [2]);
  expectQualifier(at(rffCu, 0, 0), 'CU');
  const shipmentRef = required(at(rffCu, 0, 1));
  shape(rffBn, [2]);
  expectQualifier(at(rffBn, 0, 0), 'BN');
  const bookingRef = required(at(rffBn, 0, 1));

  // NAD CA / CZ
  shape(nadCa, [1, 1]);
  expectQualifier(at(nadCa, 0), 'CA');
  const carrierId = required(at(nadCa, 1));
  shape(nadCz, [1, 1]);
  expectQualifier(at(nadCz, 0), 'CZ');
  const consignorId = required(at(nadCz, 1));

  // EQD
  shape(eqd, [1, 1, 3, 0, 0, 1]);
  expectQualifier(at(eqd, 0), 'CN');
  const containerNumber = required(at(eqd, 1));
  if (!isValidContainerNumber(containerNumber)) throw new MigError('syntax_error');
  if (required(at(eqd, 2, 0)) !== '22G1' || at(eqd, 2, 1) !== '' || at(eqd, 2, 2) !== ISO_AGENCY) throw new MigError('unsupported_qualifier');
  expectQualifier(at(eqd, 5), '5');

  // STS
  shape(sts, [1, 3]);
  expectQualifier(at(sts, 0), '1');
  const statusCode = required(at(sts, 1, 0));
  if (at(sts, 1, 1) !== REC24_LIST_ID || at(sts, 1, 2) !== UNECE_AGENCY) throw new MigError('unsupported_qualifier');
  if (!(SUPPORTED_STATUS_CODES as readonly string[]).includes(statusCode)) throw new MigError('unsupported_status');

  // LOC 175
  shape(loc, [1, 3]);
  expectQualifier(at(loc, 0), '175');
  const location = required(at(loc, 1, 0));
  if (at(loc, 1, 1) !== '' || at(loc, 1, 2) !== UNECE_AGENCY) throw new MigError('unsupported_qualifier');

  // TDT 20
  shape(tdt, [1, 1, 1, 0, 0, 0, 0, 4]);
  expectQualifier(at(tdt, 0), '20');
  const voyageNumber = required(at(tdt, 1));
  expectQualifier(at(tdt, 2), '1');
  if (at(tdt, 7, 0) !== '' || at(tdt, 7, 1) !== '' || at(tdt, 7, 2) !== '') throw new MigError('unsupported_qualifier');
  const vesselName = required(at(tdt, 7, 3));

  const candidate = {
    messageRef,
    documentNumber,
    issuedAt,
    shipmentRef,
    bookingRef,
    carrierId,
    consignorId,
    containerNumber,
    statusCode,
    location,
    eventAt,
    voyageNumber,
    vesselName,
  };
  const p = IftstaMessageSchema.safeParse(candidate);
  if (!p.success) {
    // 參考號格式不對 → 找不到貨運；其他欄位格式 → 語法錯誤 / A malformed reference cannot match a shipment.
    const fields = new Set(p.error.issues.map((i) => String(i.path[0])));
    throw new MigError(fields.has('shipmentRef') ? 'reference_not_found' : 'syntax_error');
  }
  return p.data;
}
