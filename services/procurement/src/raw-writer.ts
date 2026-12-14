import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { SourceId, quarantinePrefix, rawPrefix, utcDate } from './model';

/**
 * raw 與 quarantine 的物件鍵與內容（規格 §3.1、§3.2）。
 * Object keys and bodies for raw and quarantine.
 *
 * - raw：`raw/<source>/dt=<UTC 日>/<HHmm>-<回應 sha256 前 12 碼>.jsonl.gz`，一行一筆、結尾換行、gzip。
 * - quarantine（擷取層）：同樣的鍵，但前綴是 quarantine/、副檔名 `.json`，內容是**原始回應**（稽核用）。
 * - 鍵含回應雜湊 → 同一分鐘重跑同一份回應得到同一個鍵（覆寫，冪等）。
 * Keys carry the response hash, so rerunning the same response in the same minute overwrites the same object.
 *
 * 鍵的形狀固定：curate 狀態機用 `/` 切出 source（第 2 段）與 dt（第 3 段），不能改。
 * The key shape is fixed: the state machine splits it on "/" to get the source and dt.
 */
export function sha256Hex(body: string | Uint8Array): string {
  return createHash('sha256').update(body).digest('hex');
}

function stamp(now: Date): { dt: string; hhmm: string } {
  const iso = now.toISOString();
  return { dt: utcDate(now), hhmm: iso.slice(11, 13) + iso.slice(14, 16) };
}

export function rawKey(source: SourceId, now: Date, responseSha: string): string {
  const { dt, hhmm } = stamp(now);
  return `${rawPrefix(source)}dt=${dt}/${hhmm}-${responseSha.slice(0, 12)}.jsonl.gz`;
}

export function quarantineKey(source: SourceId, now: Date, responseSha: string): string {
  const { dt, hhmm } = stamp(now);
  return `${quarantinePrefix(source)}dt=${dt}/${hhmm}-${responseSha.slice(0, 12)}.json`;
}

/** 一行一筆 JSON、結尾換行（Firehose／P2a-2 的教訓：最後一行也要換行）/ JSON Lines with a trailing newline. */
export function toJsonl(rows: readonly object[]): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

export function gzipJsonl(rows: readonly object[]): Buffer {
  return gzipSync(toJsonl(rows));
}
