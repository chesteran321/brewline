# 04 溯源模組 / Traceability Module

> 需求前綴 Prefix：TRC｜優先階段 Phase：P1
> 相關文件 Related：[03 訂貨](03-module-ordering.md)｜[06 海運追蹤](06-module-shipment-tracking.md)｜[12 資料治理](12-data-governance.md)
>
> **實作狀態 Status**：S2a–S2d 完成（2026-11-18～20，[status §10.17–§10.20](landing-zone-status.md)，ADR-031）；TRC-F-004 海運旅程於 P2c 完成（2026-12-04，status §10.23）。本文件 v0.2（2026-12-21）依實作更新；§10 驗收於同日補測。2026-12-22：頁面重新設計並新增首頁與範例批次（§8.1，ADR-034）。

---

## 1. 目的 / Purpose

讓消費者掃描豆袋上的 QR Code，看到這包咖啡從農場到烘焙的完整旅程；同時提供內部人員批次層級的追溯查詢，用於品質問題回溯。
Let consumers scan a QR code on the bag to see the full farm-to-roast journey, and let staff trace any roast batch back to its green-coffee lot for quality investigations.

## 2. 範圍 / Scope

| 包含 In scope | 不包含 Out of scope |
|---|---|
| 公開溯源頁、QR 產生、批次鏈結查詢、召回 | 區塊鏈存證 / Blockchain notarization |
| 海運航跡顯示（來自 [06](06-module-shipment-tracking.md)，模擬航程） | 即時船舶地圖、在途 ETA / Live vessel map, in-transit ETA |
| 模擬烘焙廠（[07](07-module-simulator.md)）、補貨 | 產區天氣（TRC-F-005 延後）、倉庫入庫實體 |

## 3. 追溯鏈 / Traceability Chain

```mermaid
flowchart LR
    FARM["Farm / producer"] --> LOT["Green lot<br/>LOT#id"]
    LOT --> SHIP["Ocean shipment<br/>SHIP#id"]
    SHIP -. "inferred at projection" .-> ROAST["Roast batch<br/>ROAST#id"]
    LOT --> ROAST
    ROAST --> BAG["Retail bag<br/>QR token"]
    ROAST --> ORDER["Café order"]
```

- **沒有倉庫入庫實體**（ADR-032 P2c G1）：烘焙批次與貨運是**推定對應**——同一個生豆批次、已抵達、`ata` 早於烘焙日 00:00（台北）的最後一筆貨運；烘焙批次不記錄 `shipment_id`。
  There is no warehouse receipt; the roast-to-shipment link is inferred when the page is projected.

## 4. 功能需求 / Functional Requirements

| 編號 ID | 需求 Requirement | 優先 Priority | 實作服務 Implemented by | 驗證 Verified by |
|---|---|---|---|---|
| TRC-F-001 | 每個烘焙批次產生唯一、不可猜測的 QR token / Unguessable QR token | Must | Lambda（128-bit，`ROASTED` 時產生一次；放在 URL fragment） | ✅ |
| TRC-F-002 | 匿名使用者掃碼即可查看溯源頁，無須登入 / Anonymous access | Must | CloudFront（Free 方案）＋私有 S3（OAC）；**讀取路徑沒有 Lambda／API／DynamoDB**（ADR-031 D2） | ✅ 網際網路實測 200、亂數 token 同一個 404 |
| TRC-F-003 | 溯源頁顯示：產地、生產者、海拔、品種、處理法、杯測分數、烘焙日期 / Origin and roast details | Must | 事件（`RoastBatchRoasted`／`Recalled`）→ 投影函數以白名單**建構** `v1/<token>.json` | ✅ Prod 2026-11-20 第一批 9 頁 |
| TRC-F-004 | 顯示海運旅程：出口港、船名、開航與抵達日、航跡摘要 / Ocean journey | Should | 投影時讀 `LOT#…/SHIP#` 邊與 `SHIP#…/META`、`TRACK`；`voyage` 三種形狀 `sea`／`domestic`／`none`；同源 SVG；航程一律模擬資料（P2c） | ✅ Dev M1–M3；Prod `none`／`domestic` 已出現 |
| TRC-F-005 | 顯示產區近期天氣摘要並附 Open-Meteo 出處 / Origin weather | Could | **延後**（ADR-031 D1） | — |
| TRC-F-006 | 內部人員輸入 ID 查完整上下游 / Staff bidirectional trace | Must | `GET /admin/trace?lot=｜roast=｜tenant=&order=`（鄰接清單，不用 GSI） | ✅ 訂單 → 批次 → 生豆批次（含生產者）；**依船次查詢是已知缺口**（以 `GET /admin/shipments/{id}` → `GET /admin/trace?lot=` 組合，G4） |
| TRC-F-007 | 支援中英文頁面切換 / zh-TW and en | Should | 靜態頁 | ✅ |
| TRC-F-008 | 批次召回標記：被標記的批次溯源頁顯示提醒 / Recall banner | Could | `POST /admin/roasts/{id}/recall`（**只有 admin**、只能一次）→ 重投影 | ✅ smoke test；最多 5 分鐘後顯示（快取） |

