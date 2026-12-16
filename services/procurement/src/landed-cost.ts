import { z } from 'zod';
import { Dashboard } from './dashboard/model';

/**
 * 到岸成本試算（PRC-F-004，P2f D4，規格 §3）。公式依 docs/05 §5：
 * Landed-cost calculator (docs/05 §5):
 *
 *   fob_usd_per_kg = fob_usd_per_lb × 2.20462
 *   landed_twd_per_kg = (fob_usd_per_kg + freight_usd_per_kg + insurance_rate × fob_usd_per_kg)
 *                       × (1 + import_duty_rate) × usd_twd_rate
 *
 * - 全部用 BigInt 定點（小數 12 位）計算，不經過浮點數；回應的明細 4 位、結果 2 位（四捨五入，half up）。
 *   All arithmetic is BigInt fixed-point (12 places); breakdown at 4 places, result at 2.
 * - 輸入一律是十進位字串（JSON number 會被解析成浮點數）；海運費與關稅率**必填**（沒有公開資料可當預設值）。
 *   Inputs are decimal strings; freight and duty are required (no public data to default from).
 * - 不含營業稅等其他稅費 / Excludes VAT and other charges.
 */

export const LB_PER_KG = '2.20462';
export const DEFAULT_INSURANCE_RATE = '0.003';

const SCALE = 12;
const ONE = 10n ** BigInt(SCALE);

/** 非負十進位字串，最多 8 位小數 / Non-negative decimal string, at most 8 places. */
const Dec = z.string().regex(/^\d{1,6}(\.\d{1,8})?$/, 'decimal string with at most 8 places');

export const LandedCostRequestSchema = z
  .object({
    fob: z.union([
      z.object({ series: z.enum(['arabica', 'robusta']), premium_usd_per_lb: Dec.optional() }).strict(),
      z.object({ usd_per_lb: Dec }).strict(),
    ]),
    freight_usd_per_kg: Dec,
    import_duty_rate: Dec,
    insurance_rate: Dec.optional(),
    usd_twd_rate: Dec.optional(),
  })
  .strict();
export type LandedCostRequest = z.infer<typeof LandedCostRequestSchema>;

/** 範圍（規格 §3.2）/ Accepted ranges. [min, max], inclusive; `minExclusive` for FOB. */
export const RANGES = {
  fob_usd_per_lb: ['0', '100'],
  premium_usd_per_lb: ['0', '20'],
  freight_usd_per_kg: ['0', '20'],
  import_duty_rate: ['0', '1'],
  insurance_rate: ['0', '0.05'],
  usd_twd_rate: ['20', '50'],
} as const;

export function parse(v: string): bigint {
  const [i = '0', f = ''] = v.split('.');
  return BigInt(i) * ONE + BigInt((f + '0'.repeat(SCALE)).slice(0, SCALE));
}

/** 四捨五入到 places 位並格式化 / Round half up to `places` and format. */
export function format(n: bigint, places: number): string {
  const div = 10n ** BigInt(SCALE - places);
  let q = n / div;
  if ((n % div) * 2n >= div) q += 1n; // 只處理非負數（輸入都 ≥ 0）/ non-negative only (all inputs ≥ 0)
  const s = q.toString().padStart(places + 1, '0');
  return places === 0 ? s : `${s.slice(0, -places)}.${s.slice(-places)}`;
}

/** 定點乘法（中間結果四捨五入到 12 位）/ Fixed-point multiply, rounded half up to 12 places. */
function mul(a: bigint, b: bigint): bigint {
  const p = a * b;
  const q = p / ONE;
  return (p % ONE) * 2n >= ONE ? q + 1n : q;
}

export interface LandedCostInputs {
  readonly fobUsdPerLb: string;
  readonly freightUsdPerKg: string;
  readonly insuranceRate: string;
  readonly importDutyRate: string;
  readonly usdTwdRate: string;
}

export interface LandedCostBreakdown {
  readonly fob_usd_per_kg: string;
  readonly freight_usd_per_kg: string;
  readonly insurance_usd_per_kg: string;
  readonly cif_usd_per_kg: string;
  readonly import_duty_usd_per_kg: string;
  readonly total_usd_per_kg: string;
}

/** 純計算 / Pure calculation. */
export function calculate(i: LandedCostInputs): { landed_cost_twd_per_kg: string; breakdown: LandedCostBreakdown } {
  const fobKg = mul(parse(i.fobUsdPerLb), parse(LB_PER_KG));
  const freight = parse(i.freightUsdPerKg);
  const insurance = mul(parse(i.insuranceRate), fobKg);
  const cif = fobKg + freight + insurance;
  const duty = mul(cif, parse(i.importDutyRate));
  const total = cif + duty;
  const twd = mul(total, parse(i.usdTwdRate));
  return {
    landed_cost_twd_per_kg: format(twd, 2),
    breakdown: {
      fob_usd_per_kg: format(fobKg, 4),
      freight_usd_per_kg: format(freight, 4),
      insurance_usd_per_kg: format(insurance, 4),
      cif_usd_per_kg: format(cif, 4),
      import_duty_usd_per_kg: format(duty, 4),
      total_usd_per_kg: format(total, 4),
    },
  };
}

