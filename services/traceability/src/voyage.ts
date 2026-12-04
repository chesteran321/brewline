import type { TrackPoint } from '../../shipment/src/detector-core';
import { simplify } from '../../shipment/src/geo';
import type { ShipmentEdge, ShipmentItem } from '../../shipment/src/model';
import { Port, ShipmentSeeds, seeds } from '../../shipment/src/seeds';

/**
 * 公開溯源頁的海運旅程（P2c，TRC-F-004，ADR-032 D1／D11）。純函數：不碰 AWS。
 * Ocean journey for the public trace page. Pure functions only.
 *
 * - F1：候選＝同一個 lot、ARRIVED、ata 早於「烘焙日 00:00（Asia/Taipei）」；取 ata 最晚的一筆。
 *   投影（模擬烘焙廠 09:05）時所有可能入選的抵達都已偵測完 → 結果固定，不需要 Vessel* 觸發（F4）。
 * - F5：不在 lot-routes.json 的批次（台灣）→ domestic；有航線但沒有合格貨運 → none。不顯示在途／ETA。
 * - F6：貨運的 synthetic 必須與烘焙批次一致（同 S2a）；sea 時 voyage.demo 一律 true（航程是虛構的）。
 * - F2／F3：只輸出港口代碼／名稱／國家、船名、台北日期、≤ 100 點的 [lon, lat]（小數 2 位、沒有時間）。
 *   貨運 ID、訂艙號、貨櫃號、vessel_id、航次號、ETA、原始時間戳都不會出現（白名單建構，RSK-019）。
 */

/** 台北時區固定 UTC+8（台灣不實施日光節約時間）/ Taipei is UTC+8 all year. */
const TAIPEI_OFFSET_MS = 8 * 3_600_000;
/** 邊的 Query 上限：每 28 天一櫃 → 10 筆約 9 個月 / Edge query limit (~9 months at one box per 28 days). */
export const EDGE_QUERY_LIMIT = 10;
/** 讀幾筆 META：同一航線、28 天一櫃、航程 ≤ 30 天，3 筆涵蓋航速差造成的重疊 / META reads per projection. */
export const META_CANDIDATES = 3;
export const MAX_PUBLIC_TRACK_POINTS = 100;

export interface PublicPort {
  readonly code: string;
  readonly name: string;
  readonly country: string;
}

export type PublicVoyage =
  | {
      readonly kind: 'sea';
      readonly demo: true;
      readonly pol: PublicPort;
      readonly pod: PublicPort;
      readonly vessel_name: string;
      readonly departed_on: string;
      readonly arrived_on: string;
      readonly track: ReadonlyArray<readonly [number, number]>;
    }
  | { readonly kind: 'domestic' }
  | { readonly kind: 'none' };

export interface Attribution {
  readonly source: string;
  readonly publisher: string;
  readonly license?: string;
}

/** 出處（G3）：只在 sea 時列出；文字與 ports.json 的 attribution 一致（單元測試檢查）/ Shown only with a sea leg. */
export const SEA_ATTRIBUTIONS: readonly Attribution[] = [
  { source: 'UN/LOCODE', publisher: 'UNECE' },
  { source: 'World Port Index (Pub. 150)', publisher: 'NGA', license: 'public domain' },
];

/** 切點：烘焙日 00:00（台北）的 epoch 毫秒 / Cut-off: 00:00 Taipei on the roast date. */
export function cutoffFor(roastDate: string): number {
  const ms = Date.parse(`${roastDate}T00:00:00+08:00`);
  if (Number.isNaN(ms)) throw new Error('invalid roast date');
  return ms;
}

/** 邊的 sk 上限（`SHIP#<planned_departure>#<id>` 依字典序；開航不早於切點的邊不會被查到）/ Upper sk bound. */
export function edgeSkUpperBound(cutoffMs: number): string {
  return `SHIP#${new Date(cutoffMs).toISOString().replace('.000Z', 'Z')}`;
}

