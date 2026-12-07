/**
 * BrewLine IFTSTA 的語法層（P2d，規格 §2.1，D1b）。
 * Syntax layer of the BrewLine IFTSTA message implementation guide.
 *
 * - 只有報文層（UNH…UNT）；沒有交換層（UNA／UNB／UNZ）。交換層由 ISO 9735 定義（付費標準），本專案未取得官方來源。
 * - 分隔字元與字元集是 **BrewLine 的 MIG 約定**，不宣稱是 EDIFACT 預設值：
 *   區段結束 `'`、資料元素 `+`、組成元素 `:`、跳脫 `?`；字元限 ASCII 可列印子集。
 * Message level only (no interchange envelope). Separators and the character repertoire are a BrewLine MIG
 * convention, not a claim about EDIFACT defaults.
 */

export const SEGMENT_TERMINATOR = "'";
export const ELEMENT_SEPARATOR = '+';
export const COMPONENT_SEPARATOR = ':';
export const RELEASE_CHARACTER = '?';

const SPECIALS = new Set([SEGMENT_TERMINATOR, ELEMENT_SEPARATOR, COMPONENT_SEPARATOR, RELEASE_CHARACTER]);

/** 允許的字元（含區段之間的換行）/ Allowed characters, including newlines between segments. */
const ALLOWED = /^[A-Za-z0-9 _.,\-()/'+:?=\r\n]*$/;
/** 資料值允許的字元（不含換行）/ Characters allowed inside a value. */
const VALUE_ALLOWED = /^[A-Za-z0-9 _.,\-()/'+:?=]*$/;

export type SyntaxReason = 'syntax_error' | 'invalid_character';

export class EdiSyntaxError extends Error {
  constructor(
    readonly reason: SyntaxReason,
    message: string,
  ) {
    super(message);
    this.name = 'EdiSyntaxError';
  }
}

/** 一個區段：標籤＋資料元素（每個元素是組成元素陣列）/ A segment: tag plus elements of components. */
export interface Segment {
  readonly tag: string;
  readonly elements: ReadonlyArray<ReadonlyArray<string>>;
}

/** 跳脫資料值中的特殊字元 / Escape special characters in a value. */
export function escapeValue(v: string): string {
  if (!VALUE_ALLOWED.test(v)) throw new EdiSyntaxError('invalid_character', 'value contains characters outside the MIG repertoire');
  let out = '';
  for (const ch of v) out += SPECIALS.has(ch) ? RELEASE_CHARACTER + ch : ch;
  return out;
}

function trimTrailingEmpty<T>(list: readonly T[], isEmpty: (x: T) => boolean): T[] {
  const out = [...list];
  while (out.length > 0 && isEmpty(out[out.length - 1]!)) out.pop();
  return out;
}

/**
 * 區段 → 文字（單行、不加換行）。結尾的空組成元素與空資料元素一律省略，所以輸出是唯一的（round-trip 位元組相同）。
 * Serialize segments on one line. Trailing empty components and elements are dropped, so the output is canonical.
 */
export function serialize(segments: readonly Segment[]): string {
  return segments
    .map((s) => {
      if (!/^[A-Z]{3}$/.test(s.tag)) throw new EdiSyntaxError('syntax_error', 'segment tag must be three capital letters');
      const elements = trimTrailingEmpty(
        s.elements.map((el) => trimTrailingEmpty(el, (c) => c === '')),
        (el) => el.length === 0,
      );
      return [s.tag, ...elements.map((el) => el.map(escapeValue).join(COMPONENT_SEPARATOR))].join(ELEMENT_SEPARATOR) + SEGMENT_TERMINATOR;
    })
    .join('');
}

/**
 * 文字 → 區段。字元集不符 → `invalid_character`；其他結構錯誤 → `syntax_error`。
 * 區段之間允許 `\n`／`\r\n`（方便人閱讀），區段內不允許。
 * Parse text into segments. Newlines are tolerated between segments only.
 */
export function tokenize(text: string): Segment[] {
  if (!ALLOWED.test(text)) throw new EdiSyntaxError('invalid_character', 'file contains characters outside the MIG repertoire');
  const segments: Segment[] = [];
  let elements: string[][] = [];
  let components: string[] = [];
  let value = '';
  let inSegment = false;

  const endComponent = () => {
    components.push(value);
    value = '';
  };
  const endElement = () => {
    endComponent();
    elements.push(components);
    components = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (!inSegment && (ch === '\n' || ch === '\r')) continue;
    if (ch === '\n' || ch === '\r') throw new EdiSyntaxError('syntax_error', 'newline inside a segment');
    inSegment = true;
    if (ch === RELEASE_CHARACTER) {
      const next = text[i + 1];
      if (next === undefined || !SPECIALS.has(next)) throw new EdiSyntaxError('syntax_error', 'release character not followed by a special character');
      value += next;
      i++;
      continue;
    }
    if (ch === COMPONENT_SEPARATOR) {
      endComponent();
      continue;
    }
    if (ch === ELEMENT_SEPARATOR) {
      endElement();
      continue;
    }
    if (ch === SEGMENT_TERMINATOR) {
      endElement();
      const [tagEl, ...rest] = elements;
      if (!tagEl || tagEl.length !== 1 || !/^[A-Z]{3}$/.test(tagEl[0]!)) throw new EdiSyntaxError('syntax_error', 'invalid segment tag');
      segments.push({ tag: tagEl[0]!, elements: rest });
      elements = [];
      inSegment = false;
      continue;
    }
    value += ch;
  }
  if (inSegment) throw new EdiSyntaxError('syntax_error', 'last segment is not terminated');
  if (segments.length === 0) throw new EdiSyntaxError('syntax_error', 'no segments');
  return segments;
}