/** 美分／磅 → 美元／磅（除以 100，不經過浮點數）/ US cents → US dollars per pound, exactly. */
export function centsToDollars(cents: string): string {
  return format(parse(cents) / 100n, 8).replace(/\.?0+$/, '') || '0';
}

export type Resolved =
  | { readonly ok: true; readonly inputs: LandedCostInputs; readonly sources: Record<string, string> }
  | { readonly ok: false; readonly status: 400 | 422 | 503; readonly code: string; readonly message: string; readonly field?: string };

function outOfRange(field: keyof typeof RANGES, v: string, minExclusive = false): boolean {
  const [lo, hi] = RANGES[field];
  const n = parse(v);
  return (minExclusive ? n <= parse(lo) : n < parse(lo)) || n > parse(hi);
}

/**
 * 依請求與（需要時的）儀表板決定每一個輸入值與它的來源。
 * Resolves every input from the request and, when needed, the dashboard.
 *
 * dashboard 為 undefined＝讀不到檔案（只有需要預設值時才是問題 → 503）。
 */
export function resolveInputs(req: LandedCostRequest, dashboard: Dashboard | undefined): Resolved {
  const sources: Record<string, string> = { freight_usd_per_kg: 'user', import_duty_rate: 'user' };
  const bad = (field: string): Resolved => ({ ok: false, status: 400, code: 'out_of_range', message: `${field} is out of range`, field });

  if (outOfRange('freight_usd_per_kg', req.freight_usd_per_kg)) return bad('freight_usd_per_kg');
  if (outOfRange('import_duty_rate', req.import_duty_rate)) return bad('import_duty_rate');
  if (req.insurance_rate !== undefined && outOfRange('insurance_rate', req.insurance_rate)) return bad('insurance_rate');
  if (req.usd_twd_rate !== undefined && outOfRange('usd_twd_rate', req.usd_twd_rate)) return bad('usd_twd_rate');
  if ('usd_per_lb' in req.fob && outOfRange('fob_usd_per_lb', req.fob.usd_per_lb, true)) return bad('fob.usd_per_lb');
  if ('series' in req.fob && req.fob.premium_usd_per_lb !== undefined && outOfRange('premium_usd_per_lb', req.fob.premium_usd_per_lb)) {
    return bad('fob.premium_usd_per_lb');
  }

  const needsDashboard = 'series' in req.fob || req.usd_twd_rate === undefined;
  if (needsDashboard && !dashboard) {
    return { ok: false, status: 503, code: 'data_unavailable', message: 'Dashboard data is not available yet; pass every value explicitly' };
  }

  let fobUsdPerLb: string;
  if ('series' in req.fob) {
    const coffee = dashboard!.coffee_price;
    // D2：來源未啟用（例：Prod 在 IMF 確認前）或沒有資料 → 使用者必須自己給 FOB
    // Source not enabled (e.g. Prod before IMF confirms) or no data → the user must give the FOB.
    if (coffee.status !== 'ok' || !coffee.series) {
      return { ok: false, status: 422, code: 'fob_required', message: `Coffee price source is ${coffee.status}; pass fob.usd_per_lb` };
    }
    const latest = coffee.series[req.fob.series].latest;
    const premium = req.fob.premium_usd_per_lb ?? '0';
    fobUsdPerLb = format(parse(centsToDollars(latest.usc_per_lb)) + parse(premium), 8);
    sources.fob_usd_per_lb = `imf_pcps ${coffee.series[req.fob.series].code} ${latest.month} + premium ${premium}`;
  } else {
    fobUsdPerLb = req.fob.usd_per_lb;
    sources.fob_usd_per_lb = 'user';
  }

  let usdTwdRate: string;
  if (req.usd_twd_rate !== undefined) {
    usdTwdRate = req.usd_twd_rate;
    sources.usd_twd_rate = 'user';
  } else {
    const fx = dashboard!.fx;
    if (fx.status !== 'ok' || !fx.latest) {
      return { ok: false, status: 503, code: 'data_unavailable', message: 'FX data is not available yet; pass usd_twd_rate' };
    }
    usdTwdRate = fx.latest.ntd_per_usd;
    sources.usd_twd_rate = `cbc_fx ${fx.latest.obs_date}`;
  }

  const insuranceRate = req.insurance_rate ?? DEFAULT_INSURANCE_RATE;
  sources.insurance_rate = req.insurance_rate === undefined ? 'default' : 'user';

  return { ok: true, inputs: { fobUsdPerLb, freightUsdPerKg: req.freight_usd_per_kg, insuranceRate, importDutyRate: req.import_duty_rate, usdTwdRate }, sources };
}

/** 回應附的說明（D4）/ Notes on every response. */
export const NOTES = [
  'Excludes business tax (VAT) and other import charges.',
  'Freight and import duty rate are user inputs; check the current tariff schedule.',
  'Estimate only; not a quotation.',
] as const;
