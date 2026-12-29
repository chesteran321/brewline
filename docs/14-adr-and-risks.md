# 14 架構決策紀錄與風險清單 / ADRs & Risk Register

> 相關文件 Related：[01 架構](01-architecture.md)｜[11 成本](11-cost-governance.md)

---

## Part A：架構決策紀錄 / Architecture Decision Records

狀態 Status：Accepted（已採用）、Proposed（待定）、Superseded（已取代）

### ADR-001 Serverless 優先 / Serverless First

- **狀態 Status**：Accepted
- **背景 Context**：年度預算 USD 300、單人維運，流量低且不規律。
- **決策 Decision**：運算以 Lambda、Step Functions 為主，不使用 ECS、EKS、EC2。
- **後果 Consequences**：閒置成本趨近 0、無需修補作業系統；代價是冷啟動延遲與 15 分鐘執行上限。長時間作業以拆分或 Step Functions 處理。

### ADR-002 自建 Landing Zone，不用 Control Tower / Self-built Landing Zone

- **狀態 Status**：Accepted
- **背景 Context**：Control Tower 會在各帳號部署 Config 等資源，成本隨帳號數倍增。
- **決策 Decision**：以 Organizations + CDK 自建同等控制（SCP、RCP、組織 CloudTrail、委派管理員）。
- **後果 Consequences**：成本可控、可展示底層理解；代價是需自行維護漂移偵測，且缺少 Account Factory。

### ADR-003 Lambda 不放 VPC、不使用 NAT Gateway / No VPC, No NAT

- **狀態 Status**：Accepted
- **背景 Context**：NAT Gateway 每月固定費用即可能吃掉年度預算一大部分；工作負載只使用 AWS 託管服務與公開 API。
- **決策 Decision**：Lambda 不連接 VPC；以 IAM、資源政策、RCP 資料邊界取代網路隔離。
- **後果 Consequences**：省下 NAT 與 Interface Endpoint 費用；代價是無法使用需 VPC 的服務（如 RDS 私有子網）。若未來需要，改用 Gateway Endpoint 並重新評估。

### ADR-004 單區部署，可用性目標 99.5% / Single Region, 99.5% Availability

- **狀態 Status**：Accepted
- **背景 Context**：多區主動備援（Global Tables、雙區 API）會使成本與複雜度倍增。
- **決策 Decision**：Prod 單區（**ap-east-2**，ADR-009）；DR 以 IaC 重建 + PITR 還原，RTO 4 小時。演練區 **ap-northeast-1**（Prod 帳號、`env=drill`，演練前暫時放寬 `scp-region-restrict`，ADR-033）。
- **後果 Consequences**：符合預算；以半年一次的跨區演練驗證 RTO（第一次排在 2027-01，RB-DR-01）。擴展路徑見 [01 §10](01-architecture.md)。
- **更正（2026-12-21）**：v0.1 寫 Prod 在 ap-northeast-1、演練在 ap-southeast-1，實際依 ADR-009 與 status §2。

### ADR-005 WAF 採 CloudFront 固定費率 Free 方案 / WAF via CloudFront Flat-rate Free Plan

- **狀態 Status**：Accepted
- **背景 Context**：按量計費的 WAF 每月至少數美元；固定費率 Free 方案內含 WAF、DDoS 防護、DNS、TLS 憑證，且無超額費用。
- **決策 Decision**：單一 CloudFront distribution 使用 Free 方案；帳號須為 Paid plan（Free plan 帳號不能使用固定費率方案）。
- **後果 Consequences**：邊緣安全成本為 0、同時降低錢包阻斷風險；代價是 WAF 規則上限 5 條、每月 100 萬次請求額度。

### ADR-006 模擬付款，排除 PCI DSS 範圍 / Mock Payments, PCI Out of Scope

- **狀態 Status**：Accepted
- **背景 Context**：處理卡號將使整個平台落入 PCI DSS 範圍。
- **決策 Decision**：付款以介面抽象化並以模擬實作；不接觸任何卡號。
- **後果 Consequences**：合規範圍大幅縮小；未來可替換為託管結帳頁（hosted checkout）的金流服務，仍不接觸卡號。

### ADR-007 AIS 取樣而非串流 / AIS Sampling over Streaming

- **狀態 Status**：Superseded（2026-12-03）by ADR-032 D1／D2：公開頁改用模擬航程；aisstream 只做 Dev 7 天 spike，結論不採用（status §10.22）。以下保留原決策供參考。
- **背景 Context**：串流需常駐連線（EC2 或容器）或 Kinesis，皆有固定成本；作品集不需秒級即時性。
- **決策 Decision**：每 15 分鐘以 Lambda 連線 2–3 分鐘取樣。
- **後果 Consequences**：用量落在 Lambda 永久免費額度內；代價是位置資料延遲最高約 20 分鐘，部分短暫靠港可能漏偵測。

### ADR-008 安全服務啟用範圍 / Security Services Scope

- **狀態 Status**：Accepted（2026-12-03，試用期實測後定案；原 Proposed）
- **背景 Context**：GuardDuty、Security Hub、Config 成本隨帳號與用量變動，試用期（2026-11-09 起 30 天）可能低估正式費用；依 [11 §7](11-cost-governance.md)，推估年費超過 USD 90 才縮減。
- **決策 Decision**：
  - **GuardDuty**：全部 4 個帳號，ap-east-2＋us-east-1（委派管理員 Security）；S3 保護只開台北；不開 EBS Malware、Runtime、EKS、RDS、Lambda、AI Protection 等擴充。管理帳號 EBS Malware 是已知例外（無法停用；沒有 EC2，費用 0）。
  - **Security Hub CSPM**：只有 Prod 啟用 FSBP v1.0.0；Security 帳號是委派管理員，**不啟用任何標準**；Dev、Management 不訂閱。
  - **Config**：Prod 連續記錄（57 種，`Config.1`；**2026-12-21 加 `AWS::SQS::Queue`、`AWS::AutoScaling::LaunchConfiguration` → 59 種**，FSBP 新控制項 `SQS.3`、`AutoScaling.3` 需要，ADR-033）、Dev 每日記錄 8 種；Security、Management 不記錄。
  - **E2**：Dev Config 維持每日記錄，2027-01-05 月度檢視時依 12 月費用再評估。
- **實測（2026-12-03）**：GuardDuty 過去 30 天預估每月約 USD 0.75（台北 0.62、us-east-1 0.13）→ 每年約 9；CSPM Prod 約 70 次 `ComplianceCheck`／天（USD 0.001／次）→ 約 25；Config 11 月 Prod 0.98、Dev 1.48 → 約 12、18。合計每年約 **USD 64**，低於門檻 USD 90（status §7–§9）。
- **更正（E1）**：Security 帳號的 CIS v1.2.0、FSBP 原以為已停用，實際仍啟用（停用被 `scp-baseline` 擋下、沒有讀回）→ 每天約 32 次評估（每年約 11.5，更正前合計約 76）。2026-12-03 暫時放寬 SCP 約 6.5 分鐘停用並還原（status §9）。
- **後果 Consequences**：安全服務約占年度預算 USD 300 的 21%。新增帳號或區域、Dev 部署頻率提高時重新估算；若超過門檻，依 11 §7 的順序縮減。停用類的操作一律讀回確認。
- **替代方案 Alternatives considered**：Security 帳號保留 FSBP（彙整帳號本身沒有工作負載，評估項目多為帳號基線，已由 SCP 預防）；Dev 開 CSPM（Dev 只有模擬資料，同一份 IaC 已在 Prod 評估）；Config 記錄全部類型（依設定項目計費，Prod 已依 `Config.1` 擴充到 57 種）。

### ADR-009 主要區域選擇 / Primary Region Selection

- **狀態 Status**：**Accepted**（P0 查證後定案；原 Proposed、暫定 ap-northeast-1）
- **背景 Context**：東京區域服務完整；台北區域（ap-east-2）延遲最低，但服務可用性與價格需確認。
- **決策 Decision**：主要區域 **ap-east-2（台北）**；全域服務 us-east-1（CloudFront 憑證與 web ACL、帳單）；DR 演練 ap-northeast-1（平時被 SCP 拒絕）。查證結果：本專案 28 項服務 27 項可用，Macie 除外（RSK-013）。
- **後果 Consequences**：`scp-region-restrict` 只允許 ap-east-2、us-east-1。台北的限制與因應（Macie、CloudShell、Security Hub finding aggregator、EventBridge Pipes／Archive、Config 不記錄 IAM 與 ApiGatewayV2、CDK 內建區域資料誤判）記在 status §2；新增資源類型前用 `describe-type` 初篩、Dev 測試 stack 實測。

### ADR-010 DynamoDB 單表 + IAM 層租戶隔離 / Single Table with IAM Tenant Isolation

- **狀態 Status**：Accepted
- **背景 Context**：每租戶一張表在成本與維運上不可行；僅靠程式碼過濾風險高。
- **決策 Decision**：單表設計，租戶資料以 `TENANT#` 前綴分割，搭配 STS session tag 與 `dynamodb:LeadingKeys` 強制隔離。
- **後果 Consequences**：資料層強制隔離；代價是每個請求多一次 AssumeRole（可快取憑證降低延遲）。

### ADR-011 模擬器經由公開 API 寫入 / Simulator Writes via Public API

- **狀態 Status**：Accepted
- **背景 Context**：直接寫資料庫較快，但無法驗證驗證、限流、隔離等路徑。
- **決策 Decision**：模擬器以專屬 Cognito 群組帳號呼叫公開 API。
- **後果 Consequences**：模擬流量同時是持續性的端到端測試；代價是佔用 API 限流額度（上限 50%）。

### ADR-012 帳號採 Paid plan / Paid Plan Account

- **狀態 Status**：Accepted
- **背景 Context**：Free plan 帳號在期滿時會被關閉，且不能使用 CloudFront 固定費率方案；Organizations 成員帳號也不適用 Free plan 福利。
- **決策 Decision**：Management 帳號以 Paid plan 建立，依靠 Budgets 與 SCP 控制成本。
- **後果 Consequences**：可長期運作並使用全部服務；成本控制責任完全落在本專案的治理設計上。

### ADR-013 Identity Center 單一區域 / Single-region Identity Center

- **狀態 Status**：Accepted
- **決策 Decision**：IAM Identity Center 只在 ap-east-2（組織執行個體）。
- **後果 Consequences**：不用多區域（需要多區域 KMS CMK，每年約 USD 24）；區域故障時以管理帳號 break-glass 使用者登入（RB-SEC-03）。

### ADR-014 CloudTrail 用 SSE-S3 / CloudTrail with SSE-S3

- **狀態 Status**：Accepted
- **決策 Decision**：組織 trail 的日誌 bucket 用 SSE-S3，不用 KMS。
- **後果 Consequences**：KMS 每個日誌檔一次請求、持續計費；保護改由跨帳號存放（Security 帳號）＋Object Lock GOVERNANCE 365 天＋`scp-baseline` 保護 bucket 設定達成。

### ADR-015 Security Hub CSPM 用本機組態 / CSPM Local Configuration

- **狀態 Status**：Accepted
- **決策 Decision**：Security 帳號為委派管理員，使用本機組態，不用中央組態。
- **後果 Consequences**：台北不支援 finding aggregator，不能當主區域；改用 us-east-1 當主區域會把政策套到 us-east-1、造成 Config 未啟用的失敗項。標準逐帳號啟用（只有 Prod FSBP）。

### ADR-016 CDK cfn-exec 使用預設 Admin / Default Admin for CDK Execution Role

- **狀態 Status**：Accepted
- **決策 Decision**：CDK bootstrap 的 `cfn-exec-role` 使用預設 AdministratorAccess。
- **後果 Consequences**：作品集取捨；仍受 SCP 限制。正式環境應改為自訂最小權限。

### ADR-017 Landing Zone 步驟 5–12 以主控台／CLI 手動建置 / Manual Landing Zone Steps 5–12

- **狀態 Status**：Accepted；P3 起部分改由 `infra/landing-zone` 管理（ADR-033）
- **決策 Decision**：為學習目的，Landing Zone 步驟 5–12（成員帳號、SCP／RCP、Budgets、CloudTrail、GuardDuty、Config、Security Hub、OIDC、bootstrap）以主控台與 CLI 建置，偏離 P-04。
- **後果 Consequences**：每一步記錄在 status，以讀回比對與正向＋反向測試驗證；之後可以 CDK 匯入或重建。P3 匯入了 GitHub OIDC，新建了 Security 帳號偵測資源；SCP、RCP、Budgets、Identity Center、Config recorder 仍是手動。

### ADR-018 共用資料層：每帳號 1 把 CMK + DynamoDB 單表（TableV2）/ Shared Data Layer: One CMK per Account + Single Table (TableV2)

