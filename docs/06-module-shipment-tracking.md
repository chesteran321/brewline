# 06 海運追蹤模組 / Shipment Tracking Module

> 需求前綴 Prefix：SHP｜優先階段 Phase：P2
> 相關文件 Related：[04 溯源](04-module-traceability.md)｜[07 模擬器](07-module-simulator.md)｜[12 資料治理](12-data-governance.md)
>
> **實作狀態 Status**：P2b（訂艙、模擬航程、航程偵測，2026-11-21）、P2d（IFTSTA 設備事件，2026-12-13）完成（[status §10.22、§10.24](landing-zone-status.md)，ADR-032）。**aisstream 不採用**（Dev 7 天 spike，2026-12-03）：船舶位置一律來自模擬器。本文件 v0.2（2026-12-21）依實作更新。

---

## 1. 目的 / Purpose

追蹤從咖啡產地出口港開往台灣的貨運，並以 DCSA Track & Trace 標準格式管理運輸與貨櫃事件，提供溯源頁的海運旅程與內部的到港預估。船舶位置來自**模擬航程**（真實港口、虛構船名與貨櫃號，ADR-032 D1）；原規劃的公開 AIS 在 spike 後不採用（D2）。
Track shipments from coffee-origin ports to Taiwan with DCSA Track & Trace events. Vessel positions come from simulated voyages (real ports, fictional vessels); public AIS was evaluated and not adopted.

## 2. 範圍 / Scope

| 包含 In scope | 不包含 Out of scope |
|---|---|
| 訂艙 API、模擬位置收集、離港／抵港偵測、DCSA 格式事件、UN/EDIFACT IFTSTA 解析 | 真實船公司貨櫃資料、真實 AIS / Real carrier data, real AIS |
| 到港時間估算 / ETA estimation | 秒級即時追蹤 / Second-level real-time tracking |
| 只做直航（一個 POL、一個 POD） | 轉運／經停（ADR-032 E8，延後）；任何非公開的第三方 EDI 格式 |

## 3. 關注港口 / Ports of Interest（ADR-032 E1）

| 角色 Role | 港口 Port | UN/LOCODE | 批次產地 Lot origin |
|---|---|---|---|
| 出口 Origin | Djibouti（衣索比亞貨源 Ethiopian cargo） | DJJIB | ET |
| 出口 Origin | Mombasa（肯亞 Kenya） | KEMBA | KE |
| 出口 Origin | Buenaventura（哥倫比亞 Colombia） | COBUN | CO |
| 出口 Origin | Puerto Quetzal（瓜地馬拉 Guatemala） | GTPRQ | GT |
| 出口 Origin | Balboa（巴拿馬 Panama） | PABLB | PA |
| 出口 Origin | Belawan（印尼 Indonesia） | IDBLW | ID |
| 出口 Origin | Santos（巴西 Brazil） | BRSSZ | 只給 Dev 測試批次 |
| 進口 Destination | Keelung 基隆 | TWKEL | — |
| 進口 Destination | Kaohsiung 高雄 | TWKHH | — |
| （僅 spike） | Ho Chi Minh City | VNSGN | 只用於 P2b-spike，模擬不使用 |

- 港口依**生豆批次產地**補齊（v0.1 的 5 個出口港對不上批次）；TW 批次沒有海運（訂艙 400 `no_sea_route`）。
- 座標取自 **NGA World Port Index**（公有領域），每個代碼與同一列 WPI 的 UN/LOCODE 欄位交叉比對；版本與 sha256 記在 status §2 與 `ports.json`。**開始訂艙後不要改座標或航點**（`planned_arrival` 會變 → 同一冪等鍵 422）。

## 4. 收集流程 / Ingestion Flow（status §10.22）

```mermaid
flowchart LR
    SCH["EventBridge Scheduler<br/>:20 / :50 (every 30 min)"] --> SIM["Simulator Lambda<br/>positions segment"]
    SIM --> RAW["S3 raw/positions/source=sim/"]
    RAW -- "S3 event, default bus rule" --> VOY["Voyage detector Lambda<br/>(reserved concurrency 1)"]
    VOY --> DDB["DynamoDB SHIP# META / EVT / TRACK + edges"]
    DDB -- "Streams" --> PUB["Stream publisher"]
    PUB --> EB["EventBridge<br/>VesselDeparted / VesselArrived"]
    BOOK["Simulated roastery<br/>POST /admin/shipments"] --> DDB
```

- 偵測函數**直接讀 raw JSON**，沒有 v0.1 的 Transform Lambda 與 Parquet；位置的 Glue 表 `brewline_raw.positions`（JSON、projection `source` × `dt`）供 Athena 查詢。
- 偵測器只寫 DynamoDB（Outbox）：`Vessel*` 事件由既有的 Streams 發布函數產生，偵測器沒有 `PutEvents`。detail 不含貨櫃號、訂艙號、船 ID。
- 訂艙也走公開 API（ADR-011）：模擬烘焙廠每小時呼叫 `POST /admin/shipments`；伺服器依 `lot-routes.json` 決定 POL／POD。
- v0.1 的 aisstream 取樣（每 15 分 → spike 時每 30 分、256 MB、連線 120 秒）只在 Dev 7 天 spike 使用：執行成功率 69%、連線 30%，6 個出口港只有 PABLB 有資料 → **不採用**，stack 與 API key 已刪除（status §10.22）。

