# 11 成本治理 / Cost Governance

> 相關文件 Related：[01 架構](01-architecture.md)｜[10 資安](10-security.md)｜[13 維運](13-operations.md)
>
> **v0.2（2026-12-21）**：依 [landing-zone-status](landing-zone-status.md) §5、§12 套用實際設定。金額與門檻以 status 為準。

---

## 1. 預算目標 / Budget Targets

| 項目 Item | 金額 Amount |
|---|---|
| 年度上限 Annual cap | USD 300 |
| 基線年度預估 Baseline annual estimate | USD 150–240 |
| 演練與緩衝 Drills & buffer | USD 60–150 |
| 月度預算 Monthly budget（全組織 org-wide） | USD 25 |

## 2. 年度成本估算 / Annual Cost Estimate

| 類別 Category | 項目 Items | 估算 Estimate (USD/yr) |
|---|---|---|
| 網域與 DNS Domain & DNS | 網域註冊 / Domain registration | 15–20 |
| 邊緣 Edge | CloudFront + WAF + DDoS（固定費率 Free 方案） | 0 |
| 應用 Application | Lambda、API Gateway、DynamoDB、Step Functions、EventBridge、SES | 20–40 |
| 資料 Data | S3、Athena、Firehose、Glue Catalog | 15–30 |
| 收集 Ingestion | 外部公開資料排程、模擬器（aisstream 不採用） | 0–5 |
| 偵測與合規 Detection & compliance | GuardDuty、Security Hub CSPM、Config | **實測約 64**（GuardDuty 9、CSPM Prod 25、Config Prod 12＋Dev 18；ADR-008，2026-12-03）；2026-12-23 依 12 月步調重估約 85（Config Dev 34、Prod 20；status §10.32） |
| 稽核與加密 Audit & encryption | CloudTrail 儲存（SSE-S3）、KMS（2 把 CMK，每把約 USD 12／年；前兩次輪替各 +USD 1／月，上限 USD 3／月） | 20–40 |
| 備份 Backup | DynamoDB PITR | 1–5 |
| 可觀測性 Observability | CloudWatch Logs、X-Ray、告警（組織 28 個，免費 10 個以外每個 USD 0.10／月 ≈ 22）、儀表板 2 個（免費 3 個以內） | 25–35 |
| AI（選配 optional） | Bedrock | 0–36 |
| 成本工具 Cost tools | Budgets、Anomaly Detection、Data Exports | 0–5 |
| **合計 Total** | | **約 160–280**（2026-12 更新；不含 AI 約 160–244） |

偵測與合規服務的估算最不確定，已在 30 天試用期內實測（§7，ADR-008）。各帳號、各服務的實際費用以 Cost Explorer 依 `USAGE_TYPE` 拆開看（免費用量也計入 UsageQuantity，status §9）。
Detection/compliance costs were measured during the trials (§7, ADR-008).

## 3. 三道防線 / Three Lines of Defense

```mermaid
flowchart LR
    subgraph L1["Line 1: Prevent"]
        P1["SCP deny expensive services"]
        P2["Throttling and concurrency caps"]
        P3["Athena scan limits"]
        P4["Log retention and lifecycle"]
    end
    subgraph L2["Line 2: Detect"]
        D1["Budgets (actual + forecast)"]
        D2["Cost Anomaly Detection"]
        D3["Monthly review (Cost Explorer)"]
    end
    subgraph L3["Line 3: Respond"]
        R1["Budget notifications (email)"]
        R2["Dev 100% actual: lock Dev OU (auto)"]
        R3["Prod 120% actual: lock Prod OU (manual approval)"]
    end
    L1 --> L2 --> L3
```

### 3.1 第一道：預防 / Line 1: Prevent