- **狀態 Status**：Accepted（2026-11-11）
- **背景 Context**：訂貨、溯源、模擬器都依賴同一張表與同一把金鑰；表的 key schema、CDK construct 類型、金鑰 alias 之後很難改（改了需重建或 retain + `cdk import`），應在獨立的小 PR 先決定。
- **決策 Decision**：
  - Stack `brewline-<env>-data`：KMS 對稱 CMK `alias/brewline-<env>-data`（年度自動輪替）＋ DynamoDB `brewline-<env>-core`。
  - 使用 CDK `TableV2`（合成為 `AWS::DynamoDB::GlobalTable`），保留日後東京 DR 演練加 replica 的彈性，且不需 custom resource。
  - 鍵名用通用 `pk` / `sk`（String）；實體型別寫在值裡。GSI 與 Streams 延後到需要的模組 PR（CloudFormation 每次更新只能新增一個 GSI）。
  - **修訂（2026-11-13，A3a）**：開啟 Streams `NEW_AND_OLD_IMAGES`，作為事件來源（A3 決策 D1：Streams → Lambda → EventBridge；台北沒有 EventBridge Pipes）。Stream ARN 發布到 SSM `/brewline/<env>/data/table-stream-arn`。之後**不要修改 view type**（GlobalTable 有多個 replica 時無法修改）。
  - On-demand 加最大吞吐量上限（COST-005）：Dev 50 / 25、Prod 200 / 100 RRU / WRU；TTL 屬性 `expires_at`。
  - Prod：刪除保護、RETAIN、終止保護；Dev：可刪除，金鑰等待期 7 天。
  - 其他 stack 由 SSM 參數 `/brewline/<env>/data/*` 取得名稱與 ARN，不用 CloudFormation Export。
  - 資料表標記 `data-class=pii`（之後會存聯絡人）。本階段為**表層級** SSE-KMS；欄位層級加密於訂貨模組決定。
  - **修訂（2026-11-12，訂貨 A1a）**：新增唯一一個**多用途 GSI**（overloaded GSI）`gsi1`，鍵 `gsi1pk`／`gsi1sk`（String），projection ALL，sparse（只有帶 `gsi1pk` 的項目會進索引）。用途由值決定：商品目錄 `CATALOG`／`PRODUCT#<id>`（A1）、訂單狀態 `STATUS#<status>`／`<ts>`（A2，取代 03 §6 的專用 GSI1）。GSI 的 on-demand 最大吞吐量**明確設成與資料表相同**：CDK 未設定時 template 不帶上限（= 索引不受限）；寫入上限也不可低於資料表，否則 GSI 反壓會連帶節流資料表寫入。
- **後果 Consequences**：
  - 費用約 USD 1／月／帳號（KMS key）；第一次、第二次輪替後各加 USD 1／月，每把上限 USD 3／月。
  - cdk-nag `AwsSolutions-DDB3` 只檢查 `CfnTable`，對 `CfnGlobalTable` 視為不適用 → 以自訂 `DataProtectionChecker` Aspect 補上（PITR、CMK、Prod 刪除保護），違規即 synth 失敗。
  - `CfnGlobalTable` 不是 ITaggable（標籤在 `Replicas[].Tags`），`RequiredTagsChecker` 已改為逐一檢查 replica，並要求資料資源帶 `data-class`。
  - 金鑰被停用或排程刪除時，資料表會無法存取；Prod 金鑰等待期 30 天、RETAIN。

### ADR-019 Dev 也開啟 PITR / PITR Enabled in Dev

- **狀態 Status**：Accepted（2026-11-11）；取代 02 §3「Dev PITR 關閉」
- **背景 Context**：PITR 依表大小計費（約 USD 0.20／GB-月），Dev 表只有 KB 等級；關閉反而需要 cdk-nag／自訂檢查的例外。
- **決策 Decision**：Dev、Prod 都開 PITR，保留 35 天。
- **後果 Consequences**：費用約 0；不需要任何例外；可在 Dev 練習 PITR 還原（RB-DR 相關演練）而不碰 Prod。

### ADR-020 A1 不掛 WAF，改以分層限流防範錢包阻斷 / No WAF in A1; Layered Throttling Against Denial of Wallet

- **狀態 Status**：Accepted（2026-11-12，訂貨 A1）；修訂 09 §1.2、03 §10、10 SEC-050 的「登入與註冊套用 WAF 速率規則」
- **背景 Context**：HTTP API 不能直接掛 WAF。三個選項：(A) CloudFront（固定費率 Free 方案，含 WAF）放在 API 前面；(B) Cognito user pool 掛 regional WAF；(C) 暫不掛 WAF。關鍵事實：登入與註冊呼叫的是 **Cognito 自己的端點**，不經過我們的 CloudFront；execute-api 預設網址也能**繞過** CloudFront。Regional WAF 每個 web ACL 約 USD 5／月加規則費，Dev＋Prod 一年約 USD 190，超過年度預算的 60%。A1 沒有前端。
- **決策 Decision**：A1 採 **C**，以分層控制取代：
  1. 不開放自助註冊（ADR-022）→ 註冊端點的攻擊面消失；
  2. JWT authorizer：未登入或簽章無效的請求在 Gateway 回 401，不叫起 Lambda；
  3. Scope 授權：越權請求在 Gateway 回 403；
  4. Stage 預設限流：Dev 10／20、Prod 50／100 req/s（COST-003）；
  5. Lambda 保留併發：API 函數 Dev 5、Prod 10（COST-004）；
  6. DynamoDB 最大吞吐量（COST-005）、Budget Actions、成本異常偵測。
  做前端時改採 **A**（CloudFront 同網域 `/api/*` → 也不需要 CORS），並同時評估 API 自訂網域＋`disableExecuteApiEndpoint`，才能關閉繞過路徑。
- **後果 Consequences**：費用 0；沒有 IP 層級規則（RSK-014）。API Gateway 官方文件沒有明確說明被拒絕的請求是否計費，保守視為計費：HTTP API 每 1M 請求約 USD 1。新增 `ApiGuardrailsChecker`：每條路由必須 JWT＋至少一個 scope，每個 stage 必須有 access log 與限流。
- **替代方案 Alternatives considered**：A（現在沒有東西可以保護，且無法涵蓋 Cognito 端點與 execute-api 繞過）；B（成本過高）。

### ADR-021 API 類型：HTTP API / API Type: HTTP API

- **狀態 Status**：Accepted（2026-11-12，訂貨 A1）
- **背景 Context**：REST API 支援 WAF、usage plan（每用戶端限流）、請求驗證、快取；HTTP API 較便宜（約 USD 1 vs 3.5／1M 請求）、延遲較低、內建 JWT authorizer 並可依 scope 授權。Config 已記錄 `AWS::ApiGatewayV2::*`（status §8）。
- **決策 Decision**：HTTP API，單一 `$default` stage（auto deploy），Lambda proxy integration（payload 2.0）。不開 CORS（A1 沒有前端）。Access log 為 JSON，**不記錄 token、標頭與 query string**。
- **後果 Consequences**：
  - **ORD-N-003「每租戶 10 req/s」無法用 HTTP API 原生達成**（只有 stage 與路由層級限流）→ A2 決定：應用層計數、改為每路由限流，或接受限制。
  - 不能直接掛 WAF（見 ADR-020）。
  - 輸入驗證在 Lambda（zod），不是 Gateway。
- **替代方案 Alternatives considered**：REST API（功能較多，但本專案需要的 WAF 與 usage plan 都要額外成本，且需修改 Config 記錄類型）。

### ADR-022 身分層：Cognito Essentials、以 scope 授權、`custom:tenant_id` / Identity: Cognito Essentials, Scope-based Authorization, `custom:tenant_id`

- **狀態 Status**：Accepted（2026-11-12，訂貨 A1b）；取代 09 §1.3 的「Lite」與「staff 群組強制 TOTP」
- **背景 Context**：A1 的 HTTP API 用 JWT authorizer；授權要在 Gateway 完成（越權請求不叫起 Lambda），A2 的租戶隔離需要 access token 帶 `tenant_id`。Cognito 預設 access token 只有群組，沒有自訂屬性；修改 access token 需要 pre token generation 觸發器 V2，只有 Essentials／Plus 可用。Lite 與 Essentials 都有每月 10,000 MAU 免費額度（以帳號或 organization 計），Plus 沒有。
- **決策 Decision**：
  - Stack `brewline-<env>-auth`（module `identity`），與 API stack 分開：user pool 有狀態，Prod 刪除保護、RETAIN、終止保護。
  - 方案 **Essentials**；不開放自助註冊（`AllowAdminCreateUserOnly`，配合 ORD-F-001 由內部人員開通）；Email 登入；密碼 ≥ 12 字元含大小寫、數字、符號，禁止重複最近 5 組。
  - 群組 `cafe`、`simulator`、`staff`。**pre token 觸發器（V2）把群組轉成 access token 的 scope**：`cafe`／`simulator` → `brewline/catalog.read`；`staff` → `brewline/catalog.read`＋`brewline/admin`。對照表在 `services/identity/src/scopes.ts`，CDK 與 Lambda 共用。
  - 自訂屬性 **`custom:tenant_id`**（String，1–64，mutable），格式 `t_<ULID>`；觸發器檢查格式後以 `tenant_id` claim 放進 access token。**任何 app client 的 writeAttributes 都不含它** → 只有管理員 API 能設定。
  - 一律 fail closed：同時屬於 staff 與 cafe／simulator、缺 tenant_id 或格式錯誤 → 不加任何 scope（登入成功但 API 回 403）。
  - MFA：Cognito 只能整個 pool 設定，**無法只對 staff 強制** → OPTIONAL、只開 TOTP（不開 SMS，沒有 SNS 角色）；部署後驗證腳本偵測「已啟用的 staff 帳號沒有 TOTP」並讓 CI 失敗（偵測性控制）。
  - App client：`web`（SRP＋refresh、無 OAuth／hosted UI、token 撤銷、不洩漏帳號是否存在）；Dev 另有 `smoke-test`（`ADMIN_USER_PASSWORD_AUTH`，只能以 IAM 身分呼叫，供 A1c smoke test）。Access／ID token 60 分鐘、refresh 7 天。
  - **修訂（2026-11-13，A2a）**：Access／ID token 改為 **15 分鐘**（RSK-015）；`cafe`／`simulator` 加上 `brewline/orders.read`、`brewline/orders.write`；`staff` 不屬於任何租戶，**不給**訂單 scope（跨租戶的訂單端點在 A3）。
  - 其他 stack 由 SSM `/brewline/<env>/auth/{user-pool-id,user-pool-arn,web-client-id,issuer[,smoke-test-client-id]}` 取得。
- **後果 Consequences**：
  - 費用 0（MAU 遠低於免費額度）。
  - cdk-nag 例外：`AwsSolutions-COG2`（MFA 非 REQUIRED，原因如上）、`AwsSolutions-COG8`（Plus 方案沒有免費額度）。預期 Security Hub CSPM FSBP `Cognito.1`（威脅防護）會失敗，列為已接受的 finding。
  - `custom:tenant_id` 之後**不能刪除、改名或修改長度限制**。
  - JWT authorizer 只檢查簽章與期限，**不檢查撤銷**：停用帳號或 GlobalSignOut 後，舊 access token 在到期前（最多 60 分鐘）仍可呼叫 API（RSK-015）。群組變更在下次 refresh 時生效。
- **替代方案 Alternatives considered**：Lite（無法自訂 access token，只能在每個 Lambda 檢查群組，越權請求仍會叫起 Lambda）；Plus（威脅防護，但沒有免費額度）；用 ID token 授權（ID token 不是給 API 用的，且沒有 scope）；Lambda authorizer（每個請求多一次 Lambda 呼叫與延遲）。

### ADR-023 Node.js 24：本機、CI、Lambda 一致 / Node.js 24 Across Local, CI and Lambda

- **狀態 Status**：Accepted（2026-11-12）；取代 status §10.3「Node 22 / `Runtime.NODEJS_22_X`」
- **背景 Context**：Lambda `nodejs22.x` 預定 2027-04-30 淘汰（之後陸續封鎖建立與更新函數），落在本作品集的第一個營運年內；`nodejs24.x` 預定 2028-04-30 淘汰。訂貨模組 A1 是第一個 Lambda，此時切換成本最低。本機、CI、Lambda 主版本不一致時，型別（`@types/node`）與實際執行行為可能不同。
- **決策 Decision**：
  - Lambda 一律 `Runtime.NODEJS_24_X`、arm64（由 A1 起的 Lambda 標準 construct 強制）。
  - 本機與 CI 用 Node 24 LTS：`.nvmrc` = 24、`package.json` `engines` = `>=24 <25`、`@types/node` ^24；Dependabot 只接受 `@types/node` 的 minor／patch。
- **後果 Consequences**：
  - Node 24 runtime 移除了 callback 形式的 handler，一律寫 `async` handler。
  - 下一次主版本升級約在 2027 年底評估（Node 26）。
- **替代方案 Alternatives considered**：維持 Node 22 → 一年內必須再遷移一次，且 cdk-nag `AwsSolutions-L1`（最新 runtime）可能需要例外。

### ADR-024 租戶隔離：STS session tag ＋ `dynamodb:LeadingKeys` 完全比對 / Tenant Isolation via STS Session Tags and Exact LeadingKeys

