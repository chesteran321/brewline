import type { SourceId } from '../../../services/procurement/src/model';

/**
 * BrewLine 環境設定 / Environment configuration.
 *
 * 帳號與區域是固定事實（見 docs/landing-zone-status.md §1、§2）。
 * Account IDs and region are fixed facts; see docs/landing-zone-status.md.
 */

export type EnvName = 'dev' | 'prod';

/**
 * 共用資料層的各環境設定（docs/09 §3.1、ADR-018、ADR-019）。
 * Per-environment settings for the shared data layer.
 */
export interface DataSettings {
  /** DynamoDB 刪除保護 / Deletion protection. */
  readonly deletionProtection: boolean;
  /** PITR 保留天數（1–35）；費用依表大小計，與天數無關 / PITR window; cost is by table size, not days. */
  readonly pitrRecoveryDays: number;
  /** On-demand 最大吞吐量上限（COST-005）/ On-demand max throughput caps. */
  readonly maxReadRequestUnits: number;
  readonly maxWriteRequestUnits: number;
  /** 刪除 stack 時保留資料表與金鑰 / Keep table and key when the stack is deleted. */
  readonly retainOnDelete: boolean;
  /** KMS 金鑰排程刪除等待天數（7–30）/ KMS key deletion waiting period. */
  readonly keyPendingWindowDays: number;
}

/**
 * 身分層（Cognito）的各環境設定（docs/09 §1.3、ADR-022）。
 * Per-environment settings for the identity layer.
 */
export interface AuthSettings {
  /** User pool 刪除保護 / User pool deletion protection. */
  readonly deletionProtection: boolean;
  /** 刪除 stack 時保留 user pool（使用者資料無法重建）/ Keep the pool when the stack is deleted. */
  readonly retainOnDelete: boolean;
  /**
   * 建立 Dev 專用的 smoke-test app client（ADMIN_USER_PASSWORD_AUTH，只能以 IAM 身分呼叫）。
   * Create the Dev-only smoke-test client (ADMIN_USER_PASSWORD_AUTH, callable only with IAM credentials).
   */
  readonly smokeTestClient: boolean;
}

/**
 * Lambda 的各環境設定（docs/09 §2.2、COST-004、COST-007）。
 * Per-environment Lambda settings.
 */
export interface LambdaSettings {
  /** CloudWatch Logs 保留天數；必須是 CloudWatch 允許的值 / Log retention (a CloudWatch-supported value). */
  readonly logRetentionDays: 7 | 14 | 30 | 60 | 90;
  /**
   * 每個函數的保留併發（reserved concurrency）上限。帳號必須保留至少 100 未保留併發，
   * 部署前先確認 `aws lambda get-account-settings` 的 ConcurrentExecutions（新帳號可能只有 10）。
   * Reserved concurrency per function. The account must keep ≥ 100 unreserved, so check the quota first.
   */
  readonly reservedConcurrency: {
    readonly preTokenGeneration: number;
    /** 每個 API 函數 / Each API function. */
    readonly api: number;
    /** 部署時才執行的 custom resource（種子、smoke test）/ Deploy-time custom resources. */
    readonly customResource: number;
    /** DynamoDB Streams 事件發布（每個 shard 一個並行）/ Stream publisher (one concurrent batch per shard). */
    readonly streamPublisher: number;
    /** 訂單通知信（A4d；SES 沙盒每秒 1 封）/ Order e-mail notifier (SES sandbox: 1 message/s). */
    readonly notifier: number;
    /** 定期補貨執行（A4e；09:00 同時觸發，節流由非同步重試處理）/ Replenishment runs (throttles retried async). */
    readonly replenish: number;
    /** 模擬器執行（ADR-030；1 = 同一時間只跑一輪）/ Simulator run (1 = one run at a time). */
    readonly simulator: number;
    /** 溯源投影（S2c；事件量很小，節流由 EventBridge 重試）/ Trace projector (low volume; throttles retried). */
    readonly traceProjector: number;
    /** 航次偵測（P2b-2；1 = 依序處理位置檔，同一艘船不會被兩個檔案同時更新）/ Voyage detector (1 = files in sequence). */
    readonly voyageDetector: number;
    /** IFTSTA 解析（P2d；1 = 依序處理，限制 Dev 注入時的突發量）/ IFTSTA parser (1 = files in sequence). */
    readonly ediParser: number;
    /** 採購資料擷取（P2e；1 = 同一時間只跑一個來源或新鮮度檢查）/ Procurement ingest (1 = one run at a time). */
    readonly procurementIngest: number;
    /** 採購儀表板預先計算（P2f；1 = 同一時間只跑一次）/ Procurement dashboard pre-computation (1 = one run at a time). */
    readonly procurementAnalytics: number;
  };
}

