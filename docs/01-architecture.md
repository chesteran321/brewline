# 01 架構設計書 / Architecture Design

> 相關文件 Related：[00 總覽](00-overview.md)｜[02 部署](02-deployment.md)｜[10 資安](10-security.md)｜[11 成本](11-cost-governance.md)
>
> **v0.2（2026-12-21）**：依 [landing-zone-status](landing-zone-status.md) §12 套用實際建置（P3 決定 7）。實際值與細節以 status 為準。
> v0.2 applies the as-built changes listed in status §12; status remains authoritative.

---

## 1. 設計原則 / Design Principles

| 編號 ID | 原則 Principle | 說明 Rationale |
|---|---|---|
| P-01 | Serverless 優先 / Serverless first | 閒置成本趨近 0，符合 C-01 預算與 C-05 單人維運 / Near-zero idle cost |
| P-02 | 預設安全 / Secure by default | 加密、最小權限、私有儲存為預設值，而非選配 / Encryption, least privilege, private storage by default |
| P-03 | 成本即防護欄 / Cost as a guardrail | 成本控制以 SCP 與自動化強制，而非事後檢討 / Enforced via SCP and automation |
| P-04 | 一切皆程式碼 / Everything as code | 所有資源以 IaC 建立，禁止主控台手動變更 / All resources via IaC。**例外**：Landing Zone 步驟 5–12 為學習目的以主控台／CLI 建置（ADR-017）；P3 起 OIDC 與 Security 帳號偵測資源改由 `infra/landing-zone` 管理（ADR-033） |
| P-05 | 事件驅動解耦 / Event-driven decoupling | 模組透過 EventBridge 溝通，不直接互相呼叫 / Modules talk via events |
| P-06 | 需要時才開 / On-demand expensive resources | 昂貴資源只在演練期間建立，結束即銷毀 / Ephemeral for drills only |

## 2. 系統情境圖 / System Context

```mermaid
flowchart LR
    Cafe["Café customer"] --> BL["BrewLine platform"]
    Consumer["Consumer (QR scan)"] --> BL
    Staff["Internal staff"] --> BL
    BL --> IMF["IMF PCPS coffee prices"]
    BL --> OM["Open-Meteo ERA5 weather"]
    BL --> GOV["data.gov.tw (CBC FX 7232)"]
    Dev["Developer (GitHub)"] --> BL
```

- 外部資料來源依 docs/12 §1：IMF PCPS 取代 FRED（條款禁止儲存）、ECB 不做（沒有 TWD）、aisstream 不採用（ADR-032 D2，船舶位置一律來自模擬器）；IMF 在 Prod 等書面確認前不啟用。港口座標（World Port Index）、UN/LOCODE、GeoNames 代表點是一次性種子，不是執行時呼叫。
  External sources per docs/12 §1 (IMF replaces FRED; no ECB; aisstream not adopted — vessel positions are simulated).

## 3. 帳號結構 / Account Structure (Landing Zone)

```mermaid
flowchart TB
    subgraph ORG["AWS Organization"]
        MGMT["Management account<br/>Billing, Organizations, SCP, Budgets"]
        subgraph SECOU["OU: Security"]
            SEC["Security account<br/>Log archive, GuardDuty / CSPM / Access Analyzer admin,<br/>finding notifications"]
        end
        subgraph WLOU["OU: Workloads"]
            subgraph PRODOU["OU: Prod"]
                PROD["Workload-Prod"]
            end
            subgraph DEVOU["OU: Dev"]
                DEV["Workload-Dev"]
            end
        end
    end
    MGMT -- "SCP / RCP" --> SECOU
    MGMT -- "SCP / RCP" --> WLOU
    PROD -- "CloudTrail logs" --> SEC
    DEV -- "CloudTrail logs" --> SEC
```

