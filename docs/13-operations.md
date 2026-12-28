# 13 維運手冊 / Operations Runbook

> 相關文件 Related：[01 架構](01-architecture.md)｜[10 資安](10-security.md)｜[11 成本](11-cost-governance.md)
>
> **版本 Version**：v0.2（2026-12-21）。依實際建置更新（[status](landing-zone-status.md) §4、§5、§7–§9、§10.27–§10.29；ADR-033）。v0.1 的告警清單 OPS-A01–A10 大多沒有照原樣建立，見 §2 對照。

---

## 1. 服務水準目標 / Service Level Objectives

| SLO | 指標 SLI | 目標 Target | 錯誤預算 Error budget（30 天） | 量測方式 How measured |
|---|---|---|---|---|
| 訂貨 API 可用性 / Ordering availability | 非 5xx 回應比例 | 99.5% | 約 3.6 小時 | 儀表板 API `5xx`／`Count`；任何 5xx 都會觸發 `api-5xx` 告警（§2） |
| 訂貨 API 延遲 / Ordering latency | p95 | < 500 ms | — | 儀表板 `Latency`（p90）；不建告警（ADR-033 決定 4） |
| 資料擷取新鮮度 / Ingestion freshness | 採購來源資料日期 | 每日來源 ≤ 10 天、IMF 每月 ≥ 本月 − 3 | — | `DataStale` 事件（[12](12-data-governance.md) §6） |
| EDI 處理 / EDI processing | 每個檔案都有結果 | 100% | 0 筆遺失 | 檔案進 `edi/archive/` 或 `edi/quarantine/`（標記 `EDIFILE#`）；系統錯誤進 `shipment-dlq`＋告警 |

- v0.1 的「每月 ≤ 29 次 AIS 失敗」刪除：AIS 不採用（ADR-032 D2）。
- 單人維運，SLO 是設計目標；每月檢視時依儀表板人工計算（§6），沒有自動的 SLO 告警。

## 2. 告警與通知 / Alarms and Notifications

### 2.1 CloudWatch 告警（每環境 14 個，ADR-030 D9）

全部由 `notifyAlarms()` 把 ALARM 與 OK 送到 `brewline-<env>-ops-alerts`（ADR-029）。名稱前綴 `brewline-<env>-`。

| 告警 Alarm | 條件 Condition | 處置 Runbook |
|---|---|---|
| `api-5xx` | HTTP API `5xx` Sum ≥ 1／5 分鐘（`notBreaching`，P3b） | RB-OPS-01 |
| `events-stream-iterator-age` | Streams 發布函數 `IteratorAge` 最大值超過 5 分鐘 | RB-OPS-02 |
| `events-stream-dlq-not-empty`、`events-rule-dlq-not-empty` | DLQ ≥ 1 | RB-OPS-02 |
| `order-lifecycle-failed` | 逾時工作流程執行失敗 ≥ 1 | RB-OPS-02 |
| `order-timeout-dlq-not-empty`、`replenish-dlq-not-empty`、`notify-dlq-not-empty` | DLQ ≥ 1 | RB-OPS-02 |
| `simulator-run-errors` | 模擬器（咖啡廳＋烘焙廠）函數錯誤 ≥ 1 | RB-OPS-04 |
| `simulator-dlq-not-empty`、`trace-projector-dlq-not-empty`、`lake-dlq-not-empty`、`shipment-dlq-not-empty`、`procurement-dlq-not-empty` | DLQ ≥ 1 | RB-OPS-02 |

- 精確定義以 `infra/app/lib/constructs/overview-dashboard.ts` 的 `OVERVIEW_ALARMS` 與各 stack 為準；`verify-ops-stack.sh` 檢查每環境 ≤ 14、儀表板與實際告警一致。
- **告警是「狀態」**：在 ALARM 期間，同一個告警的新失敗不會再通知。所以每個失敗領域各有一個 DLQ 告警，不合併（status §10.20）。
- 免費額度 10 個是全組織共用；組織 28 個，約 USD 1.8／月（ADR-030 D9 再修訂）。新增告警前要先評估費用、修訂 ADR。

