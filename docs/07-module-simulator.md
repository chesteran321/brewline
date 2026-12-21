# 07 模擬器模組 / Simulator Module

> 需求前綴 Prefix：SIM｜優先階段 Phase：P1
> 相關文件 Related：[03 訂貨](03-module-ordering.md)｜[06 海運追蹤](06-module-shipment-tracking.md)｜[12 資料治理](12-data-governance.md)
>
> **實作狀態 Status**：依 ADR-030 D1 分階段實作——S1 租戶＋訂單＋重複下單（2026-11-17～18，[status §10.16](landing-zone-status.md)）；S2 模擬烘焙廠（2026-11-19，§10.20，ADR-031 D8）；S3＝P2 的位置（§10.22）與 IFTSTA（§10.24）。Dev、Prod 都是 `running`（2026-11-18 起）。本文件 v0.2（2026-12-21）依實作更新；§8 驗收於同日補測。

---

## 1. 目的 / Purpose

由於真實的咖啡廳、訂單與貨櫃資料屬私有資料，本模組產生擬真的模擬資料，讓平台在「真實的港口與價格、虛構的船、貨與客戶」下運作，並刻意注入異常以驗證系統韌性。（P2d 修訂：航程是模擬的，ADR-032 D1；原寫「真實的船」。）
Because real cafés, orders, and container data are private, this module generates realistic synthetic data so the platform runs on real ports and prices with fictional vessels, cargo, and customers, and it injects faults to test resilience.

## 2. 產生的資料 / Generated Data

| 資料 Data | 頻率 Frequency | 依據 Based on |
|---|---|---|
| 咖啡廳租戶 Café tenants | 部署時建立 40 個帳號，先啟用 30 家，每月依日期多啟用 1–2 家 / 40 accounts at deploy, 30 active, +1–2 monthly | `sim-NNN@example.com`，`tenant_id` 由種子決定（S1） |
| 生豆批次 Green lots | **不由模擬器產生**：固定種子 `seed/lots.json`（8 批，虛構生產者，ADR-031 D1） | 部署時寫入 |
| 訂單 Orders | Prod 每日 5–40 筆、Dev 2–6 筆 / per day | 季節性（12 個月）＋星期效應＋±25% 雜訊，台北 08–19 時 |
| 烘焙批次 Roast batches | 模擬烘焙廠每日 16 時排烘、09 時烘焙 / Simulated roastery | 依訂單彙總，每批 ≤ 15 kg、一批一種豆（S2） |
| 訂艙、船舶位置 Bookings, positions | 每批次 28 天一櫃；位置每 30 分 / every 30 min | 航程產生器（ADR-032 E2、E5） |
| 貨櫃事件 Container events | 隨模擬航程產生 / Following simulated voyages | 航程產生器的 `etd`／`eta`＋DCSA 設備事件（GTIN、LOAD、DISC、GTOT） |
| IFTSTA 檔案 IFTSTA files | 每個事件一份 / One per event | UNTDID D.24A、Rec 24 Rev. 6.1（[MIG](edi/iftsta-mig.md)） |

## 3. 產生流程 / Generation Flow

```mermaid
flowchart TB
    SCH["EventBridge Scheduler<br/>08:05–19:05 hourly + :20/:50"] --> GEN["Simulator Lambda<br/>brewline-env-simulator-run"]
    CFG["SSM: state (paused/running),<br/>config, credentials"] -.-> GEN
    GEN --> API["Public API<br/>(synthetic cafés: orders;<br/>simulated roastery: roasts, ship, bookings)"]
    GEN --> POS["S3 raw/positions/source=sim/"]
    GEN --> EVT["DCSA equipment events"]
    VOY["Voyage generator (pure function, seeded)"] --> GEN
    EVT --> EDI["Render IFTSTA"]
    EDI --> S3["S3 edi/inbound/ (positions segment, :20 / :50)"]
```

模擬器透過**公開 API** 下單，而不是直接寫資料庫，使模擬流量走完整的驗證、限流與租戶隔離路徑。
The simulator places orders through the **public API** rather than writing to the database, so synthetic traffic exercises authentication, throttling, and tenant isolation.

## 4. 功能需求 / Functional Requirements