## 5. 功能需求 / Functional Requirements

| 編號 ID | 需求 Requirement | 優先 Priority | 實作服務 Implemented by | 驗證 Verified by |
|---|---|---|---|---|
| SHP-F-001 | 每 30 分鐘收集船舶位置（模擬器寫上一個 30 分鐘時間窗；空時間窗不寫）/ Positions every 30 min | Must | EventBridge Scheduler、模擬器 Lambda（`positions` 段） | ✅ Dev 台北 11-24 日分區 28 檔、85 筆，每艘船筆數＝預測 |
| SHP-F-002 | 位置檔寫入 S3 raw zone / Write raw positions | Must | `raw/positions/source=sim/dt=YYYY-MM-DD/HHmm.jsonl.gz`；模擬器角色只能寫這個前綴 | ✅ `wc -l`＝`jq`＝Athena |
| SHP-F-003 | 去重 / Deduplicate | Must | 偵測器以 `tracking.last_position_at` 略過已處理的點（v0.1 的 MMSI＋Parquet 轉換不做） | ✅ 單元測試（純函數 `advance()`） |
| SHP-F-004 | 依船舶與港口地理範圍判斷離港與抵港事件 / Geofence departures and arrivals | Must | 偵測 Lambda：進 15 km／出 20 km；`atd`＝最後一筆停泊在 POL 內的時間 | ✅ 回放：誤差 ≤ 1 小時 Prod 24/24、Dev ×24 57/60 |
| SHP-F-005 | 以 DCSA Track & Trace 2.2.0 結構儲存運輸與設備事件 / DCSA T&T 2.2.0 events | Must | 運輸事件 `DEPA`／`ARRI`（偵測器）；設備事件 GTIN／LOAD／DISC／GTOT（IFTSTA，P2d） | ✅ |
| SHP-F-006 | 解析 S3 上傳的 UN/EDIFACT IFTSTA 檔，轉為 DCSA 事件 / Parse IFTSTA uploads | Should | S3 事件 → EventBridge、Lambda（**P2d：單一函數，不用 Step Functions**，status §10.24） | round-trip 單元測試＋Dev 計畫對帳 |
| SHP-F-007 | 解析失敗的檔案移至 quarantine 並通知（每檔一封）；系統錯誤重試後進 DLQ 並告警 / Bad files to quarantine with a per-file notice; system errors to the DLQ alarm | Must | S3 `edi/quarantine/`、Streams → EventBridge `EdiParseFailed` → SNS；SQS `shipment-dlq`＋告警 | 注入錯誤測試（Dev M4） |
| SHP-F-008 | 依剩餘距離與平均航速估算 ETA / ETA from distance and average speed | Should | 偵測器：剩餘航線距離 ÷ 最近 6 小時平均航速（< 5 節用計畫航速），寫在 META | ✅ 觀察：離港後數小時內偏晚（6 小時平均含停泊時間），之後收斂到計畫值 |
| SHP-F-009 | 提供航次摘要給溯源模組 / Provide voyage summary to traceability | Must | DynamoDB 邊 `LOT#…/SHIP#`＋META＋TRACK（P2c 投影讀取） | ✅ Dev M1–M3（status §10.23） |
| SHP-F-010 | 訂艙 API（staff／模擬烘焙廠）/ Booking API | Must | `POST /admin/shipments`（`brewline/roastery`、`Idempotency-Key`）、`GET /admin/shipments[?lot=]`、`GET /admin/shipments/{id}`（events 合併運輸與設備事件） | ✅ smoke test |

## 6. 非功能需求 / Non-Functional Requirements

| 編號 ID | 需求 Requirement | 目標 Target |
|---|---|---|
| SHP-N-001 | 位置收集與偵測的用量落在免費額度內 / Within free tiers | 模擬器每 30 分一次、偵測器每檔一次；每環境每月約 USD 0.15（主要是告警） |
| SHP-N-002 | 不使用 Kinesis Data Streams、MSK、常駐 EC2 / No always-on streaming infra | 架構審查 |
| SHP-N-003 | 位置資料延遲容忍度 / Position latency tolerance | 時間窗結束後 20 分鐘寫出（事件發生到可查最多約 50 分鐘）；spike 期間 aisstream 目標 ≤ 35 分（D9） |
| SHP-N-004 | EDI 解析冪等：同檔重送、或內容不同但同一事件，都不重複產生事件 / Idempotent EDI parsing | 兩層：檔案 sha256 標記＋由內容決定的 DCSA `eventID` / File-hash marker plus a content-derived event ID |
| SHP-N-005 | ~~WebSocket 連線失敗以指數退避重試~~ / ~~WebSocket backoff~~ | 只用於 aisstream spike（已刪除） |

## 7. 取樣用量估算 / Sampling Usage Estimate