### 2.2 事件通知（每次都通知，不是告警）

| 來源 Source | 事件 Event | 目的地 | 處置 |
|---|---|---|---|
| 訂貨 | `StockLow` | `ops-alerts` | 一般為模擬烘焙廠 16 時補貨即可；連續出現再查 |
| 海運 | `EdiParseFailed` | `ops-alerts` | RB-OPS-02（quarantine 檔案） |
| 採購 | `DataQualityFailed`、`DataStale`、`GreenLotAging` | `ops-alerts` | RB-OPS-03 |
| Security 帳號 | GuardDuty 嚴重度 ≥ 7（台北、us-east-1）、CSPM `FAILED`＋CRITICAL／HIGH＋`NEW`（台北） | Security 帳號 SNS → Email | RB-SEC-01 |
| 管理帳號 | 預算門檻、Budget Actions、成本異常每日摘要（門檻 USD 2） | Email | RB-COST-01 |

### 2.3 v0.1 對照 / Mapping from v0.1

| v0.1 | 實際 |
|---|---|
| OPS-A01 API 5xx > 2% | `api-5xx`（任何 5xx 都通知；流量小，比例不穩定） |
| OPS-A02 p95、A03 Lambda 錯誤率、A04 節流 | **不建告警**，只放儀表板（ADR-033 決定 4；費用上限） |
| OPS-A05 DLQ、A06 Step Functions 失敗 | 每個 DLQ 與 `order-lifecycle-failed` 各一個告警；`procurement-curate` 失敗看儀表板與 `DataQualityFailed` |
| OPS-A07 擷取逾期 | `DataStale` 事件 |
| OPS-A08 預算 80% | AWS Budgets Email（[11](11-cost-governance.md)） |
| OPS-A09 GuardDuty High、A10 Security Hub 分數 | Security 帳號事件通知（§2.2）；分數每週人工看（§6） |

## 3. 儀表板 / Dashboard

每環境一個 `brewline-<env>-overview`（api stack，P3b；37 個指標，上限 40 以留在免費額度內）：

| 區塊 Section | 內容 Widgets |
|---|---|
| 告警 Alarms | 14 個告警的狀態 |
| API | `Count`、`4xx`、`5xx`、`Latency` p90 |
| 運算 Compute | 帳號合計 Lambda `Invocations`、`Errors`、`Throttles`、`ConcurrentExecutions` |
| 佇列 DLQ | 10 個 DLQ 的可見訊息數 |
| 流程 Workflow | `order-lifecycle`、`procurement-curate` 的 `ExecutionsFailed` |
| 資料 Data | DynamoDB 讀寫 throttle、Streams `IteratorAge` |

- v0.1 的「業務」區塊（每日訂單數、`cost_per_order`）與「各來源最後擷取時間」沒有做：沒有自訂指標（ADR-030 D9）；訂單數用 Athena 查 `brewline_raw.order_events`。

## 4. 處置手冊 / Runbooks

> 所有 CLI：先 `aws sts get-caller-identity` 確認帳號，台北資源加 `--region ap-east-2`。

### RB-OPS-01 API 錯誤或延遲 / API errors or latency

1. 開啟 `brewline-<env>-overview`：判斷是單一時段還是持續；看 `Errors`、`Throttles`、DynamoDB throttle 是否同時上升。
2. 以 X-Ray（所有函數都開）找出錯誤來源：Lambda、DynamoDB、STS（租戶角色）、KMS。
3. 若發生在部署後：沒有 canary／別名（延後，status §12），**以 revert PR 走 CI 部署前一版**；不手動改資源（會造成 drift）。
4. DynamoDB throttle 或保留併發用盡：評估是否為異常流量。HTTP API 沒有 WAF（ADR-020），可暫時降低 stage／路由限流（config → PR）。
5. 判斷是否與模擬器有關：暫停模擬器（RB-OPS-04 步驟 1）後觀察。
6. 事後在 status 記錄時間軸、原因、改善項目。