| 帳號 Account | 用途 Purpose | 不允許 Not allowed |
|---|---|---|
| Management | 帳單、Organizations、SCP、Budgets、Identity Center | 任何工作負載 / Any workload |
| Security | 日誌封存（CloudTrail、Config）、GuardDuty／Security Hub CSPM／Access Analyzer 委派管理員、發現通知（P3a）/ Log archive, delegated admin, finding notifications | 應用程式資源 / App resources |
| Workload-Prod | 正式環境；DR 演練（`env=drill`，ap-northeast-1，暫時放寬 SCP）/ Production; DR drills | 手動變更（Config recorder、CSPM 設定為 ADR-017 例外）/ Manual changes |
| Workload-Dev | 開發與測試 / Dev & test | 正式資料 / Production data |

- Workloads 下再分 **Prod、Dev 子 OU**（v0.1 沒有）：SCP 可先掛 Dev OU 試套用，`scp-budget-lockdown` 可分別鎖 Dev 與 Prod（status §1）。
  Workloads has Prod and Dev child OUs so SCPs can be trialled on Dev and budget lockdown applied per environment.

## 4. 邏輯架構圖 / Logical Architecture (Workload-Prod)

```mermaid
flowchart TB
    Consumer["Consumer (QR scan)"] --> CF["CloudFront + WAF<br/>(flat-rate Free plan)"]
    CF --> S3T["S3 trace pages<br/>(OAC, white-listed JSON)"]
    Cafe["Café / Staff / Simulator"] --> APIGW["API Gateway HTTP API<br/>(JWT + scope, throttling)"]
    COG["Cognito user pool"] -.-> APIGW
    APIGW --> LFN["Lambda functions"]
    LFN --> DDB["DynamoDB<br/>(single table)"]
    DDB -- "Streams" --> PUB["Stream publisher Lambda"]
    PUB --> EB["EventBridge bus"]
    EB --> SFN["Step Functions<br/>order timeout"]
    EB --> NTF["Notifier Lambda"] --> SES["SES email"]
    EB --> PROJ["Trace projector"] --> S3T
    EB --> FH["Data Firehose"] --> LAKE["S3 data lake"]
    SCHED["EventBridge Scheduler"] --> ING["Procurement ingest Lambda"] --> LAKE
    SCHED --> SIM["Simulator Lambda"] --> APIGW
    SIM --> LAKE
    LAKE -- "S3 events" --> DET["Voyage detector / EDI parser"] --> DDB
    LAKE -- "S3 events" --> CUR["Step Functions curate<br/>(Athena UNLOAD)"] --> LAKE
    LAKE --> GLUE["Glue Data Catalog"] --> ATH["Athena"]
    SCHED --> AN["Analytics Lambda"] --> LAKE
```

- **API 不經 CloudFront／WAF**（ADR-020）：HTTP API 無法直接掛 WAF、execute-api 可被繞過 → 以 JWT＋scope、stage 限流、保留併發、DynamoDB 上限、Budget Actions 分層控制。CloudFront＋WAF（Free 方案）只用於公開溯源頁（ADR-031 D2–D4）。
  The API is not behind CloudFront/WAF (ADR-020); CloudFront + WAF serve only the public trace pages.
- 模擬器一律走公開 API（ADR-011），只對 lake 寫位置檔與 EDI 檔。Bedrock（docs/08）延到 P4 之後。
  The simulator uses the public API; Bedrock is deferred.

### 4.1 分層說明 / Layer Description

| 層 Layer | 服務 Services | 職責 Responsibility |
|---|---|---|
| 邊緣 Edge | CloudFront、WAF（Free 方案）、Shield Standard | 公開溯源頁的 TLS、快取、速率限制、DDoS 防護（API 不經 CloudFront，ADR-020） |
| 身分 Identity | Cognito | 咖啡廳與內部人員登入、租戶識別 |
| API | API Gateway HTTP API | 路由、JWT＋scope 驗證、stage／路由限流 |
| 運算 Compute | Lambda | 業務邏輯 |
| 編排 Orchestration | Step Functions、EventBridge | 訂單逾時取消、資料 curate、模組間事件（狀態流轉由 staff API 推進，ADR-027） |
| 資料 Data | DynamoDB、S3、Glue、Athena | 交易資料、資料湖、分析查詢 |
| 收集 Ingestion | EventBridge Scheduler、Lambda、Firehose、S3 事件 | 外部公開資料、模擬位置與 EDI 檔、訂單事件匯入 |
| 通知 Notification | SES、SNS | 客戶信件、維運告警（每環境 `ops-alerts`）、Security 帳號發現通知 |

