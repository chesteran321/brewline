# 09 服務配置規格 / Service Configuration Specification

> 相關文件 Related：[01 架構](01-architecture.md)｜[10 資安](10-security.md)｜[11 成本](11-cost-governance.md)

本文件集中記錄每個 AWS 服務的設定基準，模組文件只描述需求，不重複設定細節。數值為 Prod 預設，Dev 差異見 [02 部署](02-deployment.md)。
This document centralizes per-service configuration baselines. Module specs describe requirements only. Values are Prod defaults; Dev differences are in 02.

> **v0.2（2026-12-21）**：依 [landing-zone-status](landing-zone-status.md) §12 套用實際建置（P3 決定 7）。各值的來源與驗證見 status 對應章節。

---

## 1. 邊緣與身分 / Edge & Identity

### 1.1 CloudFront（只用於公開溯源頁，ADR-031 D2–D4）

| 項目 Setting | 值 Value |
|---|---|
| 計價 Pricing | 固定費率 Free 方案（`AWS::PricingPlanManager::Subscription`，1 個 distribution＋1 個 web ACL） |
| 來源 Origins | **只有** S3（Origin Access Control）；API 不經 CloudFront（ADR-020） |
| 最低 TLS / Minimum TLS | TLSv1.2_2021、SNI；憑證在 us-east-1（edge stack） |
| 快取 Cache | managed `CachingOptimized`，遵守原點 `Cache-Control: max-age=300`（Free 方案不能自訂快取政策） |
| 安全標頭 Security headers | managed `SecurityHeadersPolicy`；頁面本身另有嚴格 CSP、`no-referrer` |
| 錯誤 Errors | 403／404 → 一律 404 `/404.html`（不洩漏 token 是否存在） |
| 存取日誌 Access logs | 無（Free 方案不支援） |
| 地理限制 Geo restriction | 無 None |

### 1.2 AWS WAF（方案內含 Included in plan）

| 規則 Rule | 動作 Action |
|---|---|
| `RateLimitPerIp`：每 IP 每 5 分鐘 300 次 | Block |
| `AWSManagedRulesAmazonIpReputationList` | Block |
| `AWSManagedRulesCommonRuleSet` | Block |

- 3 條（Free 方案上限 5），全部生效、每條都有 CloudWatch 指標（status §10.18）。
- **v0.1 的「登入與註冊速率規則」不建**：登入走 Cognito 端點、API 不經 CloudFront → 改為 ADR-020 的分層控制（不開放註冊、JWT＋scope、限流、保留併發、DynamoDB 上限、Budget Actions）。
  No login rate rule: login hits Cognito directly and the API is not behind CloudFront (ADR-020).

### 1.3 Cognito（ADR-022）

| 項目 Setting | 值 Value |
|---|---|
| 方案 Tier | **Essentials**（取代 v0.1 的 Lite，ADR-022） |
| 註冊 Sign-up | 不開放自助註冊（`AllowAdminCreateUserOnly`） |
| 群組 Groups | `cafe`、`staff`、`simulator`、`simulator-roastery` |
| 授權 Authorization | pre token 觸發器 V2 把群組轉成 access token scope；API 路由以 scope 授權 |
| 自訂屬性 Custom attributes | `custom:tenant_id`（任何 app client 都不能寫；建立後不可刪除或改名） |
| 密碼政策 Password policy | ≥ 12 字元，含大小寫、數字、符號；歷史 5 組 |
| MFA | OPTIONAL，只開 TOTP；staff 是否設定 TOTP 由部署後驗證**偵測**（Cognito 無法依群組強制） |
| Token 有效期 Token validity | Access／ID **15 分鐘**、Refresh 7 天（RSK-015） |
| 進階防護 Threat protection | 不開（需 Plus 方案）→ FSBP `Cognito.1` 以理由 SUPPRESSED（status §9） |

## 2. API 與運算 / API & Compute

### 2.1 API Gateway（HTTP API，ADR-021）

