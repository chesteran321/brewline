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

/**
 * GitHub Actions OIDC 角色（status §10.2）。Access Analyzer 封存規則**只**接受這幾個 ARN（2026-12-20 決定 A）：
 * 新的 OIDC 角色不會被自動封存，要人看過（信任條件寫錯 → 任何 repo 都能扮演）。
 * 2026-12-20 讀回：4 個角色都是 `StringEquals` `aud = sts.amazonaws.com` 與逐字比對的 `sub`。
 * GitHub Actions OIDC roles (status §10.2). The analyzer archive rule accepts exactly these ARNs (decision A,
 * 2026-12-20): a new OIDC role is never auto-archived and must be reviewed by a person.
 */
/**
 * GitHub OIDC 的固定值（2026-12-21 讀回 Dev、Prod，兩邊相同；`sub` 格式見 status §10.2）。
 * Fixed GitHub OIDC values (read back from Dev and Prod on 2026-12-21; identical in both).
 */
export const GITHUB_OIDC = {
  host: 'token.actions.githubusercontent.com',
  audience: 'sts.amazonaws.com',
  thumbprints: ['ab9d0263244dd0326eb67015705a667e79cfe998'],
  /** 帳號 ID 219534971、repo ID 1451431799（不可變 ID）/ immutable owner and repo IDs. */
  subjectPrefix: 'repo:chesteran321@219534971/brewline@1451431799',
  deploySubject: { dev: 'ref:refs/heads/main', prod: 'environment:production' },
  readonlySubject: 'pull_request',
} as const;

export const GITHUB_OIDC_ROLE_ARNS = [
  `arn:aws:iam::${ACCOUNTS.dev}:role/gha-deploy-dev`,
  `arn:aws:iam::${ACCOUNTS.dev}:role/gha-readonly`,
  `arn:aws:iam::${ACCOUNTS.prod}:role/gha-deploy-prod`,
  `arn:aws:iam::${ACCOUNTS.prod}:role/gha-readonly`,
] as const;