/**
 * 模擬器（docs/07、ADR-030）。產生器參數（每日筆數、商品數、公斤數、異常比例）在 S1c 才使用，
 * 但先放進 SSM config，讓 S1b 部署時就能驗證格式。
 * Simulator settings. Generator parameters are used from S1c but already live in the SSM config.
 */
export interface SimulatorSettings {
  /** 部署時建立的模擬咖啡廳帳號數（D3）/ Simulated café accounts created at deploy time. */
  readonly poolSize: number;
  /** 一開始啟用的帳號數；之後依日期每月啟用 1–2 個（S1c）/ Active at start; more are activated monthly. */
  readonly initialActive: number;
  /** 每日訂單數範圍（D4）/ Orders per day. */
  readonly ordersPerDay: { readonly min: number; readonly max: number };
  /** 每筆商品數、每個商品公斤數（D4，避免佔滿庫存）/ Lines per order and kg per line (keeps reservations small). */
  readonly linesPerOrder: { readonly min: number; readonly max: number };
  readonly kgPerLine: { readonly min: number; readonly max: number };
  /** 重複下單的比例（SIM-F-008，D1）/ Share of requests resent with the same Idempotency-Key. */
  readonly duplicateOrderRate: number;
  /** 亂數種子（SIM-F-009）；也決定租戶 ID，改了會建立新的一批租戶 / Seed; also derives tenant ids. */
  readonly seed: string;
  /** 這個月（YYYY-MM）之後每月多啟用 1–2 家（SIM-F-001）/ After this month, 1–2 more cafés activate monthly. */
  readonly activationStartMonth: string;
  /** 刪除 stack 時保留模擬帳號與密碼參數 / Keep accounts and the credentials parameter when the stack is deleted. */
  readonly retainOnDelete: boolean;
  /**
   * 模擬航程（P2b，ADR-032 補充 E9／E12）：timeScale Dev 24（壓縮）／Prod 1（真實時間）；startDate 之前開始訂艙的
   * 貨運不產生（不回補）。P2b-1 只有 dry-run 使用。
   * Simulated voyages: Dev ×24, Prod real time; nothing booked before startDate (no backfill). P2b-1: dry run only.
   */
  readonly voyages: { readonly timeScale: number; readonly startDate: string };
  /**
   * 模擬 IFTSTA（P2d-2，規格 §4.5、D7）：startDate（UTC）之前的事件不產生（不回補）；異常比例每項 0–0.1。
   * Dev 用 docs/07 預設比例、Prod 全 0（R1）。**開始產生後不要改事件偏移量或比例**（同一時間窗內容會改變）。
   * Simulated IFTSTA: no events before startDate (UTC); fault rates 0–0.1 (Dev: docs/07 defaults, Prod: all 0).
   */
  readonly edi: {
    readonly startDate: string;
    readonly faults: { readonly duplicate: number; readonly outOfOrder: number; readonly malformed: number; readonly late: number };
  };
}

/**
 * 寄信（A4d，ADR-029 D1／D5）。網域在 Prod 帳號以 Route 53 註冊；`dev.` 子網域委派給 Dev 帳號。
 * Outbound mail. The domain is registered in Prod with Route 53; the `dev.` subdomain is delegated to Dev.
 */