/** UTC 時間戳 → 台北日期 YYYY-MM-DD / UTC timestamp → Taipei calendar date. */
export function taipeiDate(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error('invalid timestamp');
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

export function hasSeaLeg(lotId: string, s: ShipmentSeeds = seeds()): boolean {
  return s.lotRoutes.has(lotId);
}

const sameSynthetic = (a: { synthetic?: true }, roastSynthetic: boolean) => (a.synthetic === true) === roastSynthetic;

/** 要讀 META 的邊：ARRIVED、synthetic 一致、開航由新到舊，最多 3 筆 / Edges worth reading. */
export function candidateEdges(edges: readonly ShipmentEdge[], roastSynthetic: boolean): ShipmentEdge[] {
  return edges
    .filter((e) => e.status === 'ARRIVED' && sameSynthetic(e, roastSynthetic))
    .sort((a, b) => b.sk.localeCompare(a.sk))
    .slice(0, META_CANDIDATES);
}

/** F1＋F6：從 META 挑出入選的貨運；同 ata 以 shipment_id 決定 / Pick the shipment; ties broken by id. */
export function pickShipment(metas: readonly ShipmentItem[], roastDate: string, roastSynthetic: boolean): ShipmentItem | undefined {
  const cutoff = cutoffFor(roastDate);
  const ok = metas.filter(
    (m) => m.status === 'ARRIVED' && m.ata !== undefined && m.atd !== undefined && Date.parse(m.ata) < cutoff && sameSynthetic(m, roastSynthetic),
  );
  ok.sort((a, b) => Date.parse(b.ata!) - Date.parse(a.ata!) || a.shipment_id.localeCompare(b.shipment_id));
  return ok[0];
}

const round2 = (n: number) => {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};

/**
 * 公開航跡（F3）：時間排序 → 經度連續化（跨 180° 經線時加減 360，SVG 才不會畫出橫跨全圖的線）
 * → Douglas–Peucker ≤ 100 點（保留首尾）→ 小數 2 位 → 去掉時間。
 * Public track: sort by time, unwrap longitudes across the antimeridian, simplify to ≤ 100 points, round, drop time.
 */
export function publicTrack(points: readonly TrackPoint[]): Array<[number, number]> {
  if (points.length < 2) return [];
  const sorted = [...points].sort((a, b) => a[2].localeCompare(b[2]));
  const unwrapped: Array<readonly [number, number]> = [];
  let prev: number | undefined;
  for (const [lon, lat] of sorted) {
    let x = lon;
    if (prev !== undefined) {
      while (x - prev > 180) x -= 360;
      while (x - prev < -180) x += 360;
    }
    unwrapped.push([lat, x]); // simplify 以 [lat, lon] 讀前兩個值（同 mergeTrack）/ simplify reads [lat, lon].
    prev = x;
  }
  const out: Array<[number, number]> = [];
  for (const [lat, lon] of simplify(unwrapped, MAX_PUBLIC_TRACK_POINTS)) {
    const p: [number, number] = [round2(lon), round2(lat)];
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  return out.length >= 2 ? out : [];
}

const publicPort = (code: string, s: ShipmentSeeds): PublicPort => {
  const p: Port | undefined = s.ports.get(code);
  if (!p) throw new Error(`unknown port ${code}`);
  return { code: p.locode, name: p.name, country: p.country };
};

/** 由入選的貨運建構 sea（白名單）/ Build the sea voyage from allow-listed fields only. */
export function seaVoyage(m: ShipmentItem, track: readonly TrackPoint[], s: ShipmentSeeds = seeds()): PublicVoyage {
  return {
    kind: 'sea',
    demo: true,
    pol: publicPort(m.pol, s),
    pod: publicPort(m.pod, s),
    vessel_name: m.vessel.vessel_name,
    departed_on: taipeiDate(m.atd!),
    arrived_on: taipeiDate(m.ata!),
    track: publicTrack(track),
  };
}
