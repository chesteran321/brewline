# 05 採購分析模組 / Procurement Analytics Module

> 需求前綴 Prefix：PRC｜優先階段 Phase：P2
> 相關文件 Related：[12 資料治理](12-data-governance.md)｜[06 海運追蹤](06-module-shipment-tracking.md)
> **實作狀態 Status**：P2e（2026-12-13～15，[status §10.25](landing-zone-status.md)，ADR-032 補充 P2e）完成資料管線：PRC-F-001～003、PRC-N-001～005。PRC-F-004～008 在 P2f。本文件已依 P2e 實作更新（2026-12-15）。

---

## 1. 目的 / Purpose

整合國際咖啡價格、匯率、產區天氣與台灣進口統計，協助內部人員判斷採購時機、試算到岸成本、監控生豆庫存老化。
Combine global coffee prices, FX rates, origin weather, and Taiwan import statistics to support buying decisions, landed-cost estimation, and green-coffee aging alerts.

## 2. 資料來源 / Data Sources

| 來源 Source | 頻率 Frequency | 用途 Use | 授權 License | 狀態 Status |
|---|---|---|---|---|
| IMF PCPS `PCOFFOTM`（Other Mild Arabicas）、`PCOFFROB`（Robustas），US cents per pound（DS-02） | 每月 Monthly（每週一擷取） | 阿拉比卡 / 羅布斯塔價格趨勢、到岸成本的 FOB 基準 | IMF 統計資料條款（須顯名）；**Prod 等 IMF 書面確認** | Dev ✅；Prod 待確認 |
| 央行 data.gov.tw 7232「銀行間市場新臺幣對美元收盤匯率」（DS-05） | 每個營業日 Business daily | USD→TWD 換算 | 政府資料開放授權條款第 1 版（須依附件格式顯名） | ✅ |
| Open-Meteo Historical Weather（ERA5，DS-03）＋GeoNames 代表點（DS-12） | 每日 Daily | 產區降雨、氣溫（每個生豆批次一點） | 非商業、CC BY 4.0（ERA5 © ECMWF） | ✅ |
| ~~FRED~~ | — | — | 條款禁止儲存、併入資料庫 → **不使用**（改向原始發布者 IMF） | 不採用 |
| ECB 參考匯率（DS-04） | — | — | 查證過，但沒有 TWD、COP、ETB、KES；到岸成本只需要 USD→TWD → **P2e 不做** | 不採用 |
| 關務署進出口統計（DS-06） | — | — | 6053 只有每月總值、HS 0901.11 沒有 API → **P2f 再決定**（手動上傳或不做） | 延後 |

詳細授權與查證日期見 [12 資料治理](12-data-governance.md)。

## 3. 功能需求 / Functional Requirements

| 編號 ID | 需求 Requirement | 優先 Priority | 實作服務 Implemented by | 驗證 Verified by |
|---|---|---|---|---|
| PRC-F-001 | 依排程抓取各外部資料並存入 raw zone / Scheduled ingestion to raw zone | Must | EventBridge Scheduler（每來源一個）、單一擷取 Lambda、S3 `raw/<source>/dt=`（正規化 JSONL、最近視窗；`backfill` 寫完整歷史） | ✅ 自然排程（央行 12-14、天氣 12-15） |
| PRC-F-002 | 轉換為 Parquet 寫入 curated zone / Transform to Parquet | Must | S3 事件 → 預設 bus 規則 → Step Functions Standard（沒有 Lambda）→ **Athena UNLOAD** 快照分區 `snapshot=<dt>`（ADR-032 D3／D4，取代 pyarrow） | ✅ 重跑 checksum 不變 |
| PRC-F-003 | 資料品質檢查：缺值、重複、範圍異常，失敗則隔離 / Data quality gates with quarantine | Must | **兩層**：擷取層 zod（格式、單位）、curate 層 SQL（空值、日期、範圍、衝突重複、跳動）→ `quarantine/`＋`DataQualityFailed` → `ops-alerts`；每日新鮮度 → `DataStale` | ✅ Dev 注入三種（每來源） |
| PRC-F-004 | 到岸成本試算：FOB + 海運 + 保險 + 關稅 + 匯率 / Landed-cost calculator | Must | API Gateway、Lambda | 單元測試（已知案例 known cases） |
| PRC-F-005 | 價格趨勢儀表板：12 / 36 個月走勢、與移動平均比較 / Price trend dashboard | Must | Athena、前端圖表 | 畫面檢查 |
| PRC-F-006 | 產區天氣風險指標：近 30 天降雨偏離歷史平均 / Origin weather anomaly | Should | Athena、Lambda | 回測 |
| PRC-F-007 | 生豆庫存老化提醒：入庫超過 N 個月提醒 / Green-coffee aging alert | Should | EventBridge Scheduler、Lambda、SNS | 排程測試 |
| PRC-F-008 | 每個圖表顯示資料來源與出處標示 / Source attribution on every chart | Must | 前端 Frontend | 畫面檢查 |