- **狀態 Status**：Accepted（2026-11-13，訂貨 A2a）；細化 ADR-010、修正 03 §5 的範例政策
- **背景 Context**：ORD-N-001 要求租戶隔離「在資料層強制」：程式有 bug 時，IAM 仍要拒絕跨租戶讀寫。03 §5 的範例條件 `TENANT#${aws:PrincipalTag/tenant_id}*` 結尾的 `*` 是前綴比對，會讓 `t_1` 也能存取 `TENANT#t_12…`。
- **決策 Decision**：
  - 角色 `brewline-<env>-tenant-access`（api stack）。訂單 Lambda 從**已驗證的 JWT**（API Gateway JWT authorizer）取出 `tenant_id`，呼叫 `sts:AssumeRole` 並帶 session tag `tenant_id`，取得最長 1 小時的臨時憑證；Lambda 依租戶在記憶體中快取憑證。
  - **信任政策**：只允許名稱為 `brewline-<env>-orders-*` 的角色；必須帶 `tenant_id`，長度固定為 `t_` ＋ 26 字元（以 26 個 `?` 比對，IAM 沒有正規表示式）；`aws:TagKeys` 只能是 `tenant_id`。動作 `sts:AssumeRole`＋`sts:TagSession`。呼叫端的身分政策也必須允許（`grantAssume`）。
  - **權限政策**：
    - `TENANT#<自己>`：`GetItem`／`Query`／`PutItem`／`ConditionCheckItem`，`ForAllValues:StringEquals dynamodb:LeadingKeys = TENANT#${aws:PrincipalTag/tenant_id}`（**完全比對**）。
    - 商品：`GetItem`／`BatchGetItem`（`PRODUCT#*`）；`UpdateItem` 只能動 `pk, sk, available_kg, reserved_kg, version, updated_at`（`dynamodb:Attributes`），`ReturnValues` 不可為 `ALL_*` → **改不了價格**。
    - 明確 Deny `dynamodb:Scan`；KMS 限 `kms:ViaService = dynamodb.<region>.amazonaws.com`；沒有 `DeleteItem`。
  - `TransactWriteItems` 沒有獨立的 IAM 動作，依每個項目的 Put／Update／ConditionCheck 授權。
- **後果 Consequences**：
  - 驗證以 `aws iam simulate-principal-policy` 為主（`scripts/verify-tenant-access.sh`：13 個情境，含前綴攻擊、沒有 session tag、改價格、`ALL_NEW` 讀回、Scan）。
  - 跨租戶存取的證據是應用層的 `AccessDenied` → 403／404 與結構化日誌（A2 決定 D4）；CloudTrail 未開資料事件，DynamoDB 的拒絕不會進 CloudTrail。
  - 已知限制：`dynamodb:Attributes` 無法區分排序鍵，租戶憑證理論上可以在 META 項目新增 `available_kg` 等欄位（不影響價格），由程式的 `ConditionExpression` 防範。
  - 費用 0（STS 免費）。
- **替代方案 Alternatives considered**：只在程式中過濾（bug 即外洩）；每個租戶一個 IAM 角色（數量無法擴展）；DynamoDB 細粒度存取搭配 Cognito Identity Pool（需要前端直連 DynamoDB）。

### ADR-025 下單交易與冪等 / Order Transaction and Idempotency

- **狀態 Status**：Accepted（2026-11-13，訂貨 A2b）；修正 03 §6（訂單 sk）、ORD-F-004（不用 Powertools Idempotency）
- **背景 Context**：ORD-F-003「下單同時預留庫存，不足則整筆失敗」、ORD-F-004「Idempotency-Key 重送不重複」、ORD-N-001「租戶隔離在資料層強制」。A2 決策：D1 STS session tag（ADR-024）、D2 冪等記錄放在同一個交易、D3 只做路由限流。
- **決策 Decision**：
  - `POST /orders` 用**一個 `TransactWriteItems`**：`[0]` Put `TENANT#<t>/IDEMP#<key>`（`attribute_not_exists(pk) OR expires_at < :now`，TTL 24 小時）、`[1]` Put `TENANT#<t>/ORDER#<ULID>`、`[2..]` 每個商品 Update `PRODUCT#<p>/STOCK`（`available_kg >= :q` → 減 available、加 reserved、version + 1）。依 `CancellationReasons` 的位置判斷：`[0]` 失敗 → 讀冪等記錄（同一請求 200 回原訂單、內容不同 422）；`[2..]` 失敗 → 409 並列出商品；`TransactionConflict` → 重試 3 次後 503；throttle → 503。
  - **定價在伺服器端**：先以租戶憑證 `BatchGetItem` 讀 META（價格、狀態），訂單保存價格快照；body 不接受價格（`strictObject`）。
  - 訂單 sk 改為 **`ORDER#<ULID>`**（v0.1 為 `ORDER#<ts>#<id>`）：ULID 依時間排序，`GET /orders/{id}` 可直接 `GetItem`。`order_id = o_<ULID>`。GSI1：`STATUS#CREATED`／`<created_at>#<order_id>`。
  - **輸入上限**（決策 D6 修訂）：每筆最多 **25** 個商品、每個 **1–500 kg**（整數）、商品不重複、body ≤ 16 KB。理由：交易最多 100 個項目；交易寫入為 2 倍 WRU，單一請求不可吃光表的寫入上限；下限 1 防止負數「增加」庫存。
  - 付款：`payment_status = PAID_MOCK`（ORD-F-010）。訂單函數的角色（`brewline-<env>-orders-{create,list,get}`）**沒有任何 DynamoDB／KMS 權限**，只能扮演租戶角色；憑證依租戶快取（到期前 5 分鐘更新）。
  - 讀取：`GET /orders` 以 `Query` 查自己的分割區（新的在前，`limit` 1–50，游標只帶 sk）；`GET /orders/{id}` 別的租戶 → **404**（不透露是否存在）。
  - 路由限流 `POST /orders`：Dev 2／5、Prod 10／20 req/s（stage `RouteSettings`）。
  - Dev 測試商品 `p-9001`（併發測試，A2b-2）、`p-9002`（smoke test）：只寫入 Dev，**不設 `gsi1pk`**（稀疏索引）→ 不在目錄、可以用 ID 下單。smoke test 每次重設 `p-9002` 庫存、結束後刪除兩個固定測試租戶的項目（角色權限以 `LeadingKeys` 完全比對限定）。
- **後果 Consequences**：
  - 讀價格與扣庫存**不是同一個原子操作**：租戶角色不能對商品做 `ConditionCheckItem`（ADR-024）。下單瞬間改價時，以讀到的價格成交（價格快照）。可接受：價格只由部署變更。
  - 25 個商品的交易約 54 WRU，**超過 Dev 表 25 WRU/s 的上限** → 最大訂單在 Dev 可能被 throttle，回 503（可用同一個 key 重試）。Prod 上限 100。
  - 一筆最多可預留 500 kg，可能等於某商品全部庫存；在取消與逾時釋放（A3）之前，預留無法自動釋放（RSK-016）。
  - 冪等記錄的 TTL 是延遲刪除；程式以 `expires_at` 判斷，不依賴 TTL 準時。
  - HTTP API 的 route key 必須先存在，stage 才能設定 `RouteSettings` → stage 依賴路由；`RouteSettings` 是 Json 型別，鍵名必須是 PascalCase。
  - 費用：STS 免費；每筆訂單約 6–54 WRU，smoke test 規模每月 < USD 0.1。
  - **A2b-2（Dev，手動）**：`brewline-dev-ordering-order-tests`（角色 `brewline-dev-orders-tests`）以 `infra/app/scripts/run-order-tests.sh` 觸發：冪等風暴（同一個 key 同時 10 次 → 1 筆）、搶庫存（100 個請求搶 10 kg → 不超賣、帳目一致；Dev 寫入上限造成的 throttle 視為預期）、IAM 探測（租戶 A 的真實憑證讀／寫 B、改價格、查 GSI1、Scan、刪除 → `AccessDeniedException`）。
- **替代方案 Alternatives considered**：Powertools Idempotency（需要另一張表或另一套 key，且與訂單寫入不在同一交易，會有「記錄了冪等但訂單失敗」的視窗）；以 `version` 做樂觀鎖（多一次讀取，交易條件已足夠）；訂單 sk 用時間戳（需要另一個索引才能依 ID 查）。

### ADR-026 事件層：DynamoDB Streams → Lambda → EventBridge / Event Layer

- **狀態 Status**：Accepted（2026-11-13，訂貨 A3b）；修正 01 §5、09 §2.4
- **背景 Context**：03 §8 要求發布 `OrderCreated`、`OrderStatusChanged`、`StockLow`。台北（ap-east-2）**沒有 EventBridge Pipes、Archive and replay、Schema registry**（EventBridge 各區域功能表；2026-11-13 已實測可以建立自訂 bus）。
- **決策 Decision**（A3 決策 D1＝B）：
  - **事件來源是 DynamoDB Streams**（`NEW_AND_OLD_IMAGES`，A3a），不是業務 Lambda 直接 `PutEvents` → 沒有雙寫問題；API、staff、Step Functions 任何寫入路徑都會自動產生事件。
  - 新 stack `brewline-<env>-events`：自訂 bus `brewline-<env>`；發布函數 `brewline-<env>-events-stream-publisher`。事件來源對應設定：`LATEST`、batch 25、**事件過濾**（只處理 `entity = Order` 與 `sk = STOCK` 的 MODIFY）、`ReportBatchItemFailures`、bisect、重試 3 次、紀錄最長 1 小時、失敗批次送 SQS DLQ。
  - 事件格式：`source = brewline.ordering`，`detail-type` 為事件名稱；detail **白名單**（不含使用者 sub、pk／sk、冪等鍵）；`event_id` = stream `eventID`（重試時相同，下游可去重）。`StockLow` 只在「從 ≥ 門檻跌破門檻」時發一次。
  - 留存：用規則把 `brewline.*` 事件寫入 CloudWatch Logs `/aws/events/brewline-<env>`（Dev 7 天、Prod 30 天），取代台北沒有的 Archive。使用原生 `AWS::Logs::ResourcePolicy`，以 `aws:SourceArn` 限定這條規則；**不用** `targets.CloudWatchLogGroup`（它會部署一個 AwsCustomResource Lambda）。
  - DLQ 使用 **SSE-SQS**：stream DLQ 只放批次位置資訊、規則 DLQ 放白名單 detail；若用 CMK，需要在 data stack 的 key policy 加上 `events.amazonaws.com`。
  - 告警（決策 D7）：IteratorAge > 5 分鐘、兩個 DLQ 有訊息；**A4 之前沒有通知目標**。
  - 其他 stack 由 SSM `/brewline/<env>/events/{bus-name,bus-arn}` 取得 bus。api stack 依賴 events stack，讓 Dev smoke test 下的單會經過發布函數（驗證腳本檢查 `OrderCreated`）。
- **後果 Consequences**：
  - 至少一次（at-least-once）傳遞：部分失敗時會從第一筆失敗的紀錄重送，下游必須以 `event_id` 去重（A3d 的 Step Functions 以 `order_id` 當執行名稱）。
  - 同一個 shard 內的順序保持；跨 shard（不同分割區）不保證順序。
  - 不能重播歷史事件（沒有 Archive）。需要時可從 Logs 匯出或依 PITR 重建。
  - 費用：Lambda 觸發器讀 Streams 免費；自訂事件 USD 1／百萬筆；Logs、SQS、3 個告警在免費額度內 → 每月約 0。
- **替代方案 Alternatives considered**：EventBridge Pipes（台北沒有）；業務 Lambda 交易後直接 `PutEvents`（雙寫，可能遺失事件）；另建 outbox 表（Streams 已經提供同樣的保證）。

### ADR-027 訂單狀態機與 staff 端點 / Order State Machine and Staff Endpoints

- **狀態 Status**：Accepted（2026-11-13，訂貨 A3c）；實作 ORD-F-005、ORD-F-009；部分緩解 RSK-016
- **背景 Context**：A3 決策 D2：**狀態以 DynamoDB 為準**，staff 以 API 推進；Step Functions 只負責逾時取消（A3d）。
- **決策 Decision**：
  - 狀態：`CREATED → CONFIRMED → ROASTING_SCHEDULED → ROASTED → SHIPPED → COMPLETED`；`CREATED`／`CONFIRMED → CANCELLED`。不可跳級、不可倒退；`COMPLETED`、`CANCELLED` 為終態。規則集中在 `services/ordering/src/lib/order-lifecycle.ts`。
  - **一個交易**：訂單 `Update`（條件 `status = <讀到的狀態>`，樂觀鎖；同時移動 GSI1 `STATUS#<新狀態>`、`list_append` 到 `status_history`）＋ 每個商品的庫存：`→ SHIPPED` 消耗（`reserved −q`）、`→ CANCELLED` 釋放（`reserved −q`、`available +q`），條件 `reserved >= q`（帳目不會變負）。
  - 路由（scope `brewline/admin`）：`GET /admin/orders?status=`（GSI1）、`GET`／`PATCH /admin/tenants/{tenantId}/orders/{orderId}`。路徑帶 `tenantId`，因為 pk 是 `TENANT#<t>`。
  - IAM：staff 函數用**自己的角色**，不扮演租戶角色（角色名稱由 CloudFormation 產生，不符合 `orders-*`）。list 只能 Query GSI1 的 `STATUS#*`；get 只能 GetItem `TENANT#*`；update 只能 Get／Update `TENANT#*`，商品只能改庫存欄位；**沒有 Put／Delete／Batch**；明確 Deny Scan。
  - `status_history[].by` 記錄 `staff:<sub>` 或 `system:<原因>`；咖啡廳看到的 DTO **不含** `by`；staff DTO 含 `by` 與 `tenant_id`。
  - 回應：409 `invalid_transition`（附 `current_status`、`allowed`）、409 `conflict`（同時被修改）、404、400、503。
  - 狀態改變自動產生 `OrderStatusChanged` 事件（ADR-026，經 Streams）。
