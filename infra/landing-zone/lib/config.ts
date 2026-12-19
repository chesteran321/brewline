/**
 * Landing zone 的固定事實（docs/landing-zone-status.md §1、§2、§7、§9）。
 * Fixed facts for the landing zone (status §1, §2, §7, §9).
 *
 * 這個 app 只由 SSO Admin 在本機部署，**不進 CI**（docs/02 §1、P3 決定 3）。
 * This app is deployed locally by an SSO Admin only and is never deployed from CI.
 */

export const ACCOUNTS = {
  management: '324200381393',
  security: '978684888186',
  prod: '062868712468',
  dev: '610935435571',
} as const;

/** 主要區域（台北）/ Primary region (Taipei). */
export const PRIMARY_REGION = 'ap-east-2';
/** 全域服務區域；GuardDuty 另外在這裡偵測（status §7）/ Global-services region; GuardDuty also runs here. */
export const GLOBAL_REGION = 'us-east-1';

/** 必填標籤（docs/02 §6）/ Required tags. */
export const REQUIRED_TAG_KEYS = ['project', 'env', 'module', 'owner'] as const;

/**
 * GuardDuty 通知門檻：嚴重度 ≥ 7（High），P3 決定 2。
 * GuardDuty notification threshold: severity ≥ 7 (High).
 */
export const GUARDDUTY_MIN_SEVERITY = 7;

/** CSPM 通知的嚴重度標籤（P3 決定 2）/ CSPM severity labels that notify. */
export const CSPM_SEVERITY_LABELS = ['CRITICAL', 'HIGH'] as const;
