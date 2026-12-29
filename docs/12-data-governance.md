# 12 資料治理 / Data Governance

> 相關文件 Related：[05 採購分析](05-module-procurement-analytics.md)｜[06 海運追蹤](06-module-shipment-tracking.md)｜[07 模擬器](07-module-simulator.md)｜[10 資安](10-security.md)
>
> **版本 Version**：v0.2（2026-12-21）。DS-02～06、08、11、12 與 §3、§5、§6 已由 P2d／P2e／P2f 依實作修改；本版補 DS-01、DS-07、DS-09、DS-10 與 §2（status §12）。

---

## 1. 外部資料來源與授權 / External Sources & Licenses

| 編號 ID | 來源 Source | 取得方式 Access | 授權重點 License terms | 出處標示 Attribution | 查證 Verified |
|---|---|---|---|---|---|
| DS-01 | aisstream.io | WebSocket，免費 API key（只在 Dev P2b-spike，2026-11-26～12-03） | **沒有正式使用條款**：官方 2023 年的留言表示目前沒有使用限制、沒有 SLA；BETA；只有岸基 AIS（非洲、南美覆蓋弱） | 依官方條款（未公開任何資料） | 部分 Partial；**不採用**（ADR-032 D2，2026-12-03：6 個出口港只有 PABLB 有資料、執行成功率 69%、連線 30%；stack 刪除、key 撤銷，資料 30 天生命週期刪除，status §10.22） |
| DS-02 | **IMF Primary Commodity Price System（PCPS）**：`PCOFFOTM`、`PCOFFROB`（US cents per pound；基準價為 ICO 紐約現貨價，IMF 換算月平均）。**取代 FRED** | SDMX 3.0 REST `api.imf.org/external/sdmx/3.0/data/dataflow/IMF.RES/PCPS/…`，**免 key**（2026-12-14 實測）；SDMX-JSON 2.0 | IMF Copyright and Usage：統計資料特別條款點名涵蓋 Primary Commodity Prices，允許下載、擷取、衍生、發布（須顯名、不破壞完整性、商業再利用要申請）；一般條款「系統化下載需書面許可」有模糊地帶 → 2026-12-14 寄信詢問，只收到導向 Copyright Clearance Center 的自動回覆（沒有人工回覆）→ **2026-12-28 依統計資料特別條款在 Prod 啟用**：非商業、每週一次官方 SDMX API 請求（46 列）、已顯名；IMF 日後若表示不同意 → 從 Prod `procurement.sources` 移除即可（未啟用的來源不留資源）；LLM 訓練需明確許可（DATA-003）。**FRED 不採用**：FRED 條款 (p) 禁止儲存、快取、併入資料庫（非商業也一樣），API 條款另禁 AI 用途 | 「Source: International Monetary Fund, Primary Commodity Price System (PCPS)」附連結；基準價來源 ICO | 是 Yes（2026-12-13／14；Prod 2026-12-28 啟用） |
| DS-03 | Open-Meteo Historical Weather（`archive-api`，**`models=era5`**） | REST，免 key；8 個代表點一次請求。**P2f 1991–2020 基準**：一次性回補 1990-12-02～2020-12-31、只取降雨、每點一個請求（每點約 10,988 ÷ 14 ≈ 785 次計次；回應沒有用量標頭）；2026-12 實測每點 3.6–24.98 秒、約 200 KB | 免費 API 只限非商業；每分鐘 600、每小時 5,000、每日 10,000、每月 300,000 次；資料 CC BY 4.0；上游 ERA5（© ECMWF／Copernicus，CC BY 4.0）；ERA5 延遲約 5–7 天。基準表是計算結果，只在內部 staff API 回傳（DATA-002） | 「Weather data by Open-Meteo.com」附連結；「ERA5 reanalysis, © ECMWF, Copernicus Climate Change Service, accessed via Open-Meteo」 | 是 Yes（2026-12-13） |
| DS-04 | ECB 參考匯率 | XML / CSV / SDMX，免 key | 可自由使用，須註明 ECB，修改要說明；「僅供參考」。**沒有 TWD、COP、ETB、KES → P2e 不實作** | 「Source: ECB statistics.」 | 是 Yes（2026-12-13，未使用） |
| DS-05 | 央行「銀行間市場新臺幣對美元收盤匯率」（data.gov.tw **7232**；原始資料台北外匯經紀） | WebAPI `cpx.cbc.gov.tw/api/OpenData/FTDOpenData_Day`，免 key；JSON，2008-01-02 起每個營業日一筆（metadata 的「每 1 年」與實際不符，以 API 為準） | **政府資料開放授權條款第 1 版**：任何目的、可修改與散布；**未依附件格式顯名則授權自始不生效**；依第 4.2 條，依 CC BY 4.0 使用亦屬符合 | 「中央銀行 銀行間市場新臺幣對美元收盤匯率（data.gov.tw/dataset/7232）。此開放資料依政府資料開放授權條款（Open Government Data License）進行公眾釋出…https://data.gov.tw/license」 | 是 Yes（2026-12-13） |
| DS-06 | 關務署進出口統計 | data.gov.tw **6053**（每月進出口**總值**，新臺幣千元，沒有 HS、國別）；HS 0901.11 只有互動查詢系統，沒有 API | 政府資料開放授權條款第 1 版；查詢系統的條款未確認 | 依授權條款標示 | 部分 Partial；**不採用**（P2f S2，2026-12-15：到岸成本、價格趨勢用不到進口量；沒有 API；手動上傳要多一套來源、表與 DQ） |
| DS-07 | CQI 杯測資料集 | GitHub / Kaggle | 程式 MIT；原始資料著作權屬 CQI，僅作分布參考 | README 註明 | 是 Yes（灰色地帶）；**實作未使用**：生豆批次是固定種子檔（`seed/lots.json`，8 批、虛構生產者），模擬器不依 CQI 分布抽樣（docs/07 SIM-F-002） |
| DS-08 | DCSA 標準（Track & Trace **2.2.0**；EVENT_DOMAIN 1.0.4、DCSA_DOMAIN 1.0.3） | 官網、SwaggerHub | Apache 2.0（3.0.0 先給會員，依 C-03 不用） | 文件註明版本 | 是 Yes |
| DS-09 | UN/LOCODE | UNECE 官網 | 授權文字不明確 → **只用種子檔的 10 個代碼**（`services/shipment/seed/ports.json`），並以 WPI 同一列的 UN/LOCODE 欄位交叉比對；不散布代碼表 | 公開頁 `attributions`：`UN/LOCODE`、publisher `UNECE`（`sea` 時，`services/traceability/src/voyage.ts`） | 部分 Partial（P2b，2026-11-21） |
| DS-10 | World Port Index（NGA Pub. 150，`UpdatedPub150.csv`） | NGA 官網（2026-11-21 網站維護中，由官方維護頁的下載連結取得；版本、Last-Modified、sha256 記在 status §2 與 `ports.json`） | 美國政府作品、**公有領域** | 公開頁 `attributions`：`World Port Index (Pub. 150)`、`NGA`、`public domain`（`sea` 時） | 是 Yes（P2b，2026-11-21） |
| DS-11 | UN/EDIFACT：UNTDID **D.24A**、UN/ECE Rec 24 **Revision 6.1**、Rec 19 第二版 | UNECE 官方下載頁（版本、網址、sha256 見 [MIG](edi/iftsta-mig.md) §6） | D.24A 有著作權：可在組織內使用、可轉發**原始檔**，**不得修改後散布** → 目錄與代碼表檔不進 repo，只引用實際使用的代碼 | MIG 註明版本與出處 | 是 Yes（P2d，2026-12-07） |
| DS-12 | GeoNames（經 Open-Meteo Geocoding API 查得）：每個生豆批次一個代表點（`services/procurement/seed/origins.json`） | REST，免 key（2026-12-13 查詢；結果固定在種子檔，執行時不再查） | CC BY 4.0；同名地點要人工確認（「Guji」「Huila」查到的是別處的村落 → 改用 Shakiso、Pitalito） | 「Location data based on GeoNames (CC BY 4.0) via Open-Meteo Geocoding API」 | 是 Yes（P2e） |
| DS-13 | Natural Earth 1:110m land（經 npm `world-atlas` 2.x 取得） | 開發時轉成固定檔 `services/traceability/site/land.json`（單一 SVG path，座標單位 0.1 度），執行時不再下載 | **公有領域** | 公開溯源頁航跡圖下方：`Natural Earth 1:110m (public domain)` | 是 Yes（2026-12-22） |