- **後果 Consequences**：
  - staff 是跨租戶的高權限操作 → 結構化稽核日誌（staff sub、tenant、order、from→to、結果）；之後 A4 可加上告警。
  - 預留庫存可由 staff 取消釋放；**逾時自動釋放**在 A3d（RSK-016 仍為 Open，直到 A3d 完成）。
  - Dev smoke test 走完整個生命週期（共 57 項）。
- **替代方案 Alternatives considered**：每個狀態一條路由（例如 `/confirm`、`/ship`）→ 路由多、規則分散；以 Step Functions callback 推進（A3 D2 的選項 A）→ 狀態有兩個來源。

### ADR-028 未確認訂單的逾時取消 / Unconfirmed-Order Timeout (Step Functions)

- **狀態 Status**：Accepted（2026-11-13，訂貨 A3d）；緩解 RSK-016；修正 09 §2.3
- **背景 Context**：A3 決策 D2＝B：狀態以 DynamoDB 為準，Step Functions **只負責逾時保護**；D5：Dev 10 分鐘、Prod 48 小時。
- **決策 Decision**：
  - 規則 `brewline-<env>-order-timeout`（bus `brewline-<env>`，`OrderCreated`）→ Standard 狀態機 `brewline-<env>-order-lifecycle`：`Wait`（Dev 600 秒／Prod 172800 秒）→ `CancelIfStillCreated`（Lambda `brewline-<env>-ordering-order-timeout`）→ `Done`。規則只傳 `tenant_id`、`order_id`、`event_id`。
  - 取消函數重用 ADR-027 的 `AdminOrderRepo.transition`，`onlyFrom: ['CREATED']`、`actor: system:timeout`：仍是 CREATED → 取消並釋放庫存；已確認／已取消 → `already_moved`；已刪除 → `not_found`；都算成功。`conflict`／`busy` 丟 `RetryableError` → 狀態機指數退避重試 3 次；其他錯誤 → `Fail` 狀態＋告警（取代 v0.1 的「發布 `WorkflowFailed` 事件」）。
  - **冪等不靠執行名稱**：EventBridge 的 Step Functions 目標**無法指定執行名稱**，同一個事件重送會產生第二個執行。正確性來自條件寫入：第二個執行只會得到 `already_moved`。
  - 狀態機：Standard（Express 最長 5 分鐘）、X-Ray、log level ALL 但**不含執行資料**（cdk-nag SF1／SF2）、整體逾時 = 等待時間 + 1 小時。
  - 規則 DLQ `brewline-<env>-order-timeout-dlq`（SSE-SQS）；告警 `…-order-lifecycle-failed`、`…-order-timeout-dlq-not-empty`（無通知目標，A4 接上）。
  - 取消函數用自己的角色（不扮演租戶角色）：Get／Update `TENANT#*`、商品只改庫存欄位，沒有 Put／Delete／Query。
- **後果 Consequences**：
  - Standard 只對狀態轉換計費，`Wait` 等待期間不收費；每筆訂單約 4 次轉換（4,000 次／月免費）→ 約 0。
  - Dev 的 smoke test 訂單每次部署都會啟動執行，10 分鐘後因訂單已被清理而得到 `not_found`（正常）。
  - 逾時取消的端到端測試是手動兩段式（`order-tests` 的 `timeout-setup`／`timeout-check`），因為要等 10 分鐘。
- **替代方案 Alternatives considered**：每筆訂單一個 EventBridge Scheduler 一次性排程（更便宜，但作品集少了 Step Functions；A3 D2 選項 C）；EventBridge → Lambda → `StartExecution(name=order_id)`（多一個函數，只為了換到執行名稱冪等，而條件寫入已經足夠）。

### ADR-029 通知、聯絡人與定期補貨（A4 決策）/ Notifications, Contacts and Replenishment

- **狀態 Status**：Accepted（2026-11-16）；分 5 個 PR 實作（A4a–A4e）；修正 09 §4、03 §6
- **背景 Context**：ORD-F-006（狀態變更寄信）、ORD-F-007（定期補貨）、A2 延後的 D5（聯絡人欄位加密），以及 A3 的告警還沒有通知目標。台北 SES 在**沙盒**（每 24 小時 200 封、每秒 1 封，只能寄給已驗證的地址）；Scheduler 可用（2026-11-16 Dev、Prod 實測）。
- **決策 Decision**：
  - **D1 寄件身分**：以 Route 53 註冊網域；Prod 放主網域 hosted zone，`dev.<網域>` 委派給 Dev。SES 驗證網域身分＋Easy DKIM＋自訂 MAIL FROM＋DMARC。不用 Gmail 地址當寄件人：單一地址身分的 DKIM／SPF 與 From 網域不一致，DMARC 必定失敗。
  - **D2 聯絡人欄位層級加密**：`email`、`phone`、`address` 各自 `kms:Encrypt`，encryption context `{tenant_id, field}`；租戶角色只能在 `kms:EncryptionContext:tenant_id = ${aws:PrincipalTag/tenant_id}` 時解密 → 租戶隔離延伸到 KMS 層。
    - **A4c 實作補充（2026-11-16）**：`name` 也是個資，一併加密（共 4 欄：`name`、`email`、`phone`、`address`），DynamoDB 項目只有密文（`enc.<field>`，base64）。直接 `kms:Encrypt`／`Decrypt`（每欄 ≤ 4 KB，不需信封加密）。租戶角色 Sid `ContactFieldsOwnTenant`：`kms:EncryptionContext:tenant_id = ${aws:PrincipalTag/tenant_id}`、`field` 限 4 個值、`ForAllValues kms:EncryptionContextKeys ⊆ {tenant_id, field}`；**沒有**直接的 `GenerateDataKey`。函數角色 `brewline-<env>-orders-contact-{get,put}`（沿用 `orders-*` 信任前綴）本身沒有 KMS／DynamoDB 權限。
    - **A4d 實作補充（2026-11-16）**：網域 `brewline-demo.click`（Prod，Route 53 註冊，隱私保護）。E1 寄件 `orders@<網域>`（Prod）／`orders@dev.<網域>`（Dev），顯示名稱 `BrewLine (Demo)`；E2 Dev 的 `dev.` zone 由 CDK 建立（Retain），NS 值寫進 Prod config 後由 Prod 建立委派記錄（不需跨帳號角色，需部署兩次）；E3 DMARC `p=quarantine; adkim=s; aspf=r`（MAIL FROM 是 `mail.<網域>`，`aspf=s` 會讓 SPF 永遠不一致，故改寬鬆）；E4 維持沙盒，收件信箱在各帳號手動驗證；E5 configuration set（TLS REQUIRE、帳號抑制清單）把 bounce／complaint／reject／rendering failure／delivery delay 送到 `ops-alerts`。CDK 內建區域資料誤判台北沒有 `AWS::SES::*` 類型，以 `cloudformation describe-type` 實測存在後略過 F3006。
  - **D3 SNS 加密**：用每帳號的 CMK；**key policy** 授權 `cloudwatch`、`events`、`ses` 服務主體 `kms:Decrypt`／`kms:GenerateDataKey*`（條件：`aws:SourceAccount` 存在時必須是本帳號）。AWS 管理的 `alias/aws/sns` 無法讓 CloudWatch 告警發布（key policy 不能改）。訂閱 Email 不進 repo，以 CLI 手動訂閱。
  - **D4 聯絡人**：每租戶一位 `TENANT#<t>/CONTACT#primary`；`GET`／`PUT /tenant/contact`；新 scope `brewline/profile.read`／`profile.write`，**只給 cafe**。
  - **D5 寄信時機**：`OrderCreated`、`→ CONFIRMED`、`→ SHIPPED`、`→ CANCELLED`；以 `NOTIFY#<event_id>`（條件寫入、TTL 7 天）保證不重複寄送。
  - **D6 定期補貨**：每週／雙週／每月、`Asia/Taipei` 09:00、每租戶最多 5 筆；每筆一個 Scheduler 排程（group `brewline-<env>-replenish`）→ `orders-replenish`（扮演租戶角色，重用下單程式），冪等鍵 = 排程 ID ＋ `<aws.scheduler.scheduled-time>`；庫存不足寄通知、不重試。
    - **A4e 實作補充（2026-11-16，F1–F6 全部 A）**：`POST`／`GET /replenishments`、`DELETE /replenishments/{id}` 沿用 `orders.write`／`orders.read`；`TENANT#<t>/REPL#<ULID>` 為正本，API 同步 `CreateSchedule`（群組 `brewline-<env>-replenish`，名稱 `<tenant_id>-<replenishment_id>`，`Asia/Taipei`），失敗時軟刪除補償；租戶角色沒有 DeleteItem → 刪除一律軟刪除（TTL 30 天）；雙週以每週 cron 觸發、函數依起算週判斷單雙週；每月限 1–28 日；冪等鍵 `rp-<ULID>-<台北日期>`；庫存不足／商品下架發布 `ReplenishmentFailed`（`event_id` 固定）由通知函數寄信；上限 5 筆以查詢計數，同時建立可能多 1 筆（接受）。函數角色 `orders-repl-{create,list,delete}`、`orders-replenish`；Scheduler 執行角色只信任本帳號此群組的排程。
  - **D7 PR**：A4a key policy → A4b 維運告警 SNS → A4c 聯絡人＋欄位加密 → A4d SES 通知（需網域）→ A4e 定期補貨。
- **後果 Consequences**：
  - 費用：網域年費（依副檔名）＋2 個 hosted zone USD 1／月；SES、SNS、Scheduler、KMS 請求在作品集規模約 0。
  - A4a 修改 CMK 的 key policy：Prod 的 key 是 Retain、刪除保護；key policy 更新不會取代金鑰。
  - 沙盒期間收件人必須先驗證；Dev 與 Prod 各自驗證。
- **替代方案 Alternatives considered**：見 A4 規劃（D1 B／C、D2 A／C、D3 B／C）。

### ADR-030 模擬器範圍與設計（S1 決策）/ Simulator Scope and Design

- **狀態 Status**：Accepted（2026-11-17）；S1a–S1d 已實作（status §10.16）；**D9 於 2026-11-20 修訂**；修正 07（docs/07 對照見 status §12）
- **背景 Context**：docs/07 的模擬器同時涵蓋租戶、訂單、生豆／烘焙批次、貨櫃與 EDI 異常；BrewLine 需要穩定、可重現、可標記的合成流量，同時不讓模擬帳號取得 staff 權限、不讓密碼進 repo 或 CloudFormation。
- **決策 Decision**：
  - **D1 分階段**：S1＝租戶＋訂單＋重複下單異常；生豆／烘焙批次 → S2（溯源）；貨櫃／DCSA／IFTSTA／EDI 異常 → S3（P2）。
  - **D2 身分**：專用 `simulator` app client（`ADMIN_USER_PASSWORD_AUTH`）＋每人隨機密碼存 SSM SecureString（資料層 CMK）；pre token 觸發器限制經由此 client 只發 scope 給 `simulator` 群組。
  - **D3 帳號**：部署時由 custom resource 建立 40 個使用者（先啟用 30，每月依日期啟用 1–2）；執行函數只有 `AdminInitiateAuth`（RSK-018 的建立權限只在 custom resource）。
  - **D4 規模**：Dev、Prod 都跑（Prod 每天 5–40 筆、Dev 2–6 筆；每筆 1–3 個商品 × 1–5 kg；跳過庫存偏低）；首次部署為 `paused`。
  - **D5** S1 不推進訂單（由逾時工作流取消）；烘焙廠操作員留給 S2（ADR-031 D8）。
  - **D6 標記**：`synthetic: true` 由伺服器依 `cognito:groups`（JWT claim）寫入訂單與事件；body 帶此欄位 → 400。
  - **D7 開關**：`state` 參數只在第一次建立時寫入（部署不覆蓋；Dev 可由 Developer 切換），`config` 由 CDK 管理；`scp-budget-lockdown` 加上 `cognito-idp:AdminInitiateAuth`。
  - **D8 排程與重現性**：台北 08:05–19:05 每小時；冪等鍵＝hash(種子, 日期, 小時, 序號)；重現性以 dry-run 計畫雜湊驗證（SIM-F-009）。
  - **D9 監控**：不建自訂指標；預期沒達成就讓函數失敗 → `Errors` 告警。原為「每帳號告警 ≤ 10（免費額度）」。
    - **D9 修訂（2026-11-20）**：CloudWatch 告警免費額度 10 個是**全組織**共用（含管理帳號；Free Tier 頁 `Global-CW:AlarmMonitorUsage` 實測），每帳號 ≤ 10 的前提不成立 → 改為管控組織總數、告警費預算 ≤ USD 2／月、每環境 ≤ 13（P2 每模組一個 DLQ 告警，ADR-032 D8）；**不合併 DLQ**（共用 DLQ 的告警在 ALARM 期間會遮蔽其他來源的新失敗）。`verify-ops-stack.sh`、`verify-simulator-stack.sh` 的上限改為 ≤ 13。
    - **D9 再修訂（2026-12-21，P3b）**：每環境上限 13 → **14**（加 `brewline-<env>-api-5xx`），組織 28、告警費約 USD 1.8／月，仍 ≤ USD 2（ADR-033、status §10.29）。