## 5. 資料流圖 / Data Flow

```mermaid
flowchart LR
    subgraph HOT["Hot path (transactional)"]
        API["API request"] --> L1["Lambda"] --> D["DynamoDB"]
        D -- "DynamoDB Streams" --> L2["Stream publisher Lambda"] --> E["EventBridge"]
    end
    subgraph COLD["Cold path (analytical)"]
        E --> F["Firehose"] --> R["S3 raw zone"]
        X["External APIs"] --> IL["Ingestion Lambda"] --> R
        R -- "S3 event" --> W["Step Functions + Athena UNLOAD<br/>(DQ, quarantine)"] --> C["S3 curated zone (Parquet snapshots)"]
        C --> AN["Analytics Lambda"] --> J["analytics/serving JSON"]
        C --> A["Athena"]
    end
```

- 台北沒有 EventBridge Pipes，Streams → EventBridge 由 Lambda 發布（ADR-026）；raw → curated 用 Athena UNLOAD 快照，不用 pyarrow（ADR-032 D3）。
  No Pipes in Taipei, so a Lambda publishes stream records (ADR-026); curation uses Athena UNLOAD snapshots (ADR-032 D3).

資料湖分區 / Data lake zones（status §10.21）：

| 區 Zone | 內容 Content | 格式 Format | 保留 Retention |
|---|---|---|---|
| raw | 正規化 JSONL、事件、位置檔 / Normalised JSONL, events, positions | JSON（gzip） | Prod 90 天轉 Glacier IR、730 天刪除；Dev 30 天刪除 |
| curated | 清洗、去重後資料 / Cleaned, deduplicated | Parquet，`snapshot=<dt>` 分區 | 730 天 |
| analytics | 彙總結果、預先計算 JSON / Aggregates, serving JSON | Parquet、JSON | 730 天 |
| quarantine | 未通過資料品質的原檔 / Files that failed DQ | 原格式 | 90 天 |

## 6. 關鍵流程時序圖：下單 / Key Sequence: Place Order

```mermaid
sequenceDiagram
    participant C as Café
    participant API as API Gateway
    participant L as Order Lambda
    participant T as Tenant role (STS)
    participant D as DynamoDB
    participant P as Stream publisher
    participant EB as EventBridge
    participant SF as Step Functions
    participant N as Notifier
    C->>API: POST /orders (JWT, Idempotency-Key)
    API->>API: validate JWT + scope, throttle
    API->>L: invoke
    L->>T: AssumeRole (session tag tenant_id)
    L->>D: TransactWriteItems (idempotency + order + stock)
    D-->>L: success
    L-->>C: 201 Created
    D->>P: Streams (INSERT)
    P->>EB: OrderCreated
    EB->>N: send confirmation (SES)
    EB->>SF: start timeout workflow (wait 48 h)
    SF->>D: still CREATED → CANCELLED, release stock
```

- 確認、排烘、出貨等狀態由 staff／模擬烘焙廠呼叫 staff API 推進（ADR-027）；Step Functions 只負責逾時取消（ADR-028）。訂單函數本身沒有 DynamoDB 權限，只能扮演租戶角色（ADR-024）。
  Status changes come from the staff API (ADR-027); Step Functions only handles the timeout (ADR-028).

## 7. 非功能需求 / Non-Functional Requirements