| 編號 ID | 需求 Requirement | 優先 Priority | 實作服務 Implemented by | 驗證 Verified by |
|---|---|---|---|---|
| SIM-F-001 | 產生虛構咖啡廳帳號，Email 使用保留網域 `example.com` / Fictional tenants using reserved domain | Must | 帳號 custom resource（部署時建 40 個、依日期啟用）；**不建聯絡人**（`simulator` 群組沒有 profile scope → 不寄信） | ✅ `verify-simulator-stack.sh`：帳號 40、群組 `simulator`、不在 staff |
| SIM-F-002 | 生豆批次屬性不直接複製任何原始紀錄 / Never copy source records | Must | 固定種子檔（8 批，虛構生產者）；**不在執行時產生**，「依 CQI 分布抽樣」未實作 | 程式審查 Code review |
| SIM-F-003 | 依季節性模型產生訂單，經由訂貨 API 送出 / Seasonal orders via API | Must | 純函數產生器 `generator.ts`、API Gateway | ✅ Prod 30 天逐日比對（實際＝計畫扣除缺貨，§8） |
| SIM-F-004 | 模擬航程：虛構船名、決定性種子、每批次 28 天一櫃，訂艙經公開 API（`POST /admin/shipments`）/ Simulated voyages, booked via public API | Must | 同一個 run 函數（模擬烘焙廠）、航程產生器（ADR-032 D1、E2–E5） | ✅ Prod 2026-12-06 第一個 `DEPA`＝預測 |
| SIM-F-005 | 貨櫃號符合 ISO 6346 格式與檢查碼，擁有者代碼 `DMQU`（備用 `XBWU`，BIC 公開查詢查無）/ ISO 6346 numbers | Must | 航程產生器 | ✅ 單元測試 |
| SIM-F-006 | 事件序列：模擬器只寫**位置**；`DEPA`／`ARRI` 由偵測器判定（P2b）；設備事件 GTIN、LOAD、DISC、GTOT 以 IFTSTA 產生（P2d）/ Positions → detector; equipment events via IFTSTA | Must | 模擬器 `positions` 段、偵測 Lambda、EDI 解析器 | ✅ |
| SIM-F-007 | 同步輸出 UN/EDIFACT IFTSTA 檔 / Render IFTSTA files | Should | 模擬器 `positions` 段寫 `edi/inbound/` | ✅ 解析器回測 |
| SIM-F-008 | 依設定比例注入異常：重複下單（S1）；重複、順序錯亂、格式錯誤、延遲到達的 EDI（P2d，Prod 0）/ Configurable fault injection | Must | Lambda、SSM `config` | ✅ 重複下單 → 200 同一個 `order_id`；EDI 見 status §10.24 |
| SIM-F-009 | 支援固定亂數種子以重現情境 / Deterministic seed for reproducibility | Should | 冪等鍵＝hash(種子, 日期, 小時, 序號)；`{"dryRun": true, "date": …}` 回傳計畫雜湊 | ✅ Lambda 與本機雜湊相同；換日期 → 不同 |
| SIM-F-010 | 每筆模擬資料標記 `synthetic` / Tag synthetic records | Must | **伺服器**依 JWT claim 在訂單、批次、貨運與事件寫 `synthetic: true`（body 帶此欄位 → 400，ADR-030 D6） | ✅ bus 日誌 `synthetic IS TRUE` |

## 5. 異常注入設定 / Fault Injection Profile

| 異常 Fault | 預設比例 Default rate | 預期系統反應 Expected handling |
|---|---|---|
| 重複事件 Duplicate event | 3% | 冪等去重，不產生重複紀錄（內容不同的第二個檔：`duplicate_event`） |
| 順序錯亂 Out-of-order event | 2% | 依事件時間排序，不覆蓋較新狀態（P2d：只 GTIN／DISC，延後 10 小時） |
| 格式錯誤 EDI Malformed EDI | 1% | 好檔照常；額外的壞檔移到 quarantine，每檔通知一次（P2d：不進 DLQ，DLQ 只收系統錯誤） |
| 延遲到達 Late arrival（> 24h） | 1% | 正確寫入歷史，項目外層標記 `late`（實際時間 > 24 小時；DCSA 物件不加欄位） |
| 重複下單 Duplicate order request | 2% | Idempotency-Key 擋下 |

> P2d（status §10.24）：EDI 的四種異常由雜湊決定、比例在 SSM `config` 的 `edi.faults`（每項 0–0.1）；**Prod 全部 0**；每個事件最多一種；`{"edi":"dryRun","date":…}` 可事先列出某個 UTC 日的所有檔與注入。

## 6. 非功能需求 / Non-Functional Requirements

| 編號 ID | 需求 Requirement | 目標 Target |
|---|---|---|
| SIM-N-001 | 模擬器可透過 SSM 參數一鍵暫停 / Kill switch | **下一輪排程生效**（每輪開始時讀 `state`；不認得的值、讀取失敗都當成 `paused`）；預算鎖定時 `scp-budget-lockdown` 擋 `AdminInitiateAuth`，模擬器實質停止 |
| SIM-N-002 | 模擬流量不得超過 API 限流設定的 50% / ≤ 50% of throttle limits | 請求間隔 ≥ 1 秒、保留併發 1（不建自訂指標，ADR-030 D9） |
| SIM-N-003 | 模擬器使用的帳號只存在於 Cognito 指定群組 / Dedicated Cognito groups | `simulator`（咖啡廳）、`simulator-roastery`（烘焙廠，無租戶、無 admin）；操作員群組不能與租戶群組並存（✅ 群組檢查） |
| SIM-N-004 | 不產生任何真實人名、真實公司名 / No real people or companies | 名稱產生器審查 |

## 7. 使用服務 / Services Used

EventBridge Scheduler、Lambda、SSM Parameter Store（SecureString＋CMK）、API Gateway、Cognito、S3（只能寫 `raw/positions/source=sim/` 與 `edi/inbound/`）、SQS（DLQ）、CloudWatch。**不直接寫 DynamoDB**：所有業務資料都經公開 API（ADR-011）。

## 8. 驗收條件 / Acceptance Criteria

- [x] 每日訂單量符合設定的季節性模型：因為產生器是決定性的，改為逐日比對「**實際筆數＝dry-run 計畫**」（比統計分布更嚴格）。2026-12-21 Prod 實測 11-21～12-20（30 天）：計畫 650、Athena `OrderCreated synthetic` 604，**沒有任何一天多於計畫、沒有重複事件**；日誌核對 29 天（11-22 起）：每天 12 輪、計畫＝日誌 `planned`、日誌 `created`＝Athena，差額 46＝`skipped_no_stock` 42＋`insufficient_stock` 4（16 時才補貨，下單量大的日子會缺貨，符合設計）、`key_conflict`／`violation` 0（status §10.16）
- [x] 異常注入後無資料毀損：重複下單 → 同一個 `order_id`（S1）；EDI 四種異常 Dev 處理符合預期、壞檔進 quarantine 不進 DLQ（status §10.24）
- [x] 同一種子重跑兩次，產生的資料完全相同：dry-run 計畫雜湊 Lambda＝本機；同一小時重跑只重播（`created 0`）
- [x] 將 SSM 開關設為 `paused`，下一輪排程即不產生資料（Dev 手動開關測試、Prod 開啟前反向）