| 項目 Setting | 值 Value |
|---|---|
| 驗證 Authorizer | Cognito JWT；**每條路由都要有 scope**（`ApiGuardrailsChecker`） |
| 預設限流 Default throttle | Prod 50 req/s、突發 100；Dev 10／20 |
| 路由限流 Route throttle | `POST /orders` Prod 10／20、Dev 2／5 |
| 存取日誌 Access logs | CloudWatch Logs，JSON 格式（不記錄 token、標頭、query） |
| CORS | **不開**（前端上線時改走 CloudFront 同網域） |
| WAF | 不掛（HTTP API 不支援直接掛 WAF，ADR-020） |
| 監控 Monitoring | `brewline-<env>-api-5xx` 告警（Sum ≥ 1／5 分鐘）＋總覽儀表板（status §10.29） |

### 2.2 Lambda（ADR-023）

| 項目 Setting | 值 Value |
|---|---|
| 執行環境 Runtime | **Node.js 24**（`nodejs24.x`）；`nodejs26.x` 預覽版 GA 前不升級 |
| 架構 Architecture | arm64（Graviton） |
| 建構 Construct | 一律 `lib/constructs/brewline-function.ts`（esbuild 打包、含 AWS SDK）；`LambdaGuardrailsChecker` 在 synth 時檢查 |
| 保留併發 Reserved concurrency | API 函數 Prod 10、Dev 5；背景作業 1–2（單一寫入者如偵測器、解析器為 1） |
| 部署 Deployment | CloudFormation 直接更新；**CodeDeploy canary 延後**（部署後以 `verify-*.sh` 把關） |
| 追蹤 Tracing | X-Ray Active |
| 函式庫 Library | Lambda Powertools（Logger、Tracer）；冪等以 DynamoDB 交易實作（ADR-025），不用 Powertools Idempotency；不建自訂指標（ADR-030 D9） |
| 日誌 Logs | 自建 log group：Prod 30 天、Dev 7 天 |
| VPC | 不放入 VPC（見 [ADR-003](14-adr-and-risks.md)）；兩個環境都沒有 VPC（status §9） |
| 程式碼簽章 Code signing | 不使用 |

### 2.3 Step Functions

| 項目 Setting | 值 Value |
|---|---|
| 類型 Type | **Standard**：`brewline-<env>-order-lifecycle`（逾時取消，ADR-028）、`brewline-<env>-procurement-curate`（Athena UNLOAD，沒有 Lambda）。EDI 解析是單一 Lambda，**不用** Express（status §10.24） |
| 重試 Retry | 指數退避；Lambda 節流另以 full jitter 重試 6 次 |
| 錯誤處理 Catch | `Fail` 狀態＋`ExecutionsFailed` 告警＋觸發規則的 DLQ（取代 v0.1 的 `WorkflowFailed` 事件） |
| 日誌 Logging | ALL，**不含執行資料**；X-Ray |

### 2.4 EventBridge 與 Scheduler（ADR-026）

| 項目 Setting | 值 Value |
|---|---|
| 事件匯流排 Event bus | 自訂匯流排 `brewline-<env>`；S3 事件走預設匯流排 |
| 事件結構 Schema | `source=brewline.<module>`，`detail-type` 為事件名稱；detail 白名單、`event_id` 供下游去重 |
| 發布者 Publishers | bus 資源政策 Deny 白名單以外的 `PutEvents`（RSK-017） |
| 封存 Archive | **台北不提供 Archive and replay** → 規則把 `brewline.*` 寫入 `/aws/events/brewline-<env>`（Prod 30 天） |
| 目標 DLQ Target DLQ | 每個規則設定 SQS DLQ（**SSE-SQS**） |
| 排程時區 Scheduler timezone | Asia/Taipei；執行角色 `aws:SourceArn` 必須是**排程群組** ARN |

## 3. 資料 / Data

### 3.1 DynamoDB