| 編號 ID | 類別 Category | 需求 Requirement | 目標 Target |
|---|---|---|---|
| NFR-001 | 可用性 Availability | 訂貨 API 月可用性 / Ordering API monthly availability | ≥ 99.5% |
| NFR-002 | 效能 Performance | 訂貨 API p95 延遲（暖啟動）/ p95 latency (warm) | < 500 ms |
| NFR-003 | 效能 Performance | 溯源頁首次載入 / Traceability page first load | < 2 s（4G） |
| NFR-004 | 復原 Recovery | DynamoDB RPO | ≤ 5 分鐘 / 5 min（PITR） |
| NFR-005 | 復原 Recovery | 單區 RTO / Single-region RTO | ≤ 4 小時 / 4 h（IaC 重建 / IaC redeploy） |
| NFR-006 | 安全 Security | 靜態與傳輸中資料全加密 / Encryption at rest and in transit | 100% |
| NFR-007 | 安全 Security | Security Hub FSBP 合規分數 / FSBP score | ≥ 90%（實際 100%，2026-11-20；控制項更新時以 Config.1 等持續把關，status §9） |
| NFR-008 | 成本 Cost | 年度總成本 / Annual total cost | ≤ USD 300 |
| NFR-009 | 營運 Operability | 所有資源由 IaC 建立 / IaC coverage | 工作負載 100%；Landing Zone 依 ADR-017 例外（P3 起 OIDC 與偵測資源 IaC 化） |
| NFR-010 | 可觀測性 Observability | 關鍵流程具分散式追蹤 / Distributed tracing on key flows | 100% |
| NFR-011 | 擴展性 Scalability | 不改架構可承受 100 倍流量 / 100× traffic without redesign | 設計審查驗證 / Design review |

可用性 99.5% 是刻意的取捨：單區部署（ap-east-2）、無多區主動備援，以符合預算。詳見 [ADR-004](14-adr-and-risks.md)。
99.5% is a deliberate trade-off (single region, no active-active) to fit the budget. See ADR-004.

## 8. 區域策略 / Region Strategy

| 用途 Use | 區域 Region | 理由 Reason |
|---|---|---|
| 主要工作負載 Primary workload | **ap-east-2（Taipei）** | 28 項服務 27 項可用（Macie 除外）、最接近使用者 / 27 of 28 services available |
| 全域服務 Global services | us-east-1 | CloudFront 憑證與 web ACL、帳單 / ACM and WAF for CloudFront, billing |
| DR 演練 DR drill | **ap-northeast-1（Tokyo）** | 平時被 `scp-region-restrict` 拒絕，演練前暫時加入允許清單、演練後移除 / Denied except during drills |

區域決策見 [ADR-009](14-adr-and-risks.md)（Accepted）。台北的服務限制（Macie、CloudShell、Pipes、Config 不記錄 IAM 與 ApiGatewayV2 等）見 status §2。
See ADR-009 (Accepted); Taipei service gaps are listed in status §2.

## 9. 技術選型 / Technology Stack

| 項目 Item | 選擇 Choice |
|---|---|
| IaC | AWS CDK（TypeScript） |
| Lambda 語言 Runtime | TypeScript，Node.js 24（`nodejs24.x`）、arm64（ADR-023）；資料處理以 Athena SQL 完成 |
| CI/CD | GitHub Actions + OIDC |
| IaC 安全檢查 IaC scanning | cdk-nag v3＋自訂 Aspect（標籤、資料保護、Lambda、API）；checkov 評估後不導入（status §10.32） |
| 前端 Frontend | 公開溯源頁（S3 + CloudFront，中英文，純 JavaScript）；訂貨平台前端（客戶、內部人員）在 DR 演練之後、AI 推薦之前（ADR-034） |
| API 規格 API spec | OpenAPI 3.1；物流事件參照 DCSA Track & Trace |
| 可觀測性 Observability | CloudWatch（每環境總覽儀表板、DLQ／工作流程告警、API 5xx 告警）、X-Ray、Lambda Powertools（status §10.29） |

## 10. 擴展路徑 / Scale-out Path（NFR-011）

| 觸發條件 Trigger | 調整 Change |
|---|---|
| 請求量超過 CloudFront Free 方案 / Exceeds Free plan | 升級 Pro 方案 / Upgrade to Pro plan |
| API 需要 WAF | 前端上線時改走 CloudFront＋WAF、評估關閉 execute-api 預設端點（RSK-014） |
| Lambda 冷啟動影響 p95 | Provisioned concurrency（僅尖峰時段） |
| Athena 查詢成本上升 | 預先彙總、CTAS、分區修剪 / Pre-aggregation, partition pruning |
| 需多區高可用 | DynamoDB Global Tables + Route 53 容錯移轉 |
| 長時間運算 | 改用 ECS Fargate / Move to Fargate |