v0.1 的 aisstream 取樣估算（每 15 分、180 秒、512 MB ≈ 26 萬 GB-秒／月）不再適用：spike 改為每 30 分、256 MB、120 秒（約 4.3 萬 GB-秒／月），7 天後結束並刪除。模擬位置的用量很小，與其他 Lambda 一起在免費額度內（[11 成本治理](11-cost-governance.md)）。
The v0.1 AIS estimate no longer applies; the spike ran 7 days and was removed.

## 8. 資料模型 / Data Model

| 實體 Entity | PK | SK | 主要屬性 Key attributes |
|---|---|---|---|
| 貨運 Shipment | `SHIP#<shipment_id>` | `META` | `entity=Shipment`、vessel_id（`SIMV-nn`）、vessel_name（`Demo <鳥名>`）、voyage_no（`D<nnn>E`）、booking（`BLDEMO…`）、container（`DMQU`）、pol、pod、planned_departure／arrival、atd、eta、ata、status（PLANNED → DEPARTED → ARRIVED）、tracking、version |
| 運輸事件 Transport event | `SHIP#<shipment_id>` | `EVT#<時間>#<eventID>` | DCSA T&T 2.2.0 `DEPA`／`ARRI`（ACT）, location |
| 設備事件 Equipment event | `SHIP#<shipment_id>`（P2d：與運輸事件同一條時間軸，不用 `CNTR#`） | `EVT#<eventDateTime>#<eventID>` | DCSA equipmentEventTypeCode（GTIN／LOAD／DISC／GTOT）, emptyIndicatorCode；外層 `received_at`、`source_file`、`late` |
| EDI 檔案標記 EDI file marker | `EDIFILE#<sha256>` | `META` | outcome（archived／quarantined）、reason、event_ids、TTL 400 天 |
| 航跡摘要 Track summary | `SHIP#<shipment_id>` | `TRACK` | 簡化座標點 simplified points（≤ 200，Douglas–Peucker） |
| 邊：生豆批次 → 貨運 | `LOT#<lot>` | `SHIP#<出發>#<id>` | status（寫入以 `dynamodb:Attributes` 白名單限制） |
| 邊：船 → 航次 | `VESSEL#<vessel_id>` | `VOY#<出發>#<id>` | status |

- **貨運**＝一筆訂艙搭一個航次（航次號是屬性），所以 PK 是 `SHIP#<shipment_id>`，不是 v0.1 的 `voyage_id`；不用 MMSI；**不加 GSI**。虛構識別碼（船、訂艙號、貨櫃號）不進事件、公開頁、日誌（ADR-032 E10）。
- 實際航程 **5–30 天**（直航實際值；v0.1 寫 15–40 天）。

## 9. EDI 處理流程 / EDI Processing

> P2d 修訂（2026-12-07，ADR-032 補充 H3／D4／D6，status §10.24）：單一 Lambda，不用 Step Functions；檔案本身的錯誤不進 DLQ。

```mermaid
flowchart LR
    UP["S3 edi/inbound/"] --> EB["EventBridge rule<br/>(prefix edi/inbound/)"]
    EB --> P["Parser Lambda<br/>syntax, MIG, business checks"]
    P -- "ok" --> D["DynamoDB SHIP# equipment events<br/>+ EDIFILE# marker"]
    P -- "ok" --> A["S3 edi/archive/"]
    P -- "bad file" --> Q["S3 edi/quarantine/<br/>+ EDIFILE# marker"]
    Q -.-> ST["Streams -> EdiParseFailed -> SNS ops-alerts"]
    P -- "system error, retries exhausted" --> DLQ["SQS shipment-dlq + alarm"]
```

IFTSTA 欄位對應依 UN/EDIFACT 公開目錄自行設計，不沿用任何非公開的第三方對應規則（限制 C-03）。報文實作指引：[`docs/edi/iftsta-mig.md`](edi/iftsta-mig.md)（UNTDID D.24A、Rec 24 Rev. 6.1、SG5 分支、只做報文層）。

## 10. 使用服務 / Services Used

EventBridge Scheduler、Lambda、S3、DynamoDB（Streams）、SQS、SNS、EventBridge、API Gateway、Glue Data Catalog、Athena（不使用 Step Functions；aisstream spike 用的 SSM API key 已刪除）。

## 11. 驗收條件 / Acceptance Criteria

- [x] 連續收集無中斷：Dev 2026-11-23～25 運行觀察，第一筆訂艙、位置檔、`DEPA`、`ARRI` 全部＝預測、V2–V8 通過；aisstream spike 的 7 天統計見 status §10.22（不採用）
- [x] 離港與抵港判斷準確：回放測試 `atd` 誤差 ≤ 1 小時 Prod 24/24、Dev ×24 57/60；Prod 第一個 `DEPA`（2026-12-06）＝預測
- [x] 上傳 1 個格式錯誤的 IFTSTA 檔，5 分鐘內收到告警且不影響其他檔案（P2d Dev M4：檔案進 quarantine 到收信 < 1 分鐘，同一時間窗的好檔正常 archive；5 分鐘只適用檔案本身的錯誤，H4）
- [x] 同一 EDI 檔上傳兩次，事件數不變（P2d Dev M3；內容不同的重複檔見 M5）