| 項目 Setting | 值 Value |
|---|---|
| 容量模式 Capacity mode | On-demand，設定最大吞吐量上限 / with max throughput |
| 資源 Resource | CDK `TableV2`（＝`AWS::DynamoDB::GlobalTable`，單一 replica）；**不要改成 `Table`**（會取代＝資料遺失） |
| 加密 Encryption | KMS 客戶管理金鑰 / CMK（每帳號 1 把，`alias/brewline-<env>-data`） |
| PITR | **Dev、Prod 都開啟**（ADR-019），35 天 |
| 刪除保護 Deletion protection | Prod 開啟 |
| Streams | NEW_AND_OLD_IMAGES（A3a；不要改 view type） |
| GSI | 一次 PR 只加一個（CloudFormation 限制）；目前只有 `gsi1`（多用途）；新 GSI 回填期間 stack 已 `UPDATE_COMPLETE` |
| 名稱／ARN | SSM `/brewline/<env>/data/*`（不用 CloudFormation Export） |
| TTL 屬性 TTL attribute | `expires_at`（冪等紀錄、暫存資料） |

### 3.2 S3

| 項目 Setting | 值 Value |
|---|---|
| 公開存取封鎖 Block Public Access | 帳號層級全開 / Account-level, all on |
| 物件擁有權 Object ownership | Bucket owner enforced（停用 ACL） |
| 加密 Encryption | 資料湖、Athena 結果：SSE-KMS（資料層 CMK）＋Bucket Key（KMS 加密內容是 **bucket ARN**）；溯源頁、CloudTrail：SSE-S3（ADR-014） |
| 版本控制 Versioning | 資料湖開啟 |
| 傳輸 Transport | 非 TLS 由 **RCP `EnforceS3Tls`** 統一拒絕（不必每個 bucket policy 重寫）；lake／trace 另要求 TLS ≥ 1.2 |
| 加密標頭 Encryption headers | lake bucket policy：帶錯的 KMS 金鑰或非 `aws:kms` 一律 Deny（`Null`＋`StringNotEquals`，不用 `IfExists`） |
| 生命週期 Lifecycle | Prod raw 90 天轉 Glacier IR、730 天刪除；Dev raw 30 天；curated、analytics 730 天；quarantine 90 天；舊版本 30 天 |
| Object Lock | 僅 Security 帳號日誌桶，Governance 模式 1 年 |

### 3.3 Glue Data Catalog 與 Athena

| 項目 Setting | 值 Value |
|---|---|
| 資料庫 Databases | `brewline_raw`、`brewline_curated`、`brewline_analytics` |
| 定義 Definition | 由 CDK 定義（L1）；**不用 crawler**、不開 Lake Formation（ADR-032 D4） |
| 分區 Partitioning | Partition projection |
| Athena 工作群組 Workgroup | `brewline-<env>-analytics`：強制設定、結果 SSE-KMS、單次掃描上限 Prod 1 GB／Dev 100 MB、engine v3 |
| 查詢結果 Query results | 獨立 S3 前綴，7 天刪除 |

### 3.4 Data Firehose

| 項目 Setting | 值 Value |
|---|---|
| 用途 Use | **只用於訂單事件**（`OrderCreated`、`OrderStatusChanged`，ADR-032 D6）；其他來源由 Lambda 直接寫 raw |
| 來源 Source | DirectPut（EventBridge 規則，input transformer 結尾 `\n`） |
| 目的地 Destination | `raw/events/dt=YYYY-MM-DD/`（UTC）；錯誤 `raw/events-errors/` |
| 緩衝 Buffer | 5 MiB 或 300 秒 |
| 壓縮 Compression | GZIP；物件以資料層 CMK 加密；沒有資料處理 Lambda |

## 4. 通知 / Notification

### 4.1 SES

| 項目 Setting | 值 Value |
|---|---|
| 網域驗證 Domain | `brewline-demo.click`（Dev：`dev.` 子網域委派）；Easy DKIM 2048、MAIL FROM `mail.<網域>`、DMARC `p=quarantine; adkim=s; aspf=r` |
| 沙盒 Sandbox | 維持沙盒，只寄給已驗證地址（手動驗證、不進 repo） |
| 退信處理 Bounce handling | Configuration set：bounce／complaint／reject 等 → `ops-alerts`；抑制清單 |
| 寄送 Sending | 只寄建立、確認、出貨、取消；`example.com` 等保留網域不寄；日誌不記錄收件地址 |