### RB-OPS-02 DLQ 或工作流程失敗 / DLQ or workflow failure

1. 讀取 DLQ 訊息（不要刪除），依錯誤類型分類：資料格式、下游暫時失敗、程式錯誤。
2. **EDI 檔案本身的錯誤不會進 DLQ**：解析失敗的檔案在 `edi/quarantine/`，並已發出 `EdiParseFailed`。模擬器注入的異常（Dev）確認已記錄即可，不重送；`shipment-dlq` 只收系統錯誤。
3. 下游暫時失敗：修復後以 SQS redrive 重送。EDI 要重新處理同一個檔，先由 Admin 刪除 `EDIFILE#<sha256>/META` 標記（status §13）。
4. 程式錯誤：開 issue、修正、PR、部署，再 redrive。
5. 告警回到 OK 要等 DLQ 清空；清空前同一個 DLQ 的新失敗不會再通知（§2.1）。

### RB-OPS-03 資料擷取逾期或品質失敗 / Ingestion stale or data-quality failure

1. 看事件內容：`DataStale`（資料日期太舊）或 `DataQualityFailed`（快照被隔離到 `quarantine/`）。
2. 檢查 Scheduler 執行紀錄、擷取函數日誌、`procurement-curate` 執行歷程（成功看最後狀態是 `SnapshotWritten`，`Quarantined` 也是 `SUCCEEDED`）。
3. 確認外部來源狀態（服務中斷、格式變更、速率限制）。來源目前都免 key；未來有 key 時放 SSM SecureString，更新後下次排程生效。
4. 外部來源長期中斷或授權變更：更新 [12](12-data-governance.md) 與 [14 風險清單](14-adr-and-risks.md)。

### RB-OPS-04 模擬器錯誤 / Simulator errors

1. **暫停**：SSM `/brewline/<env>/simulator/state` 設為 `paused`，下一輪生效（SIM-N-001）。不要讀或印出 `credentials` 參數。
2. 查 `simulated hour` 日誌：`violations`、`roastery[]`、`key_conflict`。`key_conflict`（422）通常是同一小時重跑時庫存狀態改變。
3. 改了產生器權重、種子、港口座標或 EDI 偏移量，會讓同一冪等鍵內容不同 → 422（CLAUDE.md）。修正方式是還原變更，不是改冪等鍵。
4. 修正後設回 `running`。

### RB-SEC-01 安全發現 / Security finding

**設計：只通知、不自動處置**（ADR-033 決定 2）。沒有長期金鑰可停用，跨帳號自動處置的高權限角色反而增加攻擊面。

1. 收到信後在 Security 帳號（委派管理員）開啟發現，確認帳號、區域、資源、類型。
2. GuardDuty：以 Security 帳號的 CloudTrail（組織追蹤）查該身分或資源過去 24 小時的動作；判斷是否有資料讀取、資源建立、權限變更。
3. 若為真實事件：以 Identity Center 停用該使用者的工作階段或權限集指派；輪替可能受影響的機密（SSM SecureString）；不明資源以 `cdk diff`／drift 比對後刪除。
4. CSPM `FAILED`：能以 IaC 修正者開 PR；刻意取捨者把 Workflow 設成 `SUPPRESSED` 並寫明原因（必要時寫入 ADR）。
5. **重複寄信**：未處理的 `FAILED`＋`NEW` 發現，Security Hub 每次重新評估（約每 12 小時）都會再送事件、再寄信（status §10.27）。處理方式：修正，或把 Workflow 設成 `NOTIFIED`（已看過）→ 停止寄信；之後轉為 `PASSED` 會自動 `RESOLVED`，再 `FAILED` 時自動回到 `NEW` 並再次通知。
6. 中、低嚴重度不寄信，**每週檢視**（§6）。
7. 撰寫事件紀錄（status），必要時更新 [10](10-security.md) 威脅模型。