**使用規則 Usage rules**

| 編號 ID | 規則 Rule |
|---|---|
| DATA-001 | 標示「待確認」的來源，確認授權前不得上線 Prod / Unverified sources stay out of Prod |
| DATA-002 | 原始外部資料不提供對外下載，只呈現計算結果 / No raw redistribution |
| DATA-003 | DS-02（IMF PCPS；原 FRED）資料不送入 Bedrock、不用於模型訓練（IMF 條款：LLM 訓練需明確許可）/ IMF (formerly FRED) data never sent to Bedrock |
| DATA-004 | DS-07（CQI）只用於統計分布，不複製個別紀錄 / Distributions only |
| DATA-005 | 前端設「資料來源」頁集中列出所有出處 / Central attribution page |
| DATA-006 | 若專案商業化，DS-02（IMF 商業再利用要申請）、DS-03（Open-Meteo 付費方案）須改為付費方案或替換；DS-01 已不使用 / Replace on commercialization |

- DATA-001 實際套用：DS-01 只在 Dev spike；DS-02（IMF）Prod 原本等書面確認、不啟用；2026-12-28 依 IMF 統計資料特別條款啟用（config `procurement.sources`，見 DS-02）。

## 2. 資料分級 / Data Classification

| 等級 Class | 定義 Definition | 範例 Examples | 控制 Controls |
|---|---|---|---|
| `public` | 可公開顯示 / Publicly displayable | 溯源頁欄位、商品目錄 | 白名單輸出 |
| `internal` | 僅內部使用 / Internal only | 訂單、庫存、資料湖、成本資料 | KMS 加密、IAM 限制 |
| `pii` | 可識別個人 / Personally identifiable | 咖啡廳聯絡人姓名、Email、電話、地址 | 表層級 CMK＋**欄位層級 KMS 加密**（context `{tenant_id, field}`，ADR-029 D2）、最小化、日誌與事件不含個資 |