export interface MailSettings {
  /** SES 網域身分＝寄件網域 / SES domain identity and From domain. */
  readonly domain: string;
  /**
   * 已存在的 hosted zone（Prod：註冊網域時 Route 53 自動建立）。省略 → 由 CDK 建立（Dev 子網域）。
   * Existing hosted zone (Prod: created by domain registration). Omitted → CDK creates it (Dev subdomain).
   */
  readonly hostedZoneId?: string;
  /** 寄件地址的 local part / Local part of the From address. */
  readonly fromLocalPart: string;
  readonly fromName: string;
  /**
   * 子網域委派（ADR-029 E2：NS 值手動從 Dev 部署輸出複製，不需要跨帳號角色）。
   * 名稱伺服器還沒填（空陣列）時不建立記錄。
   * Subdomain delegations; NS values are copied from the Dev deploy output (no cross-account role).
   * No record is created while the list is empty.
   */
  readonly delegations: ReadonlyArray<{ readonly subdomain: string; readonly nameServers: readonly string[] }>;
}

/**
 * HTTP API 的各環境設定（docs/09 §2.1、COST-003、ADR-021）。
 * Per-environment HTTP API settings.
 */
export interface ApiSettings {
  /** Stage 預設限流（每秒請求數）/ Stage default throttle (requests per second). */
  readonly throttleRateLimit: number;
  readonly throttleBurstLimit: number;
  /** 部署時執行 smoke test（需要 auth stack 的 smoke-test client）/ Run the smoke test on deploy. */
  readonly smokeTest: boolean;
  /**
   * `POST /orders` 的路由限流（A2 決策 D3：HTTP API 無法每租戶限流，改以路由限流控制下單量）。
   * Route throttle for POST /orders (per-tenant throttling is not possible on HTTP API).
   */
  readonly orderThrottleRateLimit: number;
  readonly orderThrottleBurstLimit: number;
  /** 寫入 Dev 測試商品 p-9xxx（不在目錄）/ Seed hidden p-9xxx test products. */
  readonly testProducts: boolean;
  /**
   * 部署手動觸發的訂單測試函數（冪等風暴、搶庫存、IAM 探測；A2b-2）。需要 testProducts。
   * Deploy the manually-invoked order-test function (needs testProducts).
   */
  readonly orderTests: boolean;
  /**
   * 未確認訂單的逾時取消（秒，A3 決策 D5：Dev 10 分鐘方便實測、Prod 48 小時）。
   * Seconds before an unconfirmed order is cancelled (Dev 10 min to observe it, Prod 48 h).
   */
  readonly orderTimeoutSeconds: number;
}

/**
 * 公開溯源頁（S2，ADR-031 D3／D4）。CloudFront 需要的憑證與 web ACL 只能在 us-east-1，所以分兩階段：
 * S2b 部署 us-east-1 的 edge stack → 把輸出的兩個 ARN 填進 `edge` → S2c 的台北 trace stack 才會建立 distribution。
 * Public trace page. CloudFront's certificate and web ACL live in us-east-1, so deploy the edge stack first,
 * copy its two ARNs into `edge`, then the Taipei trace stack creates the distribution (S2c).
 */
export interface TraceSettings {
  /** 公開頁網域 / Public page domain. */
  readonly domain: string;
  /** 驗證憑證用的 hosted zone（Prod：網域註冊時建立；Dev：notify stack 建立的 dev. 子網域）/ Zone for DNS validation. */
  readonly hostedZoneId: string;
  readonly hostedZoneName: string;
  /** 每個 IP 每 5 分鐘的請求上限（WAF 速率規則，防止列舉 token）/ Per-IP requests per 5 minutes. */
  readonly rateLimitPer5Min: number;
  /** S2b 部署後填入（非機密：ARN 只含帳號 ID）/ Filled in after S2b (not secret). */
  readonly edge?: { readonly certificateArn: string; readonly webAclArn: string };
}

/**
 * 資料湖基礎（P2a，ADR-032 草案；docs/12 §3、COST-006）。
 * Data lake foundation (P2a).
 */
