import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { S3Client } from '@aws-sdk/client-s3';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { SCOPES } from '../../../identity/src/scopes';
import { hasScope, json, jsonBody, problem } from '../../../ordering/src/lib/http';
import { readDashboard } from '../api/serving-reader';
import { Dashboard } from '../dashboard/model';
import { LB_PER_KG, LandedCostRequestSchema, NOTES, calculate, resolveInputs } from '../landed-cost';
import { SOURCES } from '../sources';

/**
 * `POST /admin/procurement/landed-cost`（`brewline/admin`，PRC-F-004，P2f D4）。
 * 驗證 → （需要預設值時）讀 dashboard.json → 定點計算 → 明細＋來源＋出處。沒有任何寫入。
 * Validate → read the dashboard only when a default is needed → fixed-point maths → breakdown, sources, attribution.
 *
 * 日誌只記結果代碼與輸入的「來源類型」，不記金額（規格 §2 的日誌原則）。
 * Logs carry the outcome code and the source type of each input — never the amounts.
 */

export const logger = new Logger();
const tracer = new Tracer();
let s3: S3Client | undefined;
const MAX_BODY_BYTES = 4096;

export function setS3ForTesting(c: S3Client | undefined): void {
  s3 = c;
}

export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyStructuredResultV2> {
  if (!hasScope(event, SCOPES.admin)) return problem(403, 'forbidden', 'Staff only');
  const parsed = LandedCostRequestSchema.safeParse(jsonBody(event, MAX_BODY_BYTES));
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join('.') || 'body';
    logger.info('landed cost', { outcome: 'invalid_request', field });
    return problem(400, 'invalid_request', 'Invalid request body; numbers must be decimal strings', { field });
  }
  const req = parsed.data;
  const needsDashboard = 'series' in req.fob || req.usd_twd_rate === undefined;
  let dashboard: Dashboard | undefined;
  if (needsDashboard) {
    const bucket = process.env.LAKE_BUCKET;
    if (!bucket) throw new Error('Missing environment variable LAKE_BUCKET');
    dashboard = await readDashboard((s3 ??= tracer.captureAWSv3Client(new S3Client({}))), bucket);
  }
  const r = resolveInputs(req, dashboard);
  if (!r.ok) {
    logger.info('landed cost', { outcome: r.code, field: r.field });
    return problem(r.status, r.code, r.message, r.field ? { field: r.field } : undefined);
  }
  const result = calculate(r.inputs);
  const attributions = [
    ...(r.sources.usd_twd_rate?.startsWith('cbc_fx') ? [SOURCES['cbc-fx'].attribution] : []),
    ...(r.sources.fob_usd_per_lb?.startsWith('imf_pcps') ? [SOURCES['imf-pcps'].attribution] : []),
  ];
  logger.info('landed cost', { outcome: 'ok', sources: Object.values(r.sources).map((s) => s.split(' ')[0]) });
  return json(200, {
    landed_cost_twd_per_kg: result.landed_cost_twd_per_kg,
    breakdown: result.breakdown,
    inputs: {
      fob_usd_per_lb: { value: r.inputs.fobUsdPerLb, source: r.sources.fob_usd_per_lb },
      freight_usd_per_kg: { value: r.inputs.freightUsdPerKg, source: 'user' },
      insurance_rate: { value: r.inputs.insuranceRate, source: r.sources.insurance_rate },
      import_duty_rate: { value: r.inputs.importDutyRate, source: 'user' },
      usd_twd_rate: { value: r.inputs.usdTwdRate, source: r.sources.usd_twd_rate },
      lb_per_kg: LB_PER_KG,
    },
    notes: NOTES,
    attributions,
  });
}