- **不做 Macie 掃描**：台北區域沒有 Macie（RSK-013）。改以設計層預防：個資只存 DynamoDB、不進資料湖與事件（DATA-011、DATA-012）。

即使所有個資都是模擬產生，仍依真實個資標準處理，以展示合規設計。
Even though all PII is synthetic, it is handled as real PII to demonstrate compliant design.

## 3. 資料保留 / Retention

| 資料 Data | 位置 Location | 保留 Retention | 機制 Mechanism |
|---|---|---|---|
| 訂單 Orders | DynamoDB | 帳號存續 + 2 年 | 帳號關閉時設定 TTL |
| 冪等紀錄 Idempotency records | DynamoDB | 24 小時 | TTL |
| 聯絡人 Contacts | DynamoDB | 帳號存續期間 | 刪除請求流程 |
| raw zone | S3 | 2 年（90 天後轉 Glacier IR） | Lifecycle |
| curated / analytics | S3 | 2 年 | Lifecycle（`analytics/origin_precip_normals/` 也是 730 天 → **2028-11 前重建**基準表，status §13） |
| Athena 查詢結果 Query results | S3 | 7 天 | Lifecycle |
| 應用日誌 App logs | CloudWatch Logs | 30 天（Prod） | Retention policy |
| 稽核日誌 Audit logs | Security 帳號 S3 | 1 年，Object Lock | Lifecycle + Lock |
| EDI 封存 EDI archive | S3 `edi/archive/` | 365 天（不轉 Glacier） | Lifecycle（P2d） |
| EDI 隔離 EDI quarantine | S3 `edi/quarantine/` | 90 天 | Lifecycle（P2d） |
| EDI 收件匣 EDI inbound | S3 `edi/inbound/` | 14 天（＝`shipment-dlq` 保留期，不留孤兒） | Lifecycle（P2d） |
| EDI 檔案標記 EDI file marker | DynamoDB `EDIFILE#` | 400 天 | TTL |
| 採購 raw Procurement raw | S3 `raw/<source>/` | Dev 30 天；Prod 90 天轉 Glacier IR、730 天刪除（同 raw zone） | Lifecycle（P2a 規則） |
| 採購快照 Procurement snapshots | S3 `curated/<table>/snapshot=<dt>/` | 730 天（每個快照都是完整的表；不依賴舊 raw） | Lifecycle（P2e） |
| DQ 隔離 Quarantine | S3 `quarantine/<source>/` | 90 天 | Lifecycle（P2a 規則） |