| 編號 ID | 控制 Control | 實作 Implementation |
|---|---|---|
| COST-001 | 禁止高成本服務 / Deny expensive services | SCP `scp-deny-expensive`（見 [10](10-security.md)） |
| COST-002 | 限制區域 / Restrict regions | SCP `scp-region-restrict` |
| COST-003 | API 限流 / API throttling | API Gateway 預設與路由限流 |
| COST-004 | Lambda 保留併發上限 / Concurrency caps | 每個函數設定 reserved concurrency |
| COST-005 | DynamoDB 最大吞吐量 / Max throughput | On-demand max read/write |
| COST-006 | Athena 掃描上限 / Scan cap | Workgroup 單次 Prod 1 GB、Dev 100 MB（強制設定） |
| COST-007 | 日誌保留 / Log retention | Prod 30 天、Dev 7 天，禁止「永不過期」 |
| COST-008 | S3 生命週期 / Lifecycle | Prod raw 90 天轉 Glacier IR、730 天刪除；Dev raw 30 天；curated／analytics 730 天；Athena 結果 7 天 |
| COST-009 | 演練資源清除 / Drill cleanup | **不用** `ttl` 標籤與清除 Lambda：演練收尾盤點東京資源到 0、還原 SCP、隔天看 Cost Explorer（RB-DR-01） |
| COST-010 | Bedrock 配額 / Bedrock quota | 應用層計數器 + SSM 旗標（見 [08](08-module-ai-recommendation.md)；AI 模組延到 P4 之後） |
| COST-011 | 架構避開常駐計費 / Avoid always-on charges | 無 NAT、無 ALB、無常駐 EC2、Lambda 不放 VPC；Dev、Prod 在 ap-east-2 與 us-east-1 都沒有 VPC（status §9） |
| COST-012 | 告警數量上限 / Alarm budget | 免費 10 個是**全組織共用** → 每環境 ≤ 14、告警費 ≤ USD 2／月；新增告警前先評估（ADR-030 D9）；驗證腳本檢查上限 |
| COST-013 | 儀表板上限 / Dashboard budget | 免費 3 個全組織共用、每個 ≤ 50 個指標 → 每環境 1 個、≤ 40 個指標（status §10.29） |

### 3.2 第二道：偵測 / Line 2: Detect

| 編號 ID | 控制 Control | 設定 Configuration |
|---|---|---|
| COST-019 | 年度上限預算 / Annual cap budget | `brewline-annual-cap` USD 300／年；實際 50%、80%；預測 100% |
| COST-020 | 組織月預算 / Org monthly budget | `brewline-monthly` USD 25；實際 85%、100%；預測 100%（範本預設） |
| COST-021 | 每帳號月預算 / Per-account budgets | Prod USD 15、**Dev USD 10**（2026-11-20，原 5）、Security USD 5；實際 80%、100%，預測 100%。新帳號在主控台選不到 Linked account → **以 CLI 建立** |
| COST-022 | 服務別預算 / Per-service budgets | **未建立**：以月度檢視取代（安全服務已在 ADR-008 實測） |
| COST-023 | 成本異常偵測 / Anomaly detection | AWS 服務監控器，**每日摘要** Email，門檻 USD 2 |
| COST-024 | 成本分配標籤 / Cost allocation tags | 資源標籤由 synth 時強制；Billing 端**已啟用 `project`、`env`、`module`（2026-12-21）**，只對啟用之後的費用生效（不回溯）；`owner`、`data-class` 不啟用 |
| COST-025 | CUR 2.0 匯出 / Data Exports | **未建立**（§4） |

- 2026-09-30 之後新增的預算收件人**必須驗證 Email** 才收得到通知；驗證狀態只能在主控台預算詳細頁查看（5 個預算 2026-11-20 皆 Verified）。
  Budget recipients added after 2026-09-30 must verify their email.
- 預測：新帳號 `get-cost-forecast` 回 `DataUnavailableException`；固定費用月初入帳、部署日 Config 尖峰，不能線性推估。

### 3.3 第三道：自動回應 / Line 3: Respond（Budget Actions）