### 4.2 SNS

| 主題 Topic | 用途 Purpose | 訂閱 Subscription |
|---|---|---|
| `brewline-<env>-ops-alerts`（Dev、Prod 各一） | 維運告警（全部告警的 ALARM＋OK）、StockLow、資料品質、EDI 失敗、SES 事件 | Email（**手動** CLI 訂閱，不進 IaC）；CMK 加密、只允許本帳號 CloudWatch／EventBridge 發布 |
| `brewline-security-findings`（Security 帳號，ap-east-2、us-east-1 各一） | GuardDuty 嚴重度 ≥ 7、CSPM FAILED CRITICAL／HIGH `NEW` | Email（手動訂閱）；**不用 SSE**、拒絕非服務主體發布；**沒有自動處置 Lambda**（P3 決定 2） |

- v0.1 的 `brewline-billing-alerts` 不建：預算通知與成本異常摘要直接寄 Email（status §5）。

## 5. 安全與治理服務 / Security & Governance Services

| 服務 Service | 設定 Configuration |
|---|---|
| IAM Identity Center | 單一區域 ap-east-2（ADR-013）。權限集：`Admin`（1 h）、`ReadOnly`（ViewOnlyAccess＋SecurityAudit，4 h）、`BillingViewer`（只有管理帳號）、`Developer`（只有 Dev，status §3） |
| Organizations | OU：Security、Workloads › Prod、Workloads › Dev；SCP、RCP（見 [10](10-security.md) §4.2）；**沒有 Tag Policy** |
| KMS | 每個工作負載帳號 1 把 CMK（資料層），年度自動輪替；前兩次輪替各 +USD 1／月，每把上限 USD 3／月 |
| SSM Parameter Store | SecureString（standard tier）存放第三方 API key 與模擬器密碼（CMK） |
| CloudTrail | 組織 trail（管理帳號，多區域）、管理事件讀寫、日誌檔驗證、寫入 Security 帳號 S3（SSE-S3、Object Lock GOVERNANCE 365 天） |
| GuardDuty | Security 帳號委派（ap-east-2、us-east-1）；基礎偵測＋S3 Protection（只開台北）；不開 Runtime／EKS／RDS／Malware；嚴重度 ≥ 7 → Email（P3a） |
| Security Hub CSPM | 本機組態（ADR-015）；**只有 Prod 開 FSBP v1.0.0**、`AutoEnableControls`；Security 為委派管理員、不開任何標準；FAILED CRITICAL／HIGH → Email（P3a） |
| AWS Config | Prod 連續記錄 **59** 種（FSBP 需要的類型，`Config.1` 把關）；Dev 每日記錄 8 種；Security、管理帳號不開。台北**無法記錄** IAM 與 ApiGatewayV2（status §2、§8） |
| IAM Access Analyzer | 組織層級外部存取分析器，委派 Security、只在台北；封存規則：Identity Center SAML 角色、4 個 GitHub OIDC 角色（status §10.28） |
| Macie | **不啟用**：台北不提供（RSK-013；個資只在 DynamoDB，聯絡人欄位層級加密） |
| AWS Budgets | 見 [11 成本治理](11-cost-governance.md) |

## 6. 可觀測性 / Observability

| 服務 Service | 設定 Configuration |
|---|---|
| CloudWatch Logs | 保留 30 天（Prod）、7 天（Dev）；JSON 結構化日誌 |
| CloudWatch Metrics | AWS 服務指標；**不建自訂指標**（ADR-030 D9：預期沒達成就丟錯 → `Errors`／DLQ 告警） |
| CloudWatch Alarms | 每環境 **≤ 14**（DLQ、工作流程、模擬器、Streams、API 5xx），全部 ALARM＋OK → `ops-alerts`；免費 10 個是全組織共用（status §5） |
| CloudWatch Dashboards | 每環境 1 個 `brewline-<env>-overview`（≤ 40 個指標；免費 3 個全組織共用、每個 ≤ 50 個指標，status §10.29） |
| X-Ray | Lambda、Step Functions Active tracing（預設取樣規則） |