- **後果 Consequences**：
  - 沒有新的固定費用（SecureString Standard 免費、排程與 Lambda 在免費額度內）；P2 完成後組織告警約 26 個、每月約 USD 1.6。
  - 改 `config.ts` 的 `simulator.seed` 會產生新的一批租戶；改產生器權重會讓同一小時重跑得到 422。
  - 前置：S0（RSK-017，bus 資源政策）。
- **替代方案 Alternatives considered**：模擬器直接寫 DynamoDB（違反 ADR-011）；USER_PASSWORD_AUTH 或共用密碼（較弱）；執行時建立帳號（執行角色需要 `AdminCreateUser`）；CloudFormation 管理 `state`（每次部署被覆蓋）；自訂指標（多一層要維護）。

### ADR-031 溯源範圍與設計（S2 決策）/ Traceability Scope and Design

- **狀態 Status**：Accepted（2026-11-18）；S2a–S2d 於 2026-11-20 全部實作（status §10.17–§10.20）；**TRC-F-004（D1 延後項）於 P2c 實作**（2026-12-04，ADR-032 補充 F1–F9、status §10.23）；修正 04
- **背景 Context**：docs/04 要求生豆批次 → 烘焙批次 → 訂單的雙向追溯、QR 公開頁與召回。公開頁不能洩漏租戶或訂單資訊（RSK-019），讀取路徑要能承受 token 列舉，而且要在 USD 300／年的預算內提供 WAF。
- **決策 Decision**：
  - **D1 範圍**：S2＝生豆批次（8 個種子）＋烘焙批次＋QR＋公開頁＋staff 追溯＋召回＋模擬烘焙廠；航程（SHP，TRC-F-004）、天氣（PRC）、換批、召回寄信延後。
  - **D2 公開頁**：S3 預先產生的**白名單 JSON 投影**（事件觸發，以建構而非刪減實作）；讀取路徑沒有 Lambda／API／DynamoDB。
  - **D3 CloudFront 統一費率 Free 方案**（WAF＋IP 速率限制＋DDoS，`AWS::PricingPlanManager::Subscription`）；快取用 `Cache-Control: max-age=300`（召回最多 5 分鐘後顯示）；方案不合格時退回 pay-as-you-go 且不掛 WAF。
  - **D4 兩階段部署**：us-east-1 `edge`（ACM、CLOUDFRONT web ACL）→ ARN 寫入 config → 台北 `trace`（bucket、OAC、distribution、方案訂閱）；不用 `crossRegionReferences`。`describe-type`：台北 Distribution／Subscription `LIVE`；ACM 為 `NON_PROVISIONABLE`（未實測，CloudFront 本來就只接受 us-east-1 憑證）。
  - **D5 資料模型**：單表鄰接清單（`LOT#…/ROAST#…`、`ROAST#…/ORDER#…`），**不加 GSI2**。
  - **D6 身分**：`brewline/roastery` scope＋`simulator-roastery` 群組（無租戶、無 admin、`synthetic`）；伺服器端 synthetic 保護（模擬呼叫者只碰模擬資料）。
  - **D7 補貨**：`expected_version` 樂觀鎖、上限 2000 kg。
  - **D8 模擬烘焙廠節奏**（方案 A：與模擬咖啡廳共用同一個函數與 `run-errors` 告警）：每小時確認 90%、16:05 排烘＋補貨、隔天 09 時烘焙（產生 QR）／14 時出貨、出貨 2 天後完成。
  - **D9 QR 與召回**：QR token 128-bit（放在 URL fragment）；召回只有 admin、只能一次。
- **後果 Consequences**：
  - Free 方案 0 元（CloudFront、web ACL、規則、請求），但只能用 managed 快取／回應標頭政策、沒有存取日誌；WAF 規則 ≤ 5。
  - 2026-11-20 Prod 第一批 9 個公開溯源頁由排程自動產生。
- **替代方案 Alternatives considered**：API Gateway＋Lambda 動態公開頁（列舉流量直達資料庫）；regional WAF（約 USD 190／年）；GSI2（鄰接清單已足夠）；模擬烘焙廠獨立函數與告警（方案 B 共用 DLQ 會遮蔽失敗）。

### ADR-032 P2 資料設計與資料湖基礎 / P2 Data Design and Data Lake Foundation