### RB-SEC-02 合規分數下降 / Compliance score drop

1. 在 Security 帳號的 Security Hub 依嚴重度排序 `FAILED` 控制項。
2. 注意 FSBP 的 `AutoEnableControls`：AWS 新增的控制項可能需要 Config recorder 新增資源類型（2026-12-17 `Config.1`：缺 `AWS::SQS::Queue` 等，P3d）。recorder 是手動管理（ADR-017）：先備份 → `jq` 只合併 `resourceTypes` → `diff` → put → 讀回。`put-configuration-recorder` 是**整份覆寫**。
3. 能以 IaC 修正者開 PR；刻意取捨者記錄抑制原因並寫入 ADR。

### RB-SEC-03 Break-glass 登入 / Break-glass access

管理帳號有一個 break-glass IAM 使用者（AdministratorAccess、MFA、無存取金鑰）。**名稱、登入網址與憑證位置不寫在公開 repo**，記在私人紀錄。

**何時使用**：只在 IAM Identity Center 無法使用時（單一區域，ADR-013：區域故障、設定錯誤造成所有人被鎖在外面）。其他情況一律走 Identity Center。

1. 從密碼管理器取得憑證，以 MFA 登入管理帳號主控台。
2. 只做恢復 Identity Center 存取所需的最少動作；需要進成員帳號時用 `OrganizationAccountAccessRole`。
3. 完成後立即登出。
4. 在 Security 帳號的 CloudTrail 確認這次登入與動作都有紀錄（`ConsoleLogin` 與後續事件）。
5. 在 status 記錄時間、原因、做了什麼；必要時輪替密碼。
6. **每季測試一次**（§6）：只登入、確認 MFA 與權限、登出，並記錄。

### RB-COST-01 預算告警或鎖定 / Budget alert or lockdown

1. 以管理帳號（BillingViewer）的 Cost Explorer 依服務、帳號，以及 `module`／`env` 標籤（2026-12-21 起啟用，不回溯）找出暴增的服務與資源。沒有 CUR。
2. 演練或測試資源未清除：刪除 stack，確認資源盤點為 0。
3. 異常流量：降低 API stage／路由限流（PR）、暫停模擬器（RB-OPS-04）。
4. 若已觸發 `scp-budget-lockdown`（`p-mljh1epv`，Dev 實際 100% 自動、Prod 實際 120% 手動核准）：所有 CDK／GitHub Actions 部署會失敗、模擬器無法登入。處理完畢後**解除**：在 Budget Action 頁面按「還原」，或由管理帳號 Admin 手動從 OU 分離 SCP；讀回確認 OU 上已沒有 `p-mljh1epv`。週期重置是否會自動解除**尚未實測**（status §5）。
5. 記錄在每月成本檢視（§6）。

### RB-DR-01 跨區重建演練 / Cross-region rebuild drill

> 2027-01 第一次演練前定稿（ADR-033 決定 5、6）；演練後補實測 RTO／RPO。以下是程序草案。

**範圍**：Prod 帳號、環境 `drill`（ap-northeast-1，`brewline-drill-*`、`env=drill`）；只重建 `data`（匯入的表）、`auth`、`ops`、`events`、`api`，開 smoke test。SSO Admin 本機 `cdk deploy -c env=drill`，不改 CI。

