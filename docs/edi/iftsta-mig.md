# BrewLine IFTSTA 報文實作指引 / BrewLine IFTSTA Message Implementation Guide (MIG)

> 版本 Version：1.0（2026-12-13，P2d，ADR-032 D12）｜程式 Code：`services/shipment/src/edi/`（解析）、`services/simulator/src/edi.ts`（產生）
> 狀態與驗證 Status：`docs/landing-zone-status.md` §10.24

**限制 C-03**：本 MIG 只依 UNECE 公開的 UN/EDIFACT 目錄與代碼表、DCSA 公開標準自行設計。沒有使用任何公司、合作夥伴或廠商的 EDI 格式、對應規則、樣本檔或命名習慣。
**Constraint C-03**: This MIG is designed only from the public UNECE UN/EDIFACT directory and code lists and the public DCSA standard. No company, partner, or vendor EDI format, mapping, sample, or naming convention is used.

本文件只列出 BrewLine 實際使用的少數區段與代碼值；**不收錄、不改寫**目錄或代碼表的內容（見 §6 授權）。
This guide lists only the few segments and code values BrewLine uses; it does not reproduce or adapt the directory or code lists (see §6).

---

## 1. 範圍 / Scope

| 項目 | 內容 |
|---|---|
| 報文 | IFTSTA（International multimodal status report），UNTDID **D.24A** |
| 分支 | 只用 **SG5（以設備為主）**：一個檔案描述一個貨櫃的一個狀態 |
| 狀態 | 4 種整櫃設備事件（§4），對應 DCSA Track & Trace 2.2.0 的設備事件 |
| 方向 | 只收不發；沒有 CONTRL／APERAK 回覆 |
| 不包含 | 交換層（UNA、UNB、UNZ、語法識別碼）、其他報文、空櫃動態、轉運 |

**沒有交換層的原因**：服務區段（UNB／UNZ 等）由 ISO 9735 定義，ISO 9735 是付費標準，沒有免費的官方來源；依 C-03 不憑記憶或第三方資料撰寫。在本架構中，交換層的功能由 S3 物件（交換單位）、IAM（寄件者身分）與檔案 sha256（重複偵測）承擔。解析器保留日後加入 UNB／UNZ 的擴充點。

## 2. 語法約定 / Syntax Conventions（BrewLine 約定，不宣稱是 EDIFACT 預設值）

| 項目 | 約定 |
|---|---|
| 檔案 | 一個檔案＝**一個** `UNH…UNT` 報文；副檔名 `.edi`；上限 64 KiB |
| 字元 | ASCII 可列印字元的子集：`A–Z`、`a–z`（只用於名稱）、`0–9`、空格、`_`、`. , - ( ) / =`，以及分隔字元 `' + : ?`；其他字元 → `invalid_character` |
| 分隔字元 | 區段結束 `'`、資料元素 `+`、組成元素 `:`、跳脫 `?` |
| 換行 | 產生器輸出單行；解析器容許區段之間有 `\n`／`\r\n` |
| 時間 | DTM 格式碼 `203`（CCYYMMDDHHMM），**一律 UTC**；轉成 DCSA 時為 ISO 8601 `Z` |
| 雜湊 | 對整個檔案的位元組計算 sha256（檔案層冪等） |

## 3. 區段 / Segments（嚴格子集，順序固定）

| # | 位置（D.24A） | 區段 | 用法 | 使用的值 |
|---|---|---|---|---|
| 1 | 00010 | `UNH` | 報文參考號＋報文識別 | `IFTSTA:D:24A:UN` |
| 2 | 00020 | `BGM` | 文件名稱、文件號、功能 | `77`（consignment status report）、文件號、`9`（original） |
| 3 | 00030 | `DTM` | 文件簽發時間 → DCSA `eventCreatedDateTime` | `137`、`203` |
| 4 | SG1 00090 | `RFF` | 託運人參考號＝BrewLine 貨運 ID | `CU` |
| 5 | SG1 00090 | `RFF` | 運送人參考號＝訂艙號 → DCSA `documentReferences` `BKG` | `BN` |
| 6 | SG2 00120 | `NAD` | 運送人（虛構識別碼） | `CA` |
| 7 | SG2 00120 | `NAD` | 託運人（虛構識別碼；決定 synthetic，見 §5） | `CZ` |
| 8 | SG5 00200 | `EQD` | 貨櫃號、尺寸型別、重櫃 | `CN`；`22G1`＋`5`（ISO）；`5`（full） |
| 9 | SG8 00340 | `STS` | 狀態 | 類別 `1`；狀態代碼（§4）＋代碼表 `24`＋機構 `6` |
| 10 | SG8 00350 | `LOC` | 事件地點（UN/LOCODE） | `175`；機構 `6` |
| 11 | SG8 00360 | `DTM` | 事件時間 → DCSA `eventDateTime` | `334`、`203` |
| 12 | SG11 00450 | `TDT` | 主運送段、航次、運輸方式、船名 | `20`；航次號；`1`（maritime，Rec 19）；虛構船名 |
| 13 | 01200 | `UNT` | 區段數＋報文參考號 | 區段數必須是 `13`，參考號與 UNH 相同 |

- 出現上表以外的區段 → `unsupported_segment`。
- 船名只用虛構名（`Demo <鳥名>`）；**不放**船舶 ID。
- 檔案只存在 KMS 加密的私有 bucket；貨櫃號與訂艙號**不出現在日誌、事件、公開頁**。