| 預算 Budget | 門檻 Threshold | 動作 Action | 範圍 Scope | 核准 Approval |
|---|---|---|---|---|
| `brewline-dev-monthly` | 實際 100% | 掛載 `scp-budget-lockdown` | Workloads › Dev OU | 自動 Auto |
| `brewline-prod-monthly` | 實際 120% | 掛載 `scp-budget-lockdown` | Workloads › Prod OU | 手動核准 Manual |

- 執行角色 `brewline-budget-actions-role`（管理帳號）只能把 `p-mljh1epv` 掛到或移出 Dev、Prod OU。
- 鎖定時 CDK／GitHub Actions 部署全部失敗，模擬器因 `cognito-idp:AdminInitiateAuth` 被拒而停止；SSO Admin 豁免，可以清理資源。
- v0.1 的「80% 通知動作」由預算通知取代；「100% 預測 → 暫停模擬器（SSM 旗標）」改為鎖定 SCP 擋登入＋手動 SSM 開關（ADR-030 D7）。
- **「下個預算週期自動解除」尚未實測**：解除方式是在 Budget Action 頁「還原」或管理帳號手動分離 SCP（docs/13 RB-COST-01）。
  Whether the lockdown resets at the next period is untested; revert manually.

## 4. 成本儀表板 / Cost Dashboard

> **尚未建立**（CUR 2.0 匯出與以下視圖）。目前以 Cost Explorer（依 `USAGE_TYPE`、帳號拆開）與月度檢視取代；P4 之後再評估。
> Not built yet; Cost Explorer and the monthly review are used instead.

以 CUR 2.0 資料建立 Athena 視圖，呈現於內部儀表板：

| 視圖 View | 內容 Content |
|---|---|
| `cost_by_service_month` | 每月各服務成本 |
| `cost_by_module_month` | 依 `module` 標籤分攤 |
| `cost_by_env_month` | Dev 與 Prod 比較 |
| `free_tier_burn` | Lambda GB-秒、DynamoDB 請求數相對永久免費額度 |
| `cost_per_order` | 單位經濟：每筆訂單平均基礎設施成本 / Unit cost per order |

`cost_per_order` 是面試時展示 FinOps 思維的關鍵指標。

## 5. 月度檢視 / Monthly Review

每月 5 日前完成，紀錄於 `docs/cost-reviews/YYYY-MM.md`：

- [ ] 本月實際 vs 預算、累計 vs 年度上限
- [ ] 前 5 大成本服務與變化原因
- [ ] 異常偵測事件與處理
- [ ] 免費額度使用率
- [ ] 下月預計演練與預算
- [ ] 是否需要調整安全服務範圍

## 6. 演練預算 / Drill Budget

| 演練 Drill | 頻率 Frequency | 預估 Estimate |
|---|---|---|
| DR 跨區重建 / Cross-region rebuild | 每半年 Twice a year | USD 5–15 / 次 |
| 負載測試 Load test | 每季 Quarterly | USD 2–10 / 次 |
| 安全事件演練 Security drill | 每季 Quarterly | 約 0 |

## 7. 試用期決策點 / Trial Period Decision Point

**已完成（2026-12-03，ADR-008 Accepted）**：

1. GuardDuty 實測每年約 USD 9（管理帳號 EBS Malware 例外費用 0）；CSPM Prod 約 25；Config Prod 約 12、Dev 約 18 → 合計約 **USD 64**，低於門檻 USD 90，範圍不縮減。
2. 試用期檢查時發現 Security 帳號的 CSPM 標準其實沒有停用（被 `scp-baseline` 擋下、沒有讀回）→ 暫時放寬 SCP 停用並還原（status §9）。教訓：停用類操作完成後一定讀回。
3. Dev Config 維持每日記錄，2027-01-05 月度檢視時依 12 月實際費用再評估（ADR-008 E2）。

Done 2026-12-03: about USD 64/yr for detection and compliance, below the USD 90 threshold, so the scope stays.