- **狀態 Status**：Accepted（2026-11-20，D1–D12；D8 同日修訂）；P2a（資料湖基礎）已實作（PR #78，status §10.21）；**P2b 補充 E1–E12（2026-11-21）已實作**（PR #83–#85，status §10.22）；**P2b-spike 結論（2026-12-03）：不採用 aisstream**（status §10.22）；**P2c 補充 F1–F9（2026-11-27 定案）已實作**（PR #103，status §10.23）；**P2d 補充 R1–R4、H1–H8、D1–D9（2026-12-07 定案）已實作**（PR #109、#110，status §10.24）；**P2e 補充 R1、H1–H4、D1–D10（2026-12-13 定案）已實作**（PR #112–#115，status §10.25；P2e 直接修改 05 §2–§8、12 §1／§3／§5／§6）；**P2f 補充 S1–S2、H1–H5、D1–D8（2026-12-15 定案）已實作**（PR #122–#127，status §10.26；P2f 直接修改 05 §2–§8、12 §1／§3／§6）；取代 ADR-007；修正 05 PRC-F-002、06 §4／§7、09 §3.4、12 DS-01／09／10；P2d 直接修改 06 §2／§5／§6／§8–§11、07 §1–§3／§5、12 §1／§3；修訂 ADR-030 D9
- **背景 Context**：P2 涵蓋資料湖、海運追蹤（06，含 TRC-F-004）與採購分析（05）。查證結果（2026-11-19～20）：aisstream.io **沒有正式使用條款**（官方 2023 年 GitHub 留言表示目前無使用限制、無 SLA），只有岸基 AIS，5 個出口港中 4 個在非洲／南美弱覆蓋區；World Port Index 為公有領域；UN/LOCODE 授權不明確。台北 `describe-type` 對 `AWS::Glue::Database`／`Table` 回 `NON_PROVISIONABLE`，但測試 stack 實際 `CREATE_COMPLETE`（status §2）。免費額度（含 CloudWatch 告警 10 個）是**組織層級**（status §5）。
- **決策 Decision**：
  - **D1 公開頁海運旅程用模擬航程**：真實港口（UN/LOCODE＋WPI 座標）、虛構船名與 ISO 6346 貨櫃號、決定性種子，頁面標示 `demo`。理由：沒有正式授權；岸基覆蓋撐不起產地 → 台灣的完整航程；真實船＋虛構貨物放公開頁會誤導；可重現、可回放測試（SHP-F-004）。
  - **D2 aisstream 只在 Dev 做 7 天 spike**：內部、不公開、資料 30 天後刪除；量測 7 個港口 geofence 的訊息數；有正式條款前不進 Prod（DATA-001）。
  - **D3 raw → curated 用 Athena UNLOAD**：Step Functions Standard 先清空目的分區（UNLOAD 要求目的地為空）再 UNLOAD → 分區覆寫冪等（PRC-N-003）；維持 Node-only，不需 pyarrow／Glue job。
  - **D4 Glue 由 CDK 定義**（L1 `CfnDatabase`／`CfnTable`）、Hive 分區 Parquet＋**partition projection**；不用 crawler；**不開 Lake Formation**（維持 IAM 權限模型）。
  - **D5 SSE-KMS 沿用資料層 CMK＋S3 Bucket Key**（`kms:ViaService = s3.ap-east-2.amazonaws.com`）：不增加 KMS 固定費，Bucket Key 讓請求數接近 0。
  - **D6 訂單事件進資料湖**：bus 規則 → Firehose → `raw/events/`（GZIP）；detail 已是白名單、無個資（DATA-012）。
  - **D7 專用 workgroup `brewline-<env>-analytics`**：`EnforceWorkGroupConfiguration`、單次掃描上限 Prod 1 GB／Dev 100 MB（COST-006）、結果 SSE-KMS、結果 bucket 7 天刪除；`primary` 無法刪除 → IAM 只允許此 workgroup。
  - **D8（2026-11-20 修訂）每個模組一個 DLQ＋一個告警**：`lake-dlq`、`shipment-dlq`、`procurement-dlq` → 每環境 +3 個告警（Dev、Prod 各 13）。DQ 失敗、資料過期、EDI 解析失敗改用事件 → 規則 → 既有 `ops-alerts`（每次都通知）。修訂理由：告警是「狀態」，共用 DLQ 在 ALARM 期間會遮蔽其他來源的新失敗；訊息格式不同、權限變寬（同 status §10.20 方案 A 的推理）。每個告警 USD 0.10／月，一年約 USD 5 換清楚的失敗領域。
  - **D9 aisstream spike**：每 30 分、256 MB、連線 120 秒（≈ 43,200 GB-秒／月，免費額度內）；SHP-N-003 改為 ≤ 35 分。
  - **D10 儀表板預先計算**：每日工作流把結果寫成 JSON（`analytics/serving/`）→ staff API 讀取；請求路徑不跑 Athena（同 ADR-031 D2）。
  - **D11 溯源頁旅程**：出口／抵達港、日期、船名（`demo`）、簡化航跡 ≤ 200 點，**同源 SVG**，不載地圖圖磚（CSP 不變）。
  - **D12 EDI（IFTSTA）在 P2 做**，排在海運最後：對應依 UNECE 公開目錄自行設計，文件註明目錄版本；不使用任何公司或合作夥伴的對應規則（C-03）。
  - **實作補充（P2a，2026-11-20）**：
    - Glue Data Catalog **不加密**：`AWS::Glue::DataCatalogEncryptionSettings` 是帳號層級單例（影響所有 Catalog 使用者），中繼資料不含敏感資料。
    - Lake bucket policy：`DenyWrongKmsKey`／`DenyNonKmsSse` 寫成 `Null: false`＋`StringNotEquals`（「標頭存在且不等於」）。實作規格原寫 `StringNotEqualsIfExists`，但 `…IfExists` 在鍵不存在時為 true → 會擋掉所有沒帶加密標頭、依預設加密寫入的上傳。寫入者指定金鑰時一律用 SSM 的 CMK **ARN**（金鑰 ID 也會被拒）。
    - Dev bucket 不用 `autoDeleteObjects`（會多一個 custom resource Lambda）；P2a stack 沒有任何 Lambda。
    - `describe-type` 判讀規則：`FULLY_MUTABLE`／`IMMUTABLE`＋`LIVE` → 可用；`NON_PROVISIONABLE`／`TypeNotFound` → Dev 測試 stack create → 讀回 → delete 後再下結論；每次附對照組與反向組（status §2）。
  - **實作補充（P2a-2，2026-11-20，PR #80、#81）**：
    - E1：換行由規則的 **input transformer** 產生（列出 `id`、`detail_type`、`source`、`time`、`detail` 並以 `\n` 結尾），不用 Firehose 資料處理或 Lambda；Dev 實測物件行數＝`jq` 物件數＝Athena 筆數（14＝14＝14）。備案（未使用）：Firehose `AppendDelimiterToRecord`。
    - E2：只收 `OrderCreated`、`OrderStatusChanged`（`StockLow`、`ReplenishmentFailed` 是維運訊號，已有通知）。E3：規則與 Firehose 在 lake stack。E4：不新增告警（規則失敗 → `lake-dlq`；Firehose 失敗由錯誤日誌與部署驗證 `DeliveryToS3.Success` 偵測），保留每環境 ≤ 13 的額度給 `shipment-dlq`、`procurement-dlq`。E5：`brewline_raw.order_events` 在 Dev、Prod 都建。
    - Firehose 角色的 KMS 條件：開了 Bucket Key 時加密內容是 **bucket ARN**。
  - **P2b 補充決策 E1–E12（2026-11-21，Chester 逐項確認；PR #83、#84、#85）**：
    - **E1 港口依批次補齊**：生豆批次產地（ET×2、KE、CO、GT、PA、ID、TW）與 docs/06 §3 的 5 個出口港對不上 → 10 個港口：ET→DJJIB、KE→KEMBA、CO→COBUN、GT→GTPRQ、PA→PABLB、ID→IDBLW、BR（Dev 測試批次）→BRSSZ；進口 TWKEL、TWKHH；VNSGN 只給 P2b-spike；**TW 批次沒有海運**（訂艙 400 `no_sea_route`）。未採用：維持 5 個港口（8 個商品只有 4 個有旅程）、改批次產地（改變已公開的內容）。
    - **E2 滾動貨運**：每個有海運的批次每 28 天一櫃、相位由種子決定；庫存**不**跟到港連動。**E8 只做直航**（每個貨運一個 POL、一個 POD）；轉運需要中途港事件與多段偵測，延後。
    - **E3 模擬資料經公開入口**（ADR-011）：訂艙＝模擬烘焙廠呼叫 `POST /admin/shipments`；船位＝寫到 `raw/positions/source=sim/`（與 spike 的 `source=ais/` 同一入口）→ 偵測器分不出模擬或真實，持續端到端測試。模擬器角色只能寫 `source=sim/`。
    - **E4 同一個 `simulator-run`**：每小時那一輪加 `shipments` 段；新排程每 30 分（`:20`／`:50`，24 小時）寫上一個時間窗；共用開關、DLQ、`run-errors` 告警（不新增告警）。
    - **E5 S3 → EventBridge**：lake bucket 用 L1 `EventBridgeConfiguration`（L2 `eventBridgeEnabled` 會部署 custom resource Lambda）；預設 bus 規則只比對 `raw/positions/`；規則與函數失敗都進 `shipment-dlq`（D8）。
    - **E6 Outbox**：偵測器只寫 DynamoDB；Streams → 既有發布函數 → `VesselDeparted`／`VesselArrived`（`source=brewline.shipment`）；bus 白名單不變；detail 不含貨櫃號、訂艙號、船 ID。
    - **E7 DCSA T&T 2.2.0**（公開版；3.0.0 先給會員，依 C-03 不用）：P2b 只有運輸事件 `DEPA`／`ARRI`（ACT）；設備事件 P2d 由 IFTSTA 帶入。
    - **E9 Dev ×24**（停泊 12 小時不壓縮，偵測器不知道時間被壓縮）；Prod 真實時間。**E12 不回補**：`startDate 2026-11-23`。
    - **E10 虛構識別碼**：`SIMV-nn`、`Demo <鳥名>`（單字鳥名有真實船舶，一律加前綴）、`BLDEMO…`、`D<nnn>E`；ISO 6346 擁有者代碼 **`DMQU`**（備用 `XBWU`）。BIC 公開查詢（2026-11-21，bic-code.org 以關鍵字篩選）：對照組 `MSKU` → 1 筆（證明查詢有效）；`DMQU`、`XBWU` → 0 筆；另兩個候選代碼已登記，不使用。查無只是當下證據 → 保留 `demo` 標記，貨櫃號不出現在事件、公開頁、日誌。
    - **E11 ETA 在 P2b-2 一起做**：剩餘航線距離 ÷ 最近 6 小時平均航速（< 5 節用計畫航速），寫在 META，不產生事件。
  - **實作補充（P2b，2026-11-21）**：
    - 港口座標：NGA World Port Index（Pub. 150，公有領域）；網站維護中，由官方維護頁的完整檔案取得，版本與 sha256 記在 status §2 與 `ports.json`；代碼與同一列 WPI 的 UN/LOCODE 欄位交叉比對（DS-09）。暫定座標期間模擬器拒絕訂艙與寫檔（冪等鍵不含座標，但 `planned_arrival` 由座標決定）。
    - 訂艙與偵測函數的邊寫入以 `dynamodb:Attributes` 白名單限制 → 無法覆寫 `LOT#…/META`；偵測器對邊只能改 `status`。
    - 偵測：geofence 進 15 km／出 20 km（遲滯）；`atd`＝最後一筆停泊在 POL 內的時間（「第一筆在外」會晚 40–90 分鐘）；回放測試誤差 ≤ 1 小時：Prod 24/24、Dev ×24 57/60。
    - 實際航程 5–30 天（IDBLW→TWKEL 5.1–6.6 天；規格原寫 15–40 天）。
    - 告警每環境 12（`shipment-dlq-not-empty`），組織 24。
  - **P2b-spike 結論（2026-12-03，D2；PR #90–#94，Dev 2026-11-26～12-03）**：
    - **S1 不採用 aisstream**：握手逾時 30 秒時，311 次執行成功 215 次（69.1%）、連線 707 次成功 215 次（30.4%），握手中位數 24.4 秒（p90 29.8 秒）；10 個港口方框只有 PABLB、BRSSZ 有穩定資料，TWKEL 7 天 7 筆，DJJIB、KEMBA、COBUN、GTPRQ、IDBLW、TWKHH、VNSGN 皆 0。生豆出口港幾乎沒有岸基覆蓋，就算連線全部成功也撐不起產地 → 台灣的航程；加上沒有條款與 SLA → 公開頁與偵測一律用模擬航程（D1），aisstream 不是任何環境的資料來源。
    - **S2 撤銷 key**：刪除 Dev SSM 參數，並在 aisstream 刪除 key；stack 移除（CDK 不會刪除已從 app 移除的 stack → 手動 `delete-stack`）；資料由 Dev raw 30 天生命週期刪除。
    - 共用 `shipment-dlq`（F7）的代價：spike 失敗會讓其他功能的部署驗證失敗；清空前以總數＋`requestContext.functionArn` 抽樣確認來源。
  - **P2c 補充決策（2026-11-27，Chester 逐項確認；PR #103，status §10.23）**：P2c 是 P2b 資料的只讀消費者，只改 trace stack。
    - **G1 推定對應**：docs/04 的「生豆批次 → 貨運 → 倉庫入庫 → 烘焙批次」改為投影時推定，不新增倉庫入庫實體、不在烘焙批次記錄 `shipment_id`。**G3** 巢狀 `voyage`＋頂層 `attributions`（UN/LOCODE 授權不明確，頁面寫明出處）。**G4** staff 依船次追溯不在 P2c。**G5** Dev ×24 的日期照實顯示。
    - **F1 切點**：同一個 lot、`ARRIVED`、`ata` 早於烘焙日 00:00（Asia/Taipei），取 `ata` 最晚者 → 投影（09:05）時結果已固定。**F4** 因此只由 `RoastBatchRoasted`／`RoastBatchRecalled` 觸發，不訂閱 `Vessel*`（P2 資料設計原寫「`VesselArrived` 時重投影」）。
    - **F2／F3 白名單**：港口 code／name／country、船名、台北日期、航跡 ≤ 100 點 `[lon, lat]`（小數 2 位、無時間）；不含貨運 ID、訂艙號、貨櫃號、`vessel_id`、航次號、計畫日、ETA。
    - **F5** `sea`／`domestic`（不在 `lot-routes.json`）／`none`，不顯示在途或 ETA（已烘焙的豆子不在海上；避開離港初期 ETA 偏差）。**F6** 貨運 `synthetic` 與烘焙批次一致，`sea` 時 `voyage.demo` 一律 true（D1）。**F7** schema 2、不回補。
    - **F8 IAM**：投影角色 GetItem 加 `SHIP#*`；Query 只限 `LOT#*`＋`dynamodb:Select = SPECIFIC_ATTRIBUTES`＋`dynamodb:Attributes` ＝ 邊欄位（`ForAllValues` 對空集合為 true → Select 條件不可省略）。**F9** Dev 正向資料等模擬烘焙廠排程，冪等以手動重送事件驗證。
    - 替代方案：烘焙批次記錄 `shipment_id`（改 api stack、舊批次沒有欄位）、倉庫入庫實體（範圍約兩倍）、`VesselArrived` 觸發（F1 之後不會改變任何已烘焙的頁面）、每日全部重建（要 Scan）、顯示下一筆在途 ETA（不是這包豆子）、Query 只限 `LeadingKeys`（讀得到 `LOT#…/META` 與 `ROAST#` 邊）。
  - **P2d 補充決策（2026-12-07，Chester 逐項確認；PR #109 解析器、#110 模擬產生器，status §10.24；MIG：`docs/edi/iftsta-mig.md`）**：D12 的實作。
    - **R1** 四種 EDI 異常（重複、亂序、格式錯誤、延遲）全部實作，由雜湊決定、比例在 SSM `config`（Dev 用 docs/07 預設、**Prod 全 0**：Prod 的壞檔信會淹沒真告警）。**R2** 公開溯源頁不顯示設備事件（以貨櫃為主體，貨櫃號不公開）。**R3** 設備事件併入 `GET /admin/shipments/{id}` 的 `events`（DCSA `/events` 本來就是混合事件），依 `eventDateTime` 排序。**R4** 不建 Glue／Athena 表（沒有消費者；EDIFACT 區段有順序與巢狀，按行拆會失真）。
    - **H1** 設備事件放 `SHIP#<shipment_id>`（docs/06 原寫 `CNTR#<container_no>`：貨櫃重複使用時會混入他人事件、要改 IAM）；以 RFF `CU`（consignor assigned）定位貨運，`BN` 與貨櫃號交叉核對。**H2** docs/07 的「真實航次」改為模擬航程（D1）。**H3** 兩條失敗路徑：檔案本身壞 → 不重試、quarantine、每檔通知；系統錯誤 → 重試 → `shipment-dlq` → 告警（告警是「狀態」，ALARM 期間第二個壞檔不會再通知）。**H4** 「5 分鐘內告警」只適用前者（從 S3 寫入算到 SNS 發布）；DLQ 路徑約 15 分鐘（SQS 指標 5 分鐘粒度）。**H5** 生命週期 archive 365、quarantine 90、inbound 14 天，不轉 Glacier（檔案數 KB，轉換反而貴）。**H6** docs/12 新增 DS-11。**H7** 兩層冪等：檔案雜湊標記（`duplicate_file`）＋內容決定的 `eventID`（擋住內容不同、事件相同的重複檔）。**H8** `late` 放項目外層、DCSA 物件不加欄位；門檻 24 小時**實際時間**（Dev、Prod 相同；延遲是傳輸問題，與時間壓縮無關）。
    - **D1a** UNTDID **D.24A**（2024-10-09，IFTSTA Rev. 22）＋UN/ECE **Rec 24 Revision 6.1**（2026：新增 386／390／393／397，名稱就是整櫃 gate-in／裝船／卸船／gate-out）＋Rec 19 第二版；只用 **SG5（以設備為主）** 分支。**D1b** 只做**報文層**：UNB／UNZ 等服務區段由 ISO 9735 定義（付費、無免費官方來源），依 C-03 不憑記憶或第三方撰寫；交換層功能由 S3 物件、IAM、檔案雜湊承擔，保留擴充點。官方檔案由 Chester 的瀏覽器從 UNECE 下載頁取得（WebFetch 被拒、內建瀏覽器遇人機驗證，未代為完成）；第三方網站所稱的 D.24B／D.25A 在官方下載頁不存在，不採用。
    - **D2** 只帶 4 種設備狀態；`DEPA`／`ARRI` 只由 P2b 偵測器產生（單一來源）；地點必須等於 POL／POD；**解析器不強制事件先後**（延遲與亂序的檔照常寫入）。**D3** 產生器是純函數、錨定在航程產生器的 `etd`／`eta`、落在停泊期間；一個事件一個檔；沿用 `:20`／`:50` 的 `positions` 段；`edi.startDate` 之前不產生；模擬器角色只多 PutObject `edi/inbound/*`。**D4** 單一 Lambda（保留併發 1）、不用 Step Functions（每檔 6–8 次轉換，Dev 一個月約 4,500–6,000 次，超過組織免費 4,000）。**D5** 設備事件與運輸事件共用 `EVT#`、不放 `transportCall`（EVENT_DOMAIN 1.0.4 必填不含）；IAM 以前綴＋`dynamodb:Attributes` 收緊。**D6** `EdiParseFailed` 走 Outbox（`quarantined` 標記 → Streams → 既有發布函數），stream 過濾 4 → 5（預設上限 5，之後要先合併過濾或申請配額）；成功的設備事件不發 bus 事件；bus 白名單不變。**D7** 每個事件最多一種異常；格式錯誤是**額外**的壞檔（不讓 Dev 永久缺事件）。**D8** 不新增告警。**D9** 驗證＝單元測試（含 round-trip）＋CI 政策模擬＋Dev 自然排程對照 dry-run 預測（只有 M3 手動上傳）＋Prod 只讀。
    - **實作補充（2026-12-07～13）**：MIG 字元集加 `_`；synthetic 由 NAD+CZ 託運人識別碼判定；第 12 個原因代碼 `file_too_large`；只有標記的寫入用單筆 PutItem；解析器加 `s3:ListBucket`（只限 `edi/inbound/*`，讓 S3 重複投遞時不存在的物件回 404 而不是 403 → `ignored`，不進 DLQ；Dev 實測）；Q1（A2）：模擬器暫停超過訂艙窗 → `reference_not_found` 信屬於預期，產生器不查 API；Q2：`edi.startDate` Dev、Prod 都是 2026-12-09；EDI dry-run 以 UTC 日為單位。
    - **已知偏離**：P2b 運輸事件的 `transportCall` 缺 DCSA 必填 `transportCallID`，維持現狀（改要遷移 P2b 資料）。
    - 驗證結果：Dev 5 天（12-09～12-12）解析器結果 `archived` 99、`duplicate_event` 3、`quarantined` 3＝產生器預測；檔案進 quarantine 到收信 < 1 分鐘；Prod P1 通過，P2 待 12-25（status §10.24）。
    - 替代方案：Rec 24 2017 版（通用代碼需自行解釋）、SG15 分支；憑記憶寫 UNB／UNZ、購買 ISO 9735；391／392 帶 DEPA／ARRI（兩個來源）；`CNTR#` 分區或 `EQEVT#` 另一條時間軸；Step Functions Standard／Express；直接 `PutEvents` 或 `sns:Publish`（雙寫漏通知、繞過稽核）；壞檔取代好檔；另開注入函數或解析器 `Errors` 告警（多一個告警）；只做事件層或只做檔案層冪等；把 `late` 放進 DCSA 物件；Glue 文字表。
  - **P2e 補充決策（2026-12-13，Chester 逐項確認；PR #112 框架＋央行、#113 Open-Meteo、#114 IMF、#115 IMF 跳動視窗，status §10.25）**：D3、D7、D8 的第一個使用者。
    - **R1** P2e＝擷取、raw、curate（UNLOAD）、DQ＋quarantine、新鮮度、Glue 表、`procurement-dlq`＋告警（每環境第 13 個）；到岸成本 API、儀表板預先計算（D10）、天氣異常、老化提醒在 P2f，且 P2f **不新增告警**（每環境已達 13）。
    - **H1** FRED 條款禁止儲存、快取、併入資料庫（非商業也一樣；API 條款另禁 AI 用途）→ 改向原始發布者 **IMF PCPS**：統計資料特別條款點名涵蓋 Primary Commodity Prices、允許擷取與衍生（須顯名），但一般條款「系統化下載需書面許可」有模糊地帶 → DATA-001：Dev 先做、**Prod 等 IMF 書面確認**（2026-12-14 已寄信）；**2026-12-28 更新**：沒有人工回覆（只收到導向 Copyright Clearance Center 的自動回覆）→ 依 IMF 統計資料特別條款在 Prod 啟用（PR #164，docs/12 DS-02）；DATA-003 延伸到 IMF。**H2** ECB 不做（沒有 TWD、COP、ETB、KES；到岸成本只需要 USD→TWD）。**H3** 關務署 6053 只有每月總值、HS 0901.11 沒有 API → 延到 P2f。**H4** `lots.json` 沒有座標、地名有同名地點 → 每個生豆批次一個 **GeoNames 代表點**（`services/procurement/seed/origins.json`，CC BY 4.0，經 Open-Meteo Geocoding API；座標確定後不改）。
    - **D1** 單一擷取函數（保留併發 1）＋每來源一個排程。**D2** raw＝正規化 JSONL（數值保留原始字串）＋最近視窗；`backfill` 寫完整歷史。**D3** 共用 construct `curate-workflow.ts`，每模組一個狀態機；**沒有 Lambda**（S3、Athena `.sync`、EventBridge、SQS 都用整合）；輸入只有 S3 key、SQL 寫死在定義中。**D4** 快照分區 `snapshot=<dt>`＝上一個快照 ∪ 當天 raw（同鍵取最新）→ 不依賴舊 raw 是否還在、IMF 回溯修正自然生效。**D5** 兩層 DQ：擷取層 zod（壞格式不進 raw；raw 表 `ignore.malformed.json=false` 會讓整個查詢失敗）、curate 層 SQL（跨批次、跳動）。**D6** 擷取函數與 curate 角色直接 `PutEvents`（沒有 DynamoDB 可做 Outbox），加進 bus 白名單（RSK-017）。**D7** 新鮮度查資料日期（能抓到「排程有跑、來源回舊資料」）。**D8** 手動注入只在 Dev（1999 年的假回應，萬一 DQ 漏擋也不混入真實資料）。**D9** S3 → 預設 bus 規則觸發 curate。**D10** 一次加一個來源（A1 框架＋央行、A2、A3、B 文件）。
    - **實作補充（2026-12-14～15）**：UNLOAD 以**呼叫者權限**寫入、輸出依 bucket 預設加密（前置實測）→ curate 角色的 curated 寫入權限就是 UNLOAD 的邊界；DQ 失敗只搬觸發的 raw 物件；事件時間用實際時鐘（測試用 `now` 只影響判斷）；Open-Meteo 固定 `models=era5`、`timezone=auto`、三值全 null 的日子在擷取層略過；IMF 不需要 key、SDMX 3.0 JSON（Chester 選 JSON 不選 CSV）、單位 US cents per pound（基準價為 ICO 紐約現貨價，lineage 記 ICO）；**每環境啟用來源**（config `procurement.sources`）：Prod 在 IMF 確認前沒有任何 IMF 資源（比 H1「只拿掉排程」更嚴，Chester 確認）；**IMF 跳動只檢查最近 24 個月**：backfill（1992 起）只有 1994-07 +51%（真實行情）觸發，歷史仍檢查空值、範圍、衝突（Chester 決定）。
    - 驗證結果：三個來源的 backfill、重跑冪等、三種注入、新鮮度、Prod 拒絕注入／IMF 都通過；**自然排程**：央行 12-14 17:35（兩環境 4,708 筆相同）、Open-Meteo 12-15（每點前進一天、與前一快照重疊數值差異 0）（status §10.25）。
    - 替代方案：照用 FRED（違反條款）、每月手動下載 IMF；ECB 交叉匯率；關務署 6053 總值；行政區中心點；每來源一個函數、單一排程；原始＋JSONL 雙寫、每天存完整歷史；lake 一個通用狀態機（權限變寬、反向依賴）、每張表一個；依年份覆寫、整表重建；只在擷取或只在 curate 做 DQ；預設 bus、直接發 SNS；只看快照日期；雜湊隨機注入、只做單元測試；函數直接 `StartExecution`；Prod 只拿掉 IMF 排程；IMF 用 SDMX-CSV；跳動門檻提高到 60%、backfill 跳過跳動檢查、backfill 從 1995 年起。
  - **P2f 補充決策（2026-12-15，Chester 逐項確認；PR #122 預先計算、#123 staff API、#124 生豆老化、#125–#127 天氣異常，status §10.26）**：D10 的實作；P2e 資料的消費端。
    - **S1** P2f＝預先計算的 JSON＋staff API，每個區塊附出處；**前端延後**（PRC-F-005／008 的驗收改為 API 回應）。**S2** 關務署 HS 0901.11 **不做**：到岸成本、價格趨勢用不到進口量；沒有 API、查詢系統條款未確認（DATA-001）；手動上傳要多一套來源、表與 DQ。
    - **H1** docs/05 的 `analytics.weather_anomaly`（`region` 分區）→ `brewline_analytics.origin_precip_normals`（鍵 `lot_id`）。**H2** PRC-F-007 不直接發 SNS → 事件 → `ops-alerts`。**H3** 查詢時不跑 Athena，只讀預先計算的 JSON。**H4** D10 的「每日工作流」改用 Lambda（組織 Step Functions 已接近免費上限）。**H5** 「連續 30 天無遺漏」最早 2027-01-13 才能驗收。
    - **D1** 新增一個 Lambda `brewline-<env>-procurement-analytics`（保留併發 1、非同步失敗 → `procurement-dlq`）＋每日台北 18:10 → 固定鍵 `analytics/serving/procurement/dashboard.json`；擷取函數權限不變。**D2** Prod 沒有 IMF → 價格區塊 `source_not_enabled`、到岸成本必須輸入 FOB；IMF 確認後只改 config。**D3** 兩條路由放 api stack、`apiStack.addStackDependency(lakeStack)`。**D4** 到岸成本的海運費、關稅率必填；十進位運算；回應附明細、資料日期、出處與「不含營業稅等其他稅費」。**D5** 天氣基準 1991–2020（WMO 標準 30 年），Open-Meteo ERA5 一次性回補成固定基準表；只顯示、不通知。**D6** 入庫＝**推定**（每批最後一筆已抵達貨運的 `ata`，同 P2c G1），門檻在 config（預設 6 個月）；國產批次 `no_intake_record`。**D7** 只在剛跨過門檻那天通知一次（和寫入前的 `dashboard.json` 比對，不寫 DynamoDB）。**D8** PR 依序 A1 → A2 → A3 → A4 → B，一次合併、部署一個。
    - **實作補充（2026-12-15～18）**：CI 的 lookup role 沒有 `kms:Decrypt` → 驗證腳本只 `head-object`，內容由單元測試與手動檢查；咖啡價格、天氣值也用十進位字串；analytics 角色 A1 就固定名稱（A3 進 bus 白名單時不重建）；**META 用 Query 而非 GetItem**（GetItem 沒有 `Select` 參數，`dynamodb:Select` 條件的行為沒有文件；Query 與 P2c 相同、確定；Chester 12-16 決定）；先發事件、再寫檔（重複優於漏發）；**回補起點 1990-12-02**（1991-01-01 的 30 天視窗也完整）、**2/29 不當結束日**（每個 `month_day` 都是 30 年；Chester 12-17 決定）；基準值 `decimal(12,4)`（重跑與跨環境逐位相同）；讀回檢查逐日比對 365 個日曆日；UNLOAD 到表格根目錄需要不帶斜線的根鍵權限（`NormalsRootCheck`，#127）。
    - 驗證結果：到岸成本與 Python `decimal` 相同（誤差 0）；Dev 老化 7 封信、D7 不重寄；基準表 checksum Dev（12-17）＝Prod（12-18）；日曆區間獨立重算＝基準表；Prod 12-18 `weather_anomaly ok`（status §10.26）。
    - 替代方案：同時做前端、查詢時跑 Athena；關務署每月手動上傳；Step Functions 每日工作流、擴充擷取函數；Prod 隱藏價格區塊、改用其他來源；路由放 procurement stack；海運費、關稅率給預設值；基準期 1981–2010 或用近 10 年、天氣異常也通知；入庫實體（要新增資料與 API）；每天都通知、寫 DynamoDB 記錄已通知；GetItem＋`StringEqualsIfExists`（不帶投影的請求可能繞過白名單）；回補 1991-01-01 起（1 月前 29 天只有 29 年）、2/29 併入 2/28 樣本（`years` 38）。
