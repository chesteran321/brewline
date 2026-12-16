import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { S3Client } from '@aws-sdk/client-s3';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { SCOPES } from '../../../identity/src/scopes';
import { hasScope, json, problem } from '../../../ordering/src/lib/http';
import { readDashboard } from '../api/serving-reader';

/**
 * `GET /admin/procurement/dashboard`（`brewline/admin`，P2f A2，ADR-032 D10）。
 * 原樣回傳預先計算的 JSON；查詢時不跑 Athena。
 * Returns the pre-computed JSON as is; no Athena on the request path.
 */

export const logger = new Logger();
const tracer = new Tracer();
let s3: S3Client | undefined;

export function setS3ForTesting(c: S3Client | undefined): void {
  s3 = c;
}

export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyStructuredResultV2> {
  // 縱深防禦：Gateway 已檢查 scope / Defense in depth: the gateway already checked the scope.
  if (!hasScope(event, SCOPES.admin)) return problem(403, 'forbidden', 'Staff only');
  const bucket = process.env.LAKE_BUCKET;
  if (!bucket) throw new Error('Missing environment variable LAKE_BUCKET');
  const d = await readDashboard((s3 ??= tracer.captureAWSv3Client(new S3Client({}))), bucket);
  if (!d) {
    logger.info('dashboard', { outcome: 'data_unavailable' });
    return problem(503, 'data_unavailable', 'The dashboard has not been generated yet');
  }
  logger.info('dashboard', { outcome: 'ok', generated_at: d.generated_at });
  return json(200, d);
}
