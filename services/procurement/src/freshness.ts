import type { SourceSpec } from './sources';

/**
 * 新鮮度判斷（D7，純函數）。資料日期來自 Athena（最新快照的 max(觀測日)），快照日期來自 S3 前綴清單。
 * Freshness check (pure). The observation date comes from Athena, the snapshot date from an S3 listing.
 */
export interface FreshnessVerdict {
  readonly stale: boolean;
  readonly threshold: string;
}

/** `YYYY-MM-DD` 之間相差幾天（UTC）/ Whole days between two ISO dates. */
export function daysBetween(fromIsoDate: string, to: Date): number {
  const from = Date.parse(`${fromIsoDate}T00:00:00Z`);
  const today = Date.parse(`${to.toISOString().slice(0, 10)}T00:00:00Z`);
  return Math.floor((today - from) / 86_400_000);
}

/** `YYYY-MM-DD` 所在月份到 `to` 所在月份相差幾個月（UTC）/ Whole months between two dates' months. */
export function monthsBetween(fromIsoDate: string, to: Date): number {
  const [y, m] = fromIsoDate.split('-').map(Number) as [number, number];
  return to.getUTCFullYear() * 12 + to.getUTCMonth() - (y * 12 + (m - 1));
}

export function judge(spec: SourceSpec, lastObservation: string | undefined, now: Date): FreshnessVerdict {
  const f = spec.freshness;
  const threshold = f.kind === 'days' ? `${f.maxAgeDays} days` : `${f.maxAgeMonths} months`;
  if (!lastObservation || !/^\d{4}-\d{2}-\d{2}$/.test(lastObservation)) return { stale: true, threshold };
  const age = f.kind === 'days' ? daysBetween(lastObservation, now) : monthsBetween(lastObservation, now);
  return { stale: age > (f.kind === 'days' ? f.maxAgeDays : f.maxAgeMonths), threshold };
}

/** S3 CommonPrefixes（`curated/<table>/snapshot=YYYY-MM-DD/`）→ 最新的快照日期 / Latest snapshot date from prefixes. */
export function latestSnapshot(prefixes: readonly string[]): string | undefined {
  const dates = prefixes
    .map((p) => /snapshot=(\d{4}-\d{2}-\d{2})\/$/.exec(p)?.[1])
    .filter((d): d is string => d !== undefined)
    .sort();
  return dates.at(-1);
}

/**
 * 只查一個分區（最新快照），避免掃描全部快照。表名、欄名、日期都來自程式常數或已驗證的格式，不是使用者輸入。
 * Query one partition only. Table, column and date come from constants or a validated format, not user input.
 */
export function freshnessSql(spec: SourceSpec, curatedDatabase: string, snapshot: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshot)) throw new Error('invalid snapshot date');
  return `SELECT CAST(max(${spec.observationColumn}) AS varchar) AS last_observation FROM ${curatedDatabase}.${spec.curatedTable} WHERE snapshot = '${snapshot}'`;
}