- **後果 Consequences**：
  - 告警：P2a 後每環境 11、P2b 後 12（2026-11-21 實測；P2c、P2d 不新增）、P2e 後 13（2026-12-14 實測）；組織合計 26（每月約 USD 1.6），P2f 不新增（沒有新的告警資源；每次部署的 `verify-ops-stack.sh` 仍通過）。ADR-030 D9 改為管控組織總數、告警費 ≤ USD 2／月，`verify-ops-stack.sh` 與 `verify-simulator-stack.sh` 上限 ≤ 13（不變條件，不寫死目前數量）；P3b 起 ≤ 14（ADR-033）。
  - P2a 本身幾乎不增加費用（告警 +USD 0.10／月／環境）；P2a-2（Firehose）之後增加，開始前先看 Dev 費用（Dev 月預算 2026-11-20 起 USD 10）。
  - Developer 許可集（Dev）新增 Athena（只此 workgroup）、Glue 讀取、lake 讀取、`raw/_smoke/*` 寫入、`kms:ViaService = s3`；Prod 沒有人員查詢路徑。
  - 公開頁的海運資訊全部是模擬資料；真實 AIS 只用於內部覆蓋量測（2026-12-03 結束，不採用）。
- **替代方案 Alternatives considered**：（P2b）模擬器直接寫 DynamoDB（違反 ADR-011）、偵測器自己 `PutEvents`（白名單變寬、雙寫不一致）、每批次一個固定歷史航程（Prod 沒有持續流量）、排程輪詢位置檔（要自己記錄讀取進度）、新建模擬函數（多一個告警）；aisstream 進 Prod 並公開顯示（無授權、覆蓋不足）；Glue crawler（每次至少 10 分鐘計費、schema 漂移）；pyarrow／Glue job（要 Python 或 Glue 費用）；Lake Formation（改變權限模型）；共用一個 DLQ（D8 修訂前的方案，遮蔽失敗）；Glue 目錄加密（帳號層級副作用）。

### ADR-033 P3 強化：偵測通知、landing-zone app、可觀測性、DR 演練 / P3 Hardening