export interface LakeSettings {
  /** Athena 單次掃描上限（bytes）：COST-006 / Per-query scan cutoff. */
  readonly bytesScannedCutoffPerQuery: number;
  /** raw/ 的保存天數：Prod 730（90 天後轉 Glacier IR）、Dev 30（不轉層）/ raw retention. */
  readonly rawExpirationDays: number;
  /** raw/ 轉 Glacier IR 的天數；undefined = 不轉（Dev）/ Days before Glacier IR. */
  readonly rawGlacierIrAfterDays?: number;
  /** 刪除 stack 時保留 bucket / Keep buckets on stack delete. */
  readonly retainOnDelete: boolean;
  /** Dev 專用 smoke 表（brewline_raw.lake_smoke）/ Dev-only smoke table. */
  readonly smokeTable: boolean;
  /** 訂單事件 Firehose 錯誤日誌保存天數（P2a-2）/ Order-events Firehose error log retention (days). */
  readonly orderEventsLogRetentionDays: 7 | 30;
}

/**
 * 採購分析（P2e，規格 2026-12-13 D8）。
 * Procurement analytics.
 */
export interface ProcurementSettings {
  /**
   * 接受測試用的 payload：`inject`（手動注入假回應）與 `now`（新鮮度檢查的時間）。只有 Dev。
   * Accept the test hooks (`inject`, `now`). Dev only.
   */
  readonly allowTestHooks: boolean;
  /**
   * 這個環境啟用的來源（排程、IAM 前綴、raw 規則、Glue 表、狀態機都只涵蓋這些）。
   * IMF（`imf-pcps`）在 Prod 自 2026-12-28 依 IMF Special Terms for Statistical Data 開啟（DATA-001、DS-02）。
   * Sources enabled in this environment. IMF is enabled in Prod since 2026-12-28 under the IMF Special Terms for Statistical Data.
   */
  readonly sources: readonly SourceId[];
  /**
   * 生豆老化門檻（月，P2f A3 D6）：最後抵達（推定入庫）距今超過這個月數 → 老化、通知一次（D7）。
   * Green-lot aging threshold in months since the latest arrival (estimated intake).
   */
  readonly agingThresholdMonths: number;
}

export interface BrewlineEnv {
  readonly name: EnvName;
  readonly account: string;
  readonly region: string;
  readonly data: DataSettings;
  readonly auth: AuthSettings;
  readonly lambda: LambdaSettings;
  readonly api: ApiSettings;
  readonly mail: MailSettings;
  readonly simulator: SimulatorSettings;
  readonly trace: TraceSettings;
  readonly lake: LakeSettings;
  readonly procurement: ProcurementSettings;
}

/** CloudFront 的憑證與 web ACL 只能在這裡 / CloudFront certificates and web ACLs live here only. */
export const EDGE_REGION = 'us-east-1';

/** Lambda 標準 runtime（ADR-023）/ Standard Lambda runtime. */
export const LAMBDA_RUNTIME = 'nodejs24.x';

/** 主要區域一律 ap-east-2（台北）/ Primary region is always ap-east-2 (Taipei). */
export const PRIMARY_REGION = 'ap-east-2';