## 4. 個資處理 / PII Handling

| 編號 ID | 要求 Requirement |
|---|---|
| DATA-010 | 只收集訂貨必要欄位 / Collect only necessary fields |
| DATA-011 | 個資欄位不寫入日誌，Powertools Logger 設定遮罩 / Mask PII in logs |
| DATA-012 | 個資不進入資料湖；事件中以 `tenant_id` 代替 / No PII in data lake |
| DATA-013 | 提供刪除請求流程：刪除聯絡人、匿名化歷史訂單 / Deletion with order anonymization |
| DATA-014 | 個資不送入 Bedrock / No PII to Bedrock |

## 5. 資料血緣 / Data Lineage

每張 Glue 表格的 table properties 必須包含：

| 屬性 Property | 範例 Example |
|---|---|
| `source_id` | `DS-03` |
| `source_url` | 官方網址 / Official URL |
| `license` | `CC-BY-4.0, non-commercial` |
| `attribution_text` | `Weather data by Open-Meteo.com` |
| `ingested_by` | `brewline-prod-procurement-ingest`（P2e 實際名稱；三個來源共用一個函數） |
| `synthetic` | `false` |

模擬資料的表格標記 `synthetic=true`，避免與真實外部資料混淆。

```mermaid
flowchart LR
    SRC["External source<br/>DS-xx"] --> ING["Ingestion Lambda"]
    ING --> RAW["raw zone"]
    RAW --> DQ{"Data quality"}
    DQ -- "pass" --> CUR["curated zone"]
    DQ -- "fail" --> Q["quarantine/"]
    CUR --> AN["analytics zone"]
    AN --> UI["Dashboard with attribution"]
```

## 6. 資料品質規則 / Data Quality Rules

| 檢查 Check | 適用 Applies to | 失敗處理 On failure |
|---|---|---|
| 必要欄位非空 / Required fields not null | 全部 All | 隔離 Quarantine |
| 數值範圍 / Value range：咖啡 10–1,000 美分／磅；NTD/USD 20–50；降雨 0–500 mm／日、氣溫 −30～50 °C、`tmax ≥ tmin` | 價格、天氣、匯率 | 隔離 + 通知（`DataQualityFailed`） |
| 跳動 / Jump：NTD/USD 日變動 ≤ 5%；咖啡月變動 ≤ 50%（**只檢查最近 24 個月**：歷史是官方已發布的值，含真實極端行情，例：1994-07 +51%）；天氣不檢查 | 價格、匯率 | 隔離 + 通知 |
| 重複鍵 / Duplicate keys：值相同 → 去重；同鍵不同值 → `conflicting_duplicate` | 全部 | 去重 Dedupe／隔離 |
| 時間新鮮度 / Freshness：每日、10 天（央行、ERA5）；每月、最新月份 ≥ 本月 − 3（IMF） | 排程來源 | 通知（`DataStale`） |
| Schema 變更 / Schema drift：格式、單位（例：`mm`、`°C`、`USD`）、維度不符 | 外部 API | 擷取層隔離 + 通知（不進 raw） |

- 兩層：擷取層（zod）擋「讀不懂」，curate 層（SQL）擋「格式對但內容不合理」；系統錯誤（網路、5xx、權限）不算 DQ → 重試 → DLQ → 告警（ADR-032 補充 P2e D5）。
- 實作與驗證：status §10.25。