## 5. 非功能需求 / Non-Functional Requirements

| 編號 ID | 需求 Requirement | 目標 Target |
|---|---|---|
| TRC-N-001 | 首次載入時間 / First load | < 2 s（4G） |
| TRC-N-002 | 溯源頁可快取 / Cacheable | 原點 `Cache-Control: max-age=300`＋managed `CachingOptimized`（Free 方案不能自訂快取政策） |
| TRC-N-003 | 公開頁面不得揭露任何咖啡廳或個資 / No tenant or PII exposure | 欄位白名單 Field allow-list |
| TRC-N-004 | 防列舉 / Anti-enumeration | 不存在的 token、未知路徑、POST 一律同一個 404（bucket 沒有 ListBucket、403 → 404）；WAF 每 IP 每 5 分鐘 300 次 |
| TRC-N-005 | 每月請求量在 CloudFront Free 方案額度內 / Within Free plan allowance | < 1M requests/month |

## 6. 資料模型 / Data Model（ADR-031 D5：單表鄰接清單，不加 GSI）

| 實體 Entity | PK | SK | 主要屬性 Key attributes |
|---|---|---|---|
| 生豆批次 Green lot | `LOT#<id>` | `META` | origin, producer（虛構）, altitude_m, variety, process, cup_score（種子 `seed/lots.json`，每次部署覆寫） |
| 烘焙批次 Roast batch | `ROAST#<r_…>` | `META` | lot_id, product_id, roast_date, roast_level, status, qr_token, recall, synthetic |
| 邊：生豆 → 烘焙 | `LOT#<id>` | `ROAST#<日期>#<id>` | — |
| 邊：烘焙 → 訂單 | `ROAST#<id>` | `ORDER#<tenant>#<order>` | kg |
| 邊：生豆 → 貨運 | `LOT#<id>` | `SHIP#<出發>#<id>` | status（見 [06](06-module-shipment-tracking.md)） |

- **QR 對應不另存 `QR#` 項目**：token 存在烘焙批次上，公開頁直接以 `v1/<token>.json` 物件提供。**不加 GSI2**：反向查詢用鄰接清單的邊。
  No `QR#` item and no GSI2; adjacency edges cover both directions.
- 訂單品項另有 `allocated_kg`、`roast_ids`（分配）；`→ROASTED` 需要全數分配到已烘焙的批次。

## 7. API 端點 / API Endpoints

| 方法 Method | 路徑 Path | Scope | 說明 |
|---|---|---|---|
| GET | `https://trace.<網域>/#<qr_token>`（靜態頁＋`v1/<token>.json`） | 匿名 | CloudFront 快取 5 分鐘；不經 API Gateway |
| POST | `/admin/roasts` | `brewline/roastery` | 建立烘焙批次並分配訂單（`Idempotency-Key` → 批次 ID） |
| PATCH | `/admin/roasts/{id}` | `brewline/roastery` | `ROASTED` → 產生 QR token |
| POST | `/admin/roasts/{id}/recall` | **只有** `brewline/admin` | 召回（只能一次） |
| POST | `/admin/products/{id}/restock` | `brewline/roastery` | 補貨（`expected_version` 樂觀鎖，上限 2000 kg） |
| GET | `/admin/trace?lot=｜roast=｜tenant=&order=` | `brewline/admin` 或 `roastery` | 雙向追溯（取代 v0.1 的 `/admin/trace/{entity_type}/{id}`） |