export const ENVIRONMENTS: Record<EnvName, BrewlineEnv> = {
  dev: {
    name: 'dev',
    account: '610935435571',
    region: PRIMARY_REGION,
    data: {
      deletionProtection: false,
      pitrRecoveryDays: 35, // ADR-019：Dev 也開 PITR / PITR on in Dev too
      maxReadRequestUnits: 50,
      maxWriteRequestUnits: 25,
      retainOnDelete: false,
      keyPendingWindowDays: 7,
    },
    auth: {
      deletionProtection: false,
      retainOnDelete: false,
      smokeTestClient: true, // A1c 的 Dev smoke test 用 / for the A1c Dev smoke test
    },
    lambda: {
      logRetentionDays: 7, // COST-007
      reservedConcurrency: { preTokenGeneration: 5, api: 5, customResource: 1, streamPublisher: 2, notifier: 1, replenish: 2, simulator: 1, traceProjector: 2, voyageDetector: 1, ediParser: 1, procurementIngest: 1, procurementAnalytics: 1 },
    },
    api: {
      throttleRateLimit: 10,
      throttleBurstLimit: 20,
      smokeTest: true,
      orderThrottleRateLimit: 2,
      orderThrottleBurstLimit: 5,
      testProducts: true,
      orderTests: true,
      orderTimeoutSeconds: 10 * 60,
    },
    simulator: {
      poolSize: 40,
      initialActive: 30,
      ordersPerDay: { min: 2, max: 6 }, // D4：Dev 少量 / small in Dev
      linesPerOrder: { min: 1, max: 3 },
      kgPerLine: { min: 1, max: 5 },
      duplicateOrderRate: 0.02,
      seed: 'brewline-dev-sim-2026',
      activationStartMonth: '2026-11',
      retainOnDelete: false,
      voyages: { timeScale: 24, startDate: '2026-11-23' }, // E9：Dev ×24
      edi: { startDate: '2026-12-09', faults: { duplicate: 0.03, outOfOrder: 0.02, malformed: 0.01, late: 0.01 } }, // R1：docs/07 預設
    },
    mail: {
      domain: 'dev.brewline-demo.click',
      fromLocalPart: 'orders',
      fromName: 'BrewLine (Demo)',
      delegations: [],
    },
    trace: {
      domain: 'trace.dev.brewline-demo.click',
      // notify stack 建立的 dev. 子網域 zone（Retain，2026-11-16）/ The dev. subdomain zone created by the notify stack.
      hostedZoneId: 'Z00697733VLK1TK9WUYKL',
      hostedZoneName: 'dev.brewline-demo.click',
      rateLimitPer5Min: 300,
      // S2b 部署輸出（2026-11-18，Deploy run 44273349356）/ Outputs of brewline-dev-edge.
      edge: {
        certificateArn: 'arn:aws:acm:us-east-1:610935435571:certificate/47f15188-0677-445a-ade2-9a87d69a13ca',
        webAclArn: 'arn:aws:wafv2:us-east-1:610935435571:global/webacl/brewline-dev-trace/e6df2977-d489-484e-84a9-7b87e5ede319',
      },
    },
    lake: {
      bytesScannedCutoffPerQuery: 104_857_600, // 100 MB（D7）
      rawExpirationDays: 30, // Dev 只放模擬／spike 資料，30 天刪除（D2）/ Dev: 30 days, no tiering
      retainOnDelete: false,
      smokeTable: true,
      orderEventsLogRetentionDays: 7,
    },
    procurement: { allowTestHooks: true, sources: ['cbc-fx', 'open-meteo', 'imf-pcps'], agingThresholdMonths: 6 }, // D8：Dev 手動注入 / Dev injection
  },
  prod: {
    name: 'prod',
    account: '062868712468',
    region: PRIMARY_REGION,
    data: {
      deletionProtection: true,
      pitrRecoveryDays: 35,
      maxReadRequestUnits: 200,
      maxWriteRequestUnits: 100,
      retainOnDelete: true,
      keyPendingWindowDays: 30,
    },
    auth: {
      deletionProtection: true,
      retainOnDelete: true,
      smokeTestClient: false, // Prod 不建立可用密碼直接取得 token 的 client / no password-grant client in Prod
    },
    lambda: {
      logRetentionDays: 30, // COST-007
      reservedConcurrency: { preTokenGeneration: 10, api: 10, customResource: 1, streamPublisher: 2, notifier: 1, replenish: 2, simulator: 1, traceProjector: 2, voyageDetector: 1, ediParser: 1, procurementIngest: 1, procurementAnalytics: 1 },
    },
    api: {
      throttleRateLimit: 50,
      throttleBurstLimit: 100,
      smokeTest: false,
      orderThrottleRateLimit: 10,
      orderThrottleBurstLimit: 20,
      testProducts: false,
      orderTests: false,
      orderTimeoutSeconds: 48 * 60 * 60,
    },
    simulator: {
      poolSize: 40,
      initialActive: 30,
      ordersPerDay: { min: 5, max: 40 }, // docs/07 §2
      linesPerOrder: { min: 1, max: 3 },
      kgPerLine: { min: 1, max: 5 },
      duplicateOrderRate: 0.02,
      seed: 'brewline-prod-sim-2026',
      activationStartMonth: '2026-11',
      retainOnDelete: true,
      voyages: { timeScale: 1, startDate: '2026-11-23' }, // E12：不回補 / no backfill
      edi: { startDate: '2026-12-09', faults: { duplicate: 0, outOfOrder: 0, malformed: 0, late: 0 } }, // R1：Prod 不注入
    },
    mail: {
      domain: 'brewline-demo.click',
      // Route 53 註冊網域時建立的 hosted zone（2026-11-16）/ Created by the Route 53 registration.
      hostedZoneId: 'Z039360620HRFCTYO5R5J',
      fromLocalPart: 'orders',
      fromName: 'BrewLine (Demo)',
      // Dev 第一次部署後，把輸出 MailZoneNameServers 的 4 個值貼到這裡 / Paste Dev's MailZoneNameServers here.
      delegations: [
        {
          subdomain: 'dev',
          // brewline-dev-notify 輸出 MailZoneNameServers（2026-11-16，Dev zone Z00697733VLK1TK9WUYKL）
          nameServers: ['ns-406.awsdns-50.com', 'ns-1983.awsdns-55.co.uk', 'ns-1160.awsdns-17.org', 'ns-970.awsdns-57.net'],
        },
      ],
    },
    trace: {
      domain: 'trace.brewline-demo.click',
      hostedZoneId: 'Z039360620HRFCTYO5R5J',
      hostedZoneName: 'brewline-demo.click',
      rateLimitPer5Min: 300,
      // S2b 部署輸出（2026-11-18，Deploy run 44275865419）/ Outputs of brewline-prod-edge.
      edge: {
        certificateArn: 'arn:aws:acm:us-east-1:062868712468:certificate/2cdb9832-028e-4775-b4bb-80d47bc0df9d',
        webAclArn: 'arn:aws:wafv2:us-east-1:062868712468:global/webacl/brewline-prod-trace/7b407737-e10a-406c-8389-d5b4a2b83b22',
      },
    },
    lake: {
      bytesScannedCutoffPerQuery: 1_073_741_824, // 1 GB（D7）
      rawExpirationDays: 730, // docs/12 §3：raw 保存 2 年 / 2 years
      rawGlacierIrAfterDays: 90,
      retainOnDelete: true,
      smokeTable: false,
      orderEventsLogRetentionDays: 30,
    },
    // Prod 拒絕注入與 now；IMF 依 Special Terms for Statistical Data 開啟（2026-12-28：寄信後只收到導向 CCC 的自動回覆）/ Prod rejects the test hooks; IMF enabled under the IMF Special Terms for Statistical Data.
    procurement: { allowTestHooks: false, sources: ['cbc-fx', 'open-meteo', 'imf-pcps'], agingThresholdMonths: 6 },
  },
};

/** 所有資源必帶的標籤 / Tags every taggable resource must carry. */
export const REQUIRED_TAG_KEYS = ['project', 'env', 'module', 'owner'] as const;

/** 資料資源另外必帶的標籤（docs/02 §6）/ Extra tag required on data resources. */
export const DATA_CLASS_TAG = 'data-class';
export const DATA_CLASS_VALUES = ['public', 'internal', 'pii'] as const;
export type DataClass = (typeof DATA_CLASS_VALUES)[number];

/**
 * 依 context 取得環境；未指定或拼錯時直接失敗，避免誤部署到錯的帳號。
 * Resolve the environment from context; fail fast when missing or invalid.
 */
export function resolveEnv(value: unknown): BrewlineEnv {
  if (value === 'dev' || value === 'prod') {
    return ENVIRONMENTS[value];
  }
  throw new Error(
    `Missing or invalid context "env" (got: ${JSON.stringify(value)}). ` +
      'Use -c env=dev or -c env=prod.',
  );
}
