import { GetObjectCommand, NoSuchKey, S3Client } from '@aws-sdk/client-s3';
import { DASHBOARD_SCHEMA, Dashboard, SERVING_KEY } from '../dashboard/model';

/**
 * 讀取預先計算的 `dashboard.json`（P2f A2）。API 函數的 IAM 只允許讀這一個鍵。
 * Reads the pre-computed dashboard.json; the API functions may read this one key only.
 *
 * - 檔案不存在（環境剛重建、A1 還沒跑過）→ undefined → 呼叫端回 503。
 *   Missing file (fresh environment) → undefined → the caller answers 503.
 * - 其他錯誤（權限、KMS、格式不對）→ 丟出 → 500，並由日誌與 API 的 5xx 看到；不默默回舊資料或空資料。
 *   Any other error (permissions, KMS, wrong shape) throws → 500; never a silent fallback.
 */
export async function readDashboard(s3: S3Client, bucket: string): Promise<Dashboard | undefined> {
  let text: string;
  try {
    const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: SERVING_KEY }));
    text = (await out.Body?.transformToString('utf-8')) ?? '';
  } catch (err) {
    if (err instanceof NoSuchKey || (err as { name?: string }).name === 'NoSuchKey') return undefined;
    throw err;
  }
  const parsed = JSON.parse(text) as Partial<Dashboard>;
  if (parsed.schema !== DASHBOARD_SCHEMA) throw new Error(`unexpected dashboard schema ${String(parsed.schema)}`);
  return parsed as Dashboard;
}