- 帶 `synthetic` 的呼叫者（模擬烘焙廠）只看得到、改得到模擬訂單與批次（ADR-031 D6）。

## 8. 公開回應欄位白名單 / Public Response Allow-list

投影 schema 2（`services/traceability/src/projection.ts`）：商品名稱；生豆批次的生產者（虛構）、國家、產區、海拔、品種、處理法、杯測、採收季；烘焙日期與烘焙度；召回提醒；`demo`（模擬資料）；`voyage`（`sea`：港口 code／name／country、船名、開航／抵達的台北日期、航跡 ≤ 100 點；`domestic`；`none`）；`attributions`（`sea` 時 UN/LOCODE、World Port Index）。

一律以白名單**建構**新物件，不是複製後刪減；沒有批次 ID、公斤數、租戶、訂單、建立者、貨運 ID、訂艙號、貨櫃號、船舶 ID（RSK-019）。v0.1 的 `voyage_summary`、`weather_summary` 改為 `voyage`（天氣延後）。
The projection is built from an allow-list; internal identifiers never appear.

### 8.1 首頁與範例批次 / Home and Samples（ADR-034）

- 沒有 token → 首頁：用途說明與 3 個範例批次（`#sample-ethiopia`、`#sample-colombia`、`#sample-taiwan`）。範例是**固定檔**（部署時發布），不是任何真實批次；欄位與公開投影完全相同（單元測試檢查），並標示示範資料。
- 其他 fragment（格式錯誤、不存在的範例名稱、查不到的 token）→ 顯示同一個「找不到」，防列舉行為不變（TRC-N-004）。**不提供批次清單**。
- 語言：每頁有「中文｜EN」；選擇存在瀏覽器（只存語言代碼），第一次依瀏覽器語言。
- 字體自帶在網站內（Noto Serif TC、Barlow Condensed 子集，SIL OFL 1.1），CSP 加 `font-src 'self'`，沒有第三方請求。商品名稱若有子集外的字，會退回系統字體，需要重做子集。

Without a token the page shows a home view with three fixed sample batches; every other fragment keeps the same not-found message.

## 9. 使用服務 / Services Used

CloudFront（固定費率 Free 方案，us-east-1 憑證與 web ACL）、WAF、S3（OAC）、Route 53、EventBridge、Lambda（投影、靜態頁發布）、DynamoDB；staff 端點經 API Gateway。

## 10. 驗收條件 / Acceptance Criteria

- [x] 隨機 token 查詢全部回同一個 404：2026-12-21 Dev 約 50 秒送 400 個（超過 WAF 門檻），**400 個都是 `404`＋同一個回應內容**；讀取路徑沒有 Lambda，所以不會有 Lambda 錯誤。原條件「10,000 個」從同一個 IP 做不到（第 300 個之後會被速率規則擋下），改以「超過門檻的探測」驗收（status §10.19）
- [x] 溯源頁回應中搜尋租戶 ID、Email、訂艙號、貨櫃號、船舶 ID，結果為 0（`verify-trace-stack.sh`）
- [x] 同一來源每 5 分鐘超過門檻的請求被 WAF 封鎖：2026-12-21 Dev 實測——超過門檻約 20 秒後首頁由 200 變 404；WAF sampled requests `BLOCK`（規則 `RateLimitPerIp`）、`BlockedRequests` 1；5 分鐘後自動解除。**封鎖有延遲**：本次突發的 400 個請求全部被放行（多 100 個），之後才開始擋；被擋時回應與 token 不存在相同（403 → 404），只能從 WAF 紀錄確認
- [x] 以任一訂單 ID 可追回到農場層級（smoke test：訂單 → 烘焙批次 → 生豆批次＋生產者）