- **狀態 Status**：Accepted（2026-12-19，決定 1–7、Q1–Q2；2026-12-21，PR3 決定 1–3、d 與重複通知的決定）；P3a、P3c、P3b 已實作（status §10.27–§10.29）；DR 演練 2027-01
- **背景 Context**：P0–P2 完成後（docs/00 §7），剩下的缺口是：安全發現沒有人會被通知、OIDC 角色不在 IaC、沒有 API 錯誤告警與總覽畫面、DR 從未演練、設計文件與實際建置差距大。限制：年度 USD 300、Serverless、只用公開資料、單人維運。
- **決策 Decision**：
  1. **範圍與順序**：a 資安偵測 → c OIDC 進 landing-zone → b 可觀測性 → f 文件；e DR 演練 2027-01；d Config 類型唯讀檢查；採購前端、入庫實體移到 P4 之後。
  2. **只通知、不自動處置**：Security 帳號 EventBridge 規則：GuardDuty 嚴重度 ≥ 7（ap-east-2、us-east-1 各一）、CSPM `FAILED`＋CRITICAL／HIGH＋`NEW`＋`ACTIVE`（台北）→ SNS → Email；組織層級外部存取 Access Analyzer（委派 Security、只在台北）。
  3. **`infra/landing-zone` app**：不進 CI，SSO Admin 在 CloudShell 部署；內容為 Security 帳號偵測資源（新建）與 Dev／Prod GitHub OIDC（`cdk import`，全部 Retain）。SCP、RCP、Budgets、Identity Center 維持手動（ADR-017）。
  4. **可觀測性**：每環境一個儀表板 `brewline-<env>-overview`（≤ 40 個指標，告警各算 1 個；放在 api stack，其他資源以名稱引用）；每環境 +1 告警 `api-5xx`（Sum ≥ 1／5 分鐘、1/1、只用 `ApiId`、`notBreaching`；14 天實測 5xx 為 0）。每環境告警上限 14（ADR-030 D9 再修訂）。
  5. **DR 帳號與資料**：Prod 帳號、`drill` 環境（ap-northeast-1、`brewline-drill-*`）；Prod 表 `ExportTableToPointInTime` → S3 → 東京 `ImportTable`，東京新 CMK。
  6. **DR 範圍與通過條件**：只重建 data、auth、ops、events、api（drill 開 smoke test）；RTO ≤ 4 小時（SCP 放寬 → smoke 通過）、RPO ≤ 5 分鐘、匯出與匯入筆數相同、收尾東京資源 0、SCP 讀回與備份相同。
  7. **文件**：套用 status §12 到 v0.1 文件、修 ADR-004／ADR-009、本 ADR、RB-SEC-03、RB-DR-01、README 導覽；分 3 個 PR。
  - **Q1**：Security 帳號 SNS 主題**不用 SSE**（帳號沒有 CMK，新建每年 USD 12；`alias/aws/sns` 不能讓 EventBridge 發布）；主題政策只允許 TLS、只允許本帳號 EventBridge 發布、拒絕非服務主體。
  - **Q2**：PR 1 先建 app 骨架＋偵測（全新、風險低），PR 2 再匯入 OIDC。
  - **d（2026-12-21）**：Prod `Config.1` 自 2026-12-17 FAILED（FSBP 自動啟用的 `SQS.3`、`AutoScaling.3` 需要新類型）→ recorder 加 `AWS::SQS::Queue`、`AWS::AutoScaling::LaunchConfiguration`（57 → 59），不停用控制項、不隱藏。
  - **重複通知（2026-12-21）**：沒有處理的 CSPM finding 每次重新評估都會再寄（約每 12 小時）→ 規則不變；處理方式寫進 RB-SEC-01：修正，或把 Workflow 改成 `NOTIFIED`／`SUPPRESSED`（附理由）。
- **後果 Consequences**：
  - 年費增加約 USD 2.4（告警 +2）；偵測通知、Access Analyzer、儀表板 2 個（免費 3 個全組織共用）約 0；Config 新增 2 個類型約 USD 0.03（一次）。
  - 成員帳號（Dev GuardDuty 範例、Prod CSPM `Config.1`）的發現都在 Security 帳號產生事件並寄信（實測）；Admin 也無法偽造通知。
  - 三個 CI 身分匯入後都已實際使用成功；CI 不能修改自己的身分。
  - `cdk import` 不套用 stack 標籤、`cdk deploy` 不修正 drift → CLI 補標籤；匯入範本只含 Resources → `BootstrapVersion` 等 diff 殘留到下次資源變更。
  - 新增告警或 DLQ 時，儀表板清單要一起改（`verify-ops-stack.sh` 以集合相等檢查）。
- **替代方案 Alternatives considered**：前端放進 P3；自動處置 Lambda；偵測資源用 CLI 建；連 SCP／Budgets 一起匯入；只建儀表板不加告警；OPS-A01–A04 全建；Dev 帳號演練；東京 replica；Security 帳號新建 CMK；EventBridge 只比對第一次出現（做不到，要 Lambda＋狀態）；Security Hub 自動化規則自動 `NOTIFIED`；停用 `SQS.3`／`AutoScaling.3`；隱藏 `Config.1`；每環境 2 個儀表板（超過免費額度）；5xx 錯誤率告警（metric math 計費加倍、低流量時不準）。

### ADR-034 使用者介面：順序、視覺方向與溯源頁改版 / User Interfaces: Order, Visual Direction and the Trace Page

- **狀態 Status**：Accepted（2026-12-22）；修訂 ADR-033 決策 1 的「採購前端移到 P4 之後」
- **背景 Context**：訂貨、烘焙、海運、採購的 API 都已完成但沒有畫面；唯一的介面是公開溯源頁，直接打開只會看到「找不到」。
- **決策 Decision**：
  1. **順序**：溯源頁改版（本 PR）→ DR 演練（2027-01）→ 訂貨平台前端（客戶、內部人員）→ AI 推薦。
  2. **視覺**：烘豆職人的工作檯（深色陶器、紙白、銅色）；警示紅只用於召回、錯誤與缺貨。所有介面中英文同等支援。
  3. **溯源頁**：新增首頁與 3 個固定範例批次；航跡圖加陸地輪廓（DS-13）；字體自帶。讀取路徑仍沒有 Lambda／API／DynamoDB（ADR-031 D2）。
  4. **平台登入（實作時再修訂 ADR-022）**：外部客戶可用 Google 登入，但只限 BrewLine 已開通並連結的帳號；內部人員不能用 Google，維持密碼＋TOTP；不開放個人消費者註冊。
- **後果 Consequences**：費用不變（Free 方案、S3 多約 60 KB）；沒有新的 AWS 資源或告警。靜態檔以 custom resource 屬性傳遞，總量約 88 KB（base64 約 118 KB），再增加大型檔案前要改用 asset 部署。`index.html`、`app.js`、`app.css` 各自快取 5 分鐘，部署後最多約 5–10 分鐘可能新舊混用。
- **替代方案 Alternatives considered**：首頁寫死一個 Prod 批次的 token（依賴真實資料）；列出所有批次（違反防列舉）；Google Fonts／地圖圖磚（要放寬 CSP、有第三方請求）；維持前端在 AI 推薦之後。

### ADR 範本 / ADR Template

```markdown
### ADR-0XX 標題 / Title
- **狀態 Status**：Proposed | Accepted | Superseded by ADR-0YY
- **背景 Context**：
- **決策 Decision**：
- **後果 Consequences**：
- **替代方案 Alternatives considered**：
```

---

## Part B：風險清單 / Risk Register

可能性與影響 Likelihood & Impact：H（高）、M（中）、L（低）

| 編號 ID | 風險 Risk | 可能性 L | 影響 I | 緩解 Mitigation | 負責 Owner |
|---|---|---|---|---|---|
| RSK-001 | aisstream.io 服務中斷或條款變更 / AIS source outage or terms change | M | M | 擷取逾期告警；溯源頁降級顯示；評估替代來源；**ADR-032 D1／D2（2026-11-20）**：公開頁改用模擬航程，aisstream 只在 Dev spike，不是 Prod 依賴；**2026-12-03 spike 結論不採用**，已不是任何環境的依賴（風險關閉） | Chester |
| RSK-002 | AWS 免費額度或定價政策變更 / Free tier or pricing changes | M | M | 每季複查價格；月度成本檢視 | Chester |
| RSK-003 | 安全服務實際成本超出預估 / Security services cost overrun | M | M | 試用期實測（2026-12-03：每年約 USD 64，門檻 90）；ADR-008 定案；月度檢視；超過門檻依 11 §7 順序縮減 | Chester |
| RSK-004 | CloudFront Free 方案額度或規則數不足 / Free plan limits reached | L | M | 監控用量通知；必要時升級 Pro（每月 USD 15） | Chester |
| RSK-005 | 單人維運，無 24/7 回應 / Single maintainer, no 24/7 | H | L | 偵測通知（Security 發現、告警 → Email）、Budget Actions 自動鎖定、低維運架構；**不做自動處置**（ADR-033） | Chester |
| RSK-006 | 誤解資料授權條款 / License misinterpretation | M | M | DATA-001 未確認不上線；每季授權複查 | Chester |
| RSK-007 | SCP 設定錯誤導致自己被鎖住 / Locked out by SCP | L | H | 先套用 Dev OU；保留 Management 帳號緊急存取流程 | Chester |
| RSK-008 | AIS 取樣漏偵測短暫靠港 / Missed short port calls | M | L | 地理範圍加大緩衝；以前後位置推斷；**aisstream 不採用、位置一律來自模擬器（2026-12-03）→ 風險關閉** | Chester |
| RSK-009 | CQI 資料集授權灰色地帶 / CQI data license ambiguity | M | L | 只用分布；README 註明；必要時改以文獻參數產生 | Chester |
| RSK-010 | Bedrock 成本失控或不當輸出 / Bedrock cost or unsafe output | L | M | 配額、預算、Guardrails、規則式退路 | Chester |
| RSK-011 | GitHub 帳號遭入侵影響部署 / GitHub account compromise | L | H | GitHub 強制 MFA；Prod 需人工核准；OIDC 條件限制 | Chester |
| RSK-012 | 非公開的第三方資料或格式不慎混入 / Non-public third-party data leakage into project | L | H | 限制 C-03；EDI 只依公開規格；提交前自我檢查清單 | Chester |
| RSK-013 | 主要區域無 Macie，無法自動偵測 S3 中的個資 / No Macie in the primary region | L | L | 個資只存 DynamoDB（聯絡人欄位層級加密）；DATA-011／012 設計層預防；資料湖 DQ 檢查 Email／電話格式 | Chester |
| RSK-014 | 沒有 WAF，惡意流量只能靠限流與預算控制擋下；execute-api 網址可被直接呼叫 / No WAF; floods are stopped only by throttling and budgets | M | L | ADR-020 的六層控制；Budget Actions；前端上線時加 CloudFront＋WAF 並評估關閉 execute-api 預設端點 | Chester |
| RSK-015 | 已撤銷的帳號在 access token 到期前仍可呼叫 API；staff MFA 無法由 Cognito 強制 / Revoked users keep API access until token expiry; staff MFA not enforceable per group | M | M | Token **15 分鐘**（A2a）；部署後驗證偵測 staff 未設 TOTP；高風險操作（A2 之後）在 Lambda 再查使用者狀態 | Chester |
| RSK-016 | A3（取消、逾時釋放）之前，已預留的庫存不會自動釋放；單筆最多可預留 500 kg，可能佔滿某商品全部庫存 / Reserved stock is never released before A3; one order may reserve a product's entire stock | M | M | 只有核准開通的租戶能下單（不開放註冊）；路由限流；`GET /admin/products/{id}/stock` 監看 reserved；A3 加入取消與逾時釋放 | Chester（**A3c／A3d 已緩解**：staff 可取消、未確認訂單 Dev 10 分／Prod 48 小時自動取消並釋放；剩餘風險：48 小時內仍可佔住庫存） |
| RSK-017 | 自訂 bus 沒有資源政策時，同帳號內有 `events:PutEvents` 的身分可偽造 `brewline.*` 事件 / Forged internal events | L | M | **已緩解（2026-11-17）**：bus 資源政策 Deny 白名單以外的 `PutEvents`；剩餘：SSO Admin 與 CloudFormation 執行角色 | Chester |
| RSK-018 | 模擬器帳號 custom resource 有 Cognito 管理權限（IAM 無法依群組限制），理論上可把帳號加進 staff / Simulator provisioning role can manage Cognito users | L | M | 只由 CloudFormation 呼叫；修改需 CI 或 Admin；執行中的模擬器函數只有 `AdminInitiateAuth`；驗證腳本檢查模擬帳號不在 staff | Chester |
| RSK-019 | 公開溯源頁輸出錯誤欄位，洩漏租戶、訂單或貨運識別碼 / Public trace page leaks internal fields | L | M | 寫入時白名單**建構**投影；單元測試與 `verify-trace-stack.sh` 搜尋內部識別碼為 0；讀取路徑沒有資料庫權限 | Chester |

風險清單於每季複查，新增或變更紀錄於 Git 歷史。
The register is reviewed quarterly; changes are tracked in Git history.