## 4. 非功能需求 / Non-Functional Requirements

| 編號 ID | 需求 Requirement | 目標 Target |
|---|---|---|
| PRC-N-001 | 外部 API 呼叫遵守速率限制，具退避重試 / Respect rate limits with backoff | 每來源每天最多 1 次請求（Open-Meteo 8 點一次請求；官方非商業上限每日 10,000）；失敗由 Lambda 非同步重試 2 次 → `procurement-dlq` |
| PRC-N-002 | 單次 Athena 查詢掃描上限 / Per-query scan cap | Prod 1 GB、Dev 100 MB（workgroup 強制，Dev 實測 `CANCELLED`） |
| PRC-N-003 | 擷取作業冪等：重跑同一日期不產生重複資料 / Idempotent ingestion | 快照分區重建：先刪 `snapshot=<dt>/`，再以「上一個快照 ∪ 當天 raw、同鍵取最新」UNLOAD（重跑 checksum 不變） |
| PRC-N-004 | 原始資料不對外提供下載 / No redistribution of raw data | 資料湖私有 Private bucket；日誌不記回應內容 |
| PRC-N-005 | API key 不得出現在程式碼或環境變數 / No keys in code or env vars | P2e 三個來源都不需要 key；需要時放 SSM SecureString |

## 5. 到岸成本公式 / Landed-Cost Formula

```text
landed_cost_twd_per_kg =
  ( fob_usd_per_lb × 2.20462
    + freight_usd_per_kg
    + insurance_rate × fob_usd_per_kg )
  × (1 + import_duty_rate)
  × usd_twd_rate
```

| 參數 Parameter | 來源 Source |
|---|---|
| `fob_usd_per_lb` | IMF PCPS 價格（美分／磅 ÷ 100）+ 品質溢價（使用者輸入）/ IMF PCPS (US cents/lb ÷ 100) + user premium；Prod 在 IMF 確認前由使用者輸入 |
| `freight_usd_per_kg` | 使用者輸入或預設值 / User input or default |
| `insurance_rate` | 預設 0.3%，可調整 / default, adjustable |
| `import_duty_rate` | 使用者輸入，需自行查詢最新稅則 / User input; verify current tariff |
| `usd_twd_rate` | 央行 7232 收盤匯率（`fx_usd_twd_daily`）/ CBC closing rate |

## 6. 資料湖表格 / Data Lake Tables（Glue Catalog）

| 表 Table | 分區 Partition | 主要欄位 Key columns | 狀態 Status |
|---|---|---|---|
| `brewline_raw.procurement_{cbc_fx,open_meteo,imf_pcps}` | `dt`（取得的 UTC 日） | 全部 string（原始值）＋`ingest_source`、`retrieved_at`、`source_url`、`backfill`、`injected` | ✅ P2e（IMF 只在 Dev） |
| `brewline_curated.coffee_price_monthly` | `snapshot` | series, month, usc_per_lb, retrieved_at | ✅ P2e（只在 Dev） |
| `brewline_curated.fx_usd_twd_daily` | `snapshot` | obs_date, ntd_per_usd, retrieved_at | ✅ P2e |
| `brewline_curated.origin_weather_daily` | `snapshot` | lot_id, geonameid, obs_date, precip_mm, tmax_c, tmin_c, retrieved_at | ✅ P2e |
| `analytics.weather_anomaly` | — | month, precip_anomaly_pct | P2f |
| ~~`curated.tw_trade_monthly`~~ | — | — | 不建（關務署延後） |

- 由 CDK 定義（L1）、partition projection、不用 crawler；Parquet 由 UNLOAD 產生。讀取最新資料：`WHERE snapshot = (SELECT max(snapshot) FROM …)`。
- 原規格的 `year`／`region/year/month` 分區改為 `snapshot`：UNLOAD 的目的地要是空的，以快照分區重建才能冪等，也讓 IMF 的回溯修正自然生效（ADR-032 補充 P2e D4）。
- 每張表的 Glue table properties 記錄 `source_id`、`source_url`、`license`、`attribution_text`、`ingested_by`、`synthetic`（[12 §5](12-data-governance.md)）。

## 7. 使用服務 / Services Used

EventBridge Scheduler、Lambda、S3、EventBridge、Step Functions、Glue Data Catalog、Athena、SQS（DLQ）、SNS（`ops-alerts`）；P2f 加 API Gateway。

## 8. 驗收條件 / Acceptance Criteria

- [ ] 連續 30 天排程無遺漏，失敗會在 15 分鐘內發出告警（P2e 起觀察；失敗 → `procurement-dlq` 告警、DQ 失敗與過期 → 事件通知）
- [x] 刻意注入格式錯誤資料，進入 `quarantine/` 而非 curated zone（P2e：三個來源 × 三種注入，Dev 2026-12-14）
- [ ] 到岸成本試算與手算結果誤差 < 0.1%（P2f）
- [x] Athena 超過上限的查詢被拒絕（Dev 100 MB 實測 `CANCELLED`；Prod 設定值 1 GB）