1. **配額前置（演練前至少 2 個工作天）**：管理帳號備份 `scp-region-restrict`（`p-ru77otvs`）→ 暫時版只把 `ap-northeast-1` 加入允許清單（`diff` 只有一行）→ 查東京 Lambda 併發配額，不足就申請 → 還原 SCP → 讀回與備份相同 → 反向：東京呼叫回 `explicit deny in a service control policy`。
2. **演練日**：記錄開始時間 → 放寬 SCP → `cdk bootstrap`（Prod、東京）→ 記錄 Prod 表的 `LatestRestorableDateTime` → `ExportTableToPointInTime` → 東京建 CMK → `ImportTable` → `cdk deploy -c env=drill`（data → auth → ops → events → api）→ 等 GSI `ACTIVE` → smoke test → 記錄 RTO、RPO。
3. **通過條件**：RTO ≤ 4 小時（SCP 放寬 → smoke 通過）；RPO ≤ 5 分鐘；manifest `itemCount`＝`ImportedItemCount`、`ErrorCount` 0；抽樣商品與訂單兩區相同。
4. **收尾**：刪除 drill stack、匯入的表、東京 CMK（排程刪除）、匯出物件、bootstrap → 東京資源盤點 0 → 還原 SCP 並讀回 → 隔天 Cost Explorer 無殘留。
5. **已知 RTO 缺口（寫進報告）**：notify（SES 要在新區域重新驗證網域）、simulator、edge／trace（全域資源）、lake／shipment／procurement（S3 不在 PITR 範圍）。
6. **演練與 SCP 變更都算 Prod 變更**：12-24、12-25 不做。例外：只改文件、範本不變（應用 stack `no changes`）的 PR，它的 Prod 部署可以核准（2026-12-25 PR #160，2026-12-28 每週檢視決定）。

- v0.1 的 ap-southeast-1、`env=drill` 標籤例外、每小時 ttl 清除 Lambda 都不採用（status §4.3）。

## 5. 備份與復原 / Backup & Recovery

| 資料 Data | 備份 Backup | RPO | 還原方式 Restore |
|---|---|---|---|
| DynamoDB | PITR 35 天（Dev、Prod，ADR-019）；Prod 刪除保護 | ≤ 5 分鐘 | 還原到新表後切換；跨區用匯出／匯入（RB-DR-01） |
| S3 資料湖 Data lake | 版本控制（舊版本 30 天刪除） | 0（物件層級） | 還原舊版本；curated 快照可從 raw 重建 |
| S3 溯源頁 Trace bucket | 不開版本控制；bucket 保留（`RETAIN`） | — | 靜態頁重新部署；投影由事件重建（可從資料表重建） |
| 基礎設施 Infrastructure | Git＋CDK；手動部分（SCP、RCP、Budgets、Identity Center、Config recorder）記在 status（ADR-017） | 0 | `cdk deploy`；手動部分依 status 重做 |
| 稽核日誌 Audit logs | Security 帳號 bucket，Object Lock GOVERNANCE 365 天＋SCP 禁止 bypass | 0 | 不需還原（不可刪除） |

## 6. 維運行事曆 / Operations Calendar

| 頻率 Frequency | 工作 Task |
|---|---|
| 每日 Daily | 檢視告警與通知信（`ops-alerts`、Security 帳號、預算、成本異常每日摘要） |
| 每週 Weekly | Security Hub 中、低嚴重度新發現（不寄信，RB-SEC-01）與 FSBP 分數；GuardDuty 中、低嚴重度發現；Access Analyzer `ACTIVE` 發現；Dependabot PR 與 alerts（一次只合併、部署一個）；儀表板掃一遍（4xx、throttle、DLQ） |
| 每月 Monthly | 成本檢視（Cost Explorer 依 `module`／`env`）；SLO 錯誤預算（§1）；KMS 輪替狀態 |
| 每季 Quarterly | 安全事件演練、負載測試；**break-glass 登入測試**（RB-SEC-03）；外部資料授權複查（[12](12-data-governance.md)；IMF 書面確認狀態） |
| 每半年 Semi-annually | 跨區 DR 演練（RB-DR-01，第一次 2027-01）；架構與 ADR 複審 |
| 一次性 One-off | 2028-11 前重建天氣基準表（`analytics/` 730 天到期，status §13） |

## 7. 值班說明 / On-call Note

本專案為單人維運，無 24/7 值班；告警以 Email 通知，回應時間依 [10 資安](10-security.md) 嚴重度表。此限制已列入風險清單 RSK-005。