結構示意（值為佔位，不是真實資料）：

```text
UNH+<ref>+IFTSTA:D:24A:UN'BGM+77+<doc-no>+9'DTM+137:<CCYYMMDDHHMM>:203'
RFF+CU:<shipment-id>'RFF+BN:<booking-ref>'NAD+CA+<carrier-id>'NAD+CZ+<consignor-id>'
EQD+CN+<container-no>+22G1::5+++5'STS+1+<status>:24:6'LOC+175+<UN/LOCODE>::6'
DTM+334:<CCYYMMDDHHMM>:203'TDT+20+<voyage-no>+1+++++:::<vessel-name>'UNT+13+<ref>'
```

## 4. 狀態對應 / Status Mapping

| Rec 24 Rev. 6.1 代碼 | DCSA 2.2.0 `equipmentEventTypeCode` | `emptyIndicatorCode` | 地點必須等於 |
|---|---|---|---|
| `386`（gate-in，重櫃） | `GTIN` | `LADEN` | 貨運的 POL |
| `390`（裝船，重櫃） | `LOAD` | `LADEN` | 貨運的 POL |
| `393`（卸船，重櫃） | `DISC` | `LADEN` | 貨運的 POD |
| `397`（gate-out，重櫃） | `GTOT` | `LADEN` | 貨運的 POD |

- `eventClassifierCode` 一律 `ACT`。其他狀態代碼 → `unsupported_status`。
- 離港、抵港（DCSA `DEPA`／`ARRI`）**不由 IFTSTA 帶入**，只由位置偵測器產生（單一來源）。
- DCSA 設備事件依 EVENT_DOMAIN 1.0.4 的必填欄位產生，不放 `transportCall`；`eventID` 是由（貨運、貨櫃、狀態、地點、事件時間）決定的 UUID（RFC 9562 v8），同一事件跨檔相同。

## 5. 驗證順序與原因代碼 / Validation Order and Reason Codes

| 階段 | 檢查 | 原因代碼 |
|---|---|---|
| 0 | 檔案大小 ≤ 64 KiB | `file_too_large` |
| 1 語法 | 字元集；分隔字元與跳脫；區段標籤；UNH／UNT 參考號一致；UNT 區段數 | `invalid_character`、`syntax_error` |
| 2 MIG | 報文識別 `IFTSTA:D:24A:UN`；區段子集與順序；必填元素；限定詞（§3）；狀態代碼（§4） | `unsupported_version`、`unsupported_segment`、`missing_element`、`unsupported_qualifier`、`unsupported_status` |
| 3 業務 | `CU` 對應的貨運存在；`BN`＝訂艙號、貨櫃號屬於該貨運；地點＝POL／POD；synthetic 一致（`NAD+CZ` 為 `BREWLINE-DEMO-SIM` 者是模擬檔，只能寫模擬貨運；`BREWLINE-DEMO` 是真實檔） | `reference_not_found`、`reference_mismatch`、`location_mismatch`、`synthetic_mismatch` |

- 原因代碼是固定列舉；錯誤訊息與通知**不含檔案內容**，只帶原因與檔案雜湊前 12 碼。
- 失敗的檔案搬到 `edi/quarantine/`，每檔通知一次；同一壞檔重送只搬檔、不再通知。
- 解析器**不強制事件先後**（延遲或亂序的檔照常寫入，由 API 依事件時間排序）。

## 6. 出處與授權 / Sources and Licenses

| 來源 | 版本 | 取得 | sha256 |
|---|---|---|---|
| UNTDID D.24A | 目錄 2024-10-09（status: standard）；`IFTSTA_D.24A` Revision 22（2024-11-19） | UNECE「UN/EDIFACT Directories」下載頁，`https://service.unece.org/trade/untdid/d24a/d24a.zip`（2026-12-07） | `d24a.zip`：`e3087d8bf214206a6b8815a44bdfd48eb32c5a63326c9491c2790cc5ec910d87` |
| UN/ECE Recommendation 24 代碼表 | Revision 6.1（UNECE 頁面標示，2026 年發布；檔案 `rec24_2026rev6.1.xlsx`） | UNECE「Code List Recommendations」頁（2026-12-07） | `63ff452655ea98a8098ff8988bc6aac260312952e1e5adbf184a1da71b5c0721` |
| UN/ECE Recommendation 19 | 第二版（TRADE/CEFACT/2001/19，2001-01-15） | 同上 | `eeead509a0037da569423bbf382f3bb6d2c8b9c0198ed0b6e1aea3479b694303` |
| DCSA Track & Trace | 2.2.0（EVENT_DOMAIN 1.0.4、DCSA_DOMAIN 1.0.3），Apache 2.0 | SwaggerHub `dcsaorg/DCSA_TNT/2.2.0`（2026-12-07） | — |

- **D.24A 授權**（目錄內 `LICENAGR.TXT`）：目錄有著作權，可在組織內使用；可轉發**原始檔**（須附授權）；**不得修改後散布**。因此本 repo **不提交**目錄檔、代碼表檔或其摘錄，只記錄版本、網址與 sha256；原始檔保存在維護者本機。
- 以上檔案都由官方下載頁取得；網路上第三方網站所稱的更新版本，官方下載頁沒有，不採用。
- 本專案是非商業作品集；所有識別碼（貨運、訂艙、貨櫃、船名、運送人、託運人）都是虛構的。
