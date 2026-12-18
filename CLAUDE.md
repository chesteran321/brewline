# CLAUDE.md — BrewLine 工作規則 / Working Rules

BrewLine 是在 AWS 上建置的 B2B 精品咖啡供應平台，用來展示 AWS Solutions Architect 能力的**非商業作品集**。
BrewLine is a non-commercial AWS Solutions Architect portfolio: a B2B specialty-coffee supply platform.

## 文件優先順序 / Document precedence

1. `docs/landing-zone-status.md` — 實際建置結果，最權威 / As-built, authoritative.
2. `docs/00`–`docs/14` — v0.1 設計初稿；與 status 衝突時以 status 為準 / v0.1 drafts; status wins on conflict.

## 固定事實 / Fixed facts

| 項目 Item | 值 Value |
|---|---|
| 主要區域 Primary region | `ap-east-2`（台北 Taipei）— 所有工作負載 / all workloads |
| 全域服務 Global | `us-east-1`（CloudFront ACM、帳單 billing） |
| DR 演練 Drill | `ap-northeast-1`（東京），平時被 `scp-region-restrict` 拒絕 / denied except during drills |
| Management | `324200381393` |
| Security | `978684888186` |
| Prod | `062868712468` |
| Dev | `610935435571` |
| 年度預算 Annual budget | ≤ USD 300 |
| IaC | AWS CDK（TypeScript），Node 24 LTS（本機、CI），Lambda `Runtime.NODEJS_24_X`（ADR-023） |
| CDK bootstrap | qualifier `hnb659fds`，Dev / Prod 的 ap-east-2 與 us-east-1 |

### 共用資料層 / Shared data layer（ADR-018）

| 項目 Item | 值 Value |
|---|---|
| Stack | `brewline-<env>-data`（Prod 終止保護） |
| KMS CMK | `alias/brewline-<env>-data`，年度輪替；每帳號 1 把，S3／SQS／SNS 共用；key policy 允許 `cloudwatch`／`events`／`ses` 只做 `Decrypt`／`GenerateDataKey*`（ADR-029，加密 SNS 主題用） |
| DynamoDB | `brewline-<env>-core`，CDK `TableV2`（= `AWS::DynamoDB::GlobalTable`），鍵 `pk`／`sk`，TTL `expires_at` |
| Streams | `NEW_AND_OLD_IMAGES`（A3a，事件來源）；**不要改 view type** |
| 取得名稱／ARN | SSM `/brewline/<env>/data/{table-name,table-arn,kms-key-arn,table-stream-arn}`（不要用 CloudFormation Export） |

- cdk-nag `AwsSolutions-DDB3` **不檢查** `CfnGlobalTable`；PITR／CMK／刪除保護由 `lib/aspects/data-protection.ts` 把關。
- 新增 GSI：一次 PR 只加一個（CloudFormation 每次更新只能新增一個 GSI）。
- 不要把 `TableV2` 改成 `Table`（資源類型不同 → 取代 → 資料遺失）。

### 身分層 / Identity layer（ADR-022）

| 項目 Item | 值 Value |
|---|---|
| Stack | `brewline-<env>-auth`（module `identity`；Prod 刪除保護＋終止保護） |
| User pool | Cognito **Essentials**，不開放自助註冊；群組 `cafe`、`simulator`、`staff`、`simulator-roastery` |
| 授權 | pre token 觸發器 V2 把群組轉成 access token scope（`services/identity/src/scopes.ts`）；API 路由用 scope 授權 |
| 租戶 | `custom:tenant_id`（`t_<ULID>`，任何 app client 都不能寫；**建立後不可刪除或改名**） |
| 取得 ID | SSM `/brewline/<env>/auth/{user-pool-id,user-pool-arn,web-client-id,issuer,simulator-client-id}` |
| 烘焙廠（ADR-031 D6） | scope `brewline/roastery`（staff 也有）；群組 `simulator-roastery`（無租戶、無 admin、`synthetic`）；操作員群組最多一個、不可與租戶群組並存 |
| 模擬器 client（ADR-030） | `simulator`（`ADMIN_USER_PASSWORD_AUTH`，Dev／Prod）；經由它只有 `simulator` 群組拿得到 scope；`simulator` 群組的 token 有 `synthetic: "true"` claim。觸發器從 SSM 讀 client ID（**不要**改成環境變數：會循環依賴） |
| Token | Access／ID **15 分鐘**、refresh 7 天（RSK-015） |
| 租戶隔離 | 角色 `brewline-<env>-tenant-access`：訂單函數（角色名稱必須是 `brewline-<env>-orders-*`）以 session tag `tenant_id` 扮演；`LeadingKeys = TENANT#${aws:PrincipalTag/tenant_id}` **完全比對**；商品只能改庫存欄位（ADR-024） |

### 訂貨 API / Ordering API（ADR-020、ADR-021）

| 項目 Item | 值 Value |
|---|---|
| Stack | `brewline-<env>-api`（module `ordering`；Prod 終止保護） |
| 類型 | HTTP API，Cognito JWT authorizer；**每條路由必須有 scope**（`lib/aspects/api-guardrails.ts`） |
| WAF | A1 不掛（ADR-020）；靠 JWT、scope、stage 限流、保留併發、DynamoDB 上限、Budget Actions |
| 商品資料 | `PRODUCT#<id>`／`META`（每次部署覆寫）、`STOCK`（只寫一次，部署不重設庫存）；目錄由 GSI1 `gsi1pk=CATALOG` 查詢 |
| IAM | `dynamodb:LeadingKeys` 限定 `PRODUCT#*`／`CATALOG`；**絕不授予 Scan**（`ForAllValues` 對空集合為 true）並明確 Deny |
| 驗證 | Dev 每次部署跑 smoke test custom resource（失敗即 rollback）；CI 跑 `scripts/verify-api-stack.sh` |
| 訂單（ADR-025） | `POST /orders`（`orders.write`、`Idempotency-Key`）、`GET /orders`、`GET /orders/{id}`（`orders.read`）；一個 `TransactWriteItems`＝冪等記錄＋訂單＋扣庫存；sk `ORDER#<ULID>`；每筆 ≤ 25 個商品、每個 1–500 kg；訂單函數角色**沒有** DynamoDB 權限，只能扮演租戶角色 |
| staff 訂單（ADR-027） | `GET /admin/orders?status=`、`GET`／`PATCH /admin/tenants/{tenantId}/orders/{orderId}`（`brewline/admin`）；狀態機在 `order-lifecycle.ts`；一個交易＝訂單（條件：原狀態）＋庫存（SHIPPED 消耗、CANCELLED 釋放）；staff 函數**不扮演**租戶角色 |
| 逾時取消（ADR-028） | `OrderCreated` → Standard `brewline-<env>-order-lifecycle`：Wait（Dev 10 分／Prod 48 小時）→ 仍是 CREATED 就取消並釋放庫存（`system:timeout`）；冪等靠條件寫入，不靠執行名稱 |
| 聯絡人（A4c） | `GET`／`PUT /tenant/contact`（`profile.read`／`profile.write`，**只有 cafe**）；`TENANT#<t>`／`CONTACT#primary`；`name`、`email`、`phone`、`address` 逐欄 KMS 加密，context `{tenant_id, field}`；租戶角色只能用自己的 `tenant_id` context（ADR-029 D2）；**日誌不得記錄聯絡人內容** |
| 定期補貨（A4e） | `POST`／`GET /replenishments`、`DELETE /replenishments/{id}`（沿用 `orders.write`／`orders.read`）；`TENANT#<t>`／`REPL#<ULID>` 是正本，Scheduler 群組 `brewline-<env>-replenish`、排程 `<tenant_id>-<replenishment_id>`、台北 09:00；每租戶 ≤ 5；刪除＝軟刪除（租戶角色沒有 DeleteItem）；執行函數 `brewline-<env>-ordering-replenish`（角色 `orders-replenish`）重用下單程式，冪等鍵＝補貨 ID＋台北日期；庫存不足 → `ReplenishmentFailed` → 寄信、不重試 |
| 溯源（ADR-031，S2a） | `LOT#<id>/META`（種子 `seed/lots.json`，產地欄位必須與商品一致）、`ROAST#<r_…>/META`、邊 `LOT#/ROAST#<日期>#<id>`、`ROAST#/ORDER#<t>#<o>`；**不要加 GSI2**；`POST /admin/roasts`（Idempotency-Key → 批次 ID）、`PATCH /admin/roasts/{id}`（ROASTED → QR token）、`POST …/recall`（**只有 admin**）、`POST /admin/products/{id}/restock`（`expected_version`）、`GET /admin/trace?lot=|roast=|tenant=&order=`；`→ROASTED` 需全數分配到已烘焙批次；synthetic 呼叫者只碰模擬資料 |
| 溯源 edge（ADR-031 D4，S2b） | `brewline-<env>-edge`（**us-east-1**）：ACM `trace.<網域>`＋CLOUDFRONT web ACL（≤ 5 條規則，Free 方案）；ARN 以 config `trace.edge` 交給台北（兩階段，**不要**用 `crossRegionReferences`） |
| 溯源公開頁（ADR-031 D2，S2c） | `brewline-<env>-trace`（台北）：私有 S3（只經 OAC）＋CloudFront（edge 的憑證與 web ACL、managed 政策、403/404 → 404）＋ `AWS::PricingPlanManager::Subscription`（Free）＋DNS；`RoastBatchRoasted`／`RoastBatchRecalled`（`source=brewline.traceability`，**detail 不含 QR token**）→ 投影函數寫 `v1/<token>.json`（**白名單建構**，`services/traceability/src/projection.ts`）；QR＝`https://trace.<網域>/#<token>`；讀取路徑沒有 Lambda／API／DynamoDB；**Free 方案只能用 managed 快取／回應標頭政策、沒有存取日誌** |
| 測試商品 | Dev 專用 `p-9001`（併發）、`p-9002`（smoke），不設 `gsi1pk` → 不在目錄 |
| 訂單測試 | Dev 手動：`infra/app/scripts/run-order-tests.sh`（冪等風暴、搶庫存、IAM 探測；函數 `brewline-dev-ordering-order-tests`）；其他模式 `timeout-setup`／`timeout-check`、`notify-setup`、`replenish-check`、`cleanup`（Email 只放 invoke payload） |
| 模擬資料（ADR-030 D6） | 訂單的 `synthetic: true` 只依 JWT claim 寫入（body 帶此欄位 → 400）；staff DTO 與事件 detail 有，咖啡廳 DTO 沒有；API 位址在 SSM `/brewline/<env>/api/endpoint` |
| 合約 | `api/openapi.yaml` |

### 事件層 / Event layer（ADR-026）

| 項目 Item | 值 Value |
|---|---|
| Stack | `brewline-<env>-events`（module `events`；Prod 終止保護） |
| Bus | `brewline-<env>`；SSM `/brewline/<env>/events/{bus-name,bus-arn}` |
| 來源 | DynamoDB Streams → `brewline-<env>-events-stream-publisher`（台北**沒有** Pipes、Archive）；事件過濾只處理訂單與庫存 |
| 事件 | `source=brewline.ordering`：`OrderCreated`、`OrderStatusChanged`、`StockLow`；detail 白名單、`event_id`＝stream eventID（下游去重） |
| 發布者白名單 | bus 資源政策 Deny 白名單以外的 `PutEvents`（RSK-017）；**新增會發布事件的函數時，角色名稱要加進 `EventsStack.publisherRoleNames()`** |
| 留存 | 規則寫入 `/aws/events/brewline-<env>`（取代 Archive）；DLQ SSE-SQS |

### 維運通知 / Ops notifications（ADR-029）

| 項目 Item | 值 Value |
|---|---|
| Stack | `brewline-<env>-ops`（module `ops`；Prod 終止保護）；部署順序 data → auth → **ops** → events → api |
| 主題 | `brewline-<env>-ops-alerts`（CMK 加密、僅 TLS、只有本帳號 CloudWatch／EventBridge 可發布）；SSM `/brewline/<env>/ops/alerts-topic-arn` |
| 告警 | 每個 stack 結尾呼叫 `notifyAlarms(this, envName)` → 所有告警的 ALARM／OK 都通知主題（新告警自動涵蓋） |
| 訂閱 | **手動** CLI 訂閱並確認（Email 不進 repo、不印在 CI summary） |

### 訂單通知信 / Order e-mail（ADR-029 D1／D5，A4d）

| 項目 Item | 值 Value |
|---|---|
| Stack | `brewline-<env>-notify`（module `notifications`；Prod 終止保護）；部署順序最後（需要租戶角色與 bus） |
| 網域 | `brewline-demo.click`（Prod 帳號 Route 53 註冊，zone `Z039360620HRFCTYO5R5J`）；Dev 用 `dev.brewline-demo.click`（Dev 帳號 zone，Prod 以 config `mail.delegations` 委派） |
| SES | 網域身分＋Easy DKIM 2048＋MAIL FROM `mail.<網域>`＋DMARC `p=quarantine; adkim=s; aspf=r`；configuration set `brewline-<env>-mail` → `ops-alerts`；**沙盒**（收件信箱手動驗證，不進 repo） |
| 通知函數 | `brewline-<env>-notifications-order-notifier`，角色 `brewline-<env>-orders-notify`（扮演租戶角色讀聯絡人／解密）；只寄 建立／確認／出貨／取消；`NOTIFY#<event_id>` 條件寫入防重複；`example.com` 等保留網域不寄；**日誌不記錄收件地址** |
| 區域注意 | CDK 內建資料誤判台北沒有 `AWS::SES::*`；新增資源類型前用 `aws cloudformation describe-type --region ap-east-2` 實測 |

### 模擬器 / Simulator（ADR-030，docs/07）

| 項目 Item | 值 Value |
|---|---|
| Stack | `brewline-<env>-simulator`（module `simulator`；Prod 終止保護）；部署在 api 之後 |
| 帳號 | 部署時由 custom resource 建立 `sim-NNN@example.com`（群組 `simulator`，tenant_id 由 `config.ts` 的 `simulator.seed` 決定）；**改種子會產生新的一批租戶** |
| 密碼 | SSM `/brewline/<env>/simulator/credentials`（SecureString，CMK）；只有帳號 custom resource 能寫、執行函數能讀；**不要手動讀或印出** |
| 開關 | SSM `/brewline/<env>/simulator/state`＝`paused`／`running`；只在第一次建立（`paused`），部署不覆蓋；其他值都當成 `paused` |
| 執行 | `brewline-<env>-simulator-run`，台北 08:05–19:05 每小時（含 `shipments` 段）＋`brewline-<env>-simulator-voyages` 每 30 分（`:20`／`:50`，24 小時，`{"segment":"positions"}`）；執行角色只有 `AdminInitiateAuth`＋讀 3 個參數＋`s3:PutObject` **只限** `raw/positions/source=sim/*`（RSK-018 的 Cognito 管理權限只在帳號 custom resource） |
| 產生器 | `services/simulator/src/generator.ts`（純函數）：同一組（種子、日期、小時）→ 同一份計畫與冪等鍵；手動 `{"dryRun": true, "date": …}` 回傳計畫雜湊；`{"probe": true}` 只探測。**改季節／星期／小時權重或挑選邏輯會改變冪等鍵以外的內容 → 同一小時重跑會 422** |
| 規則 | 模擬流量一律走公開 API（ADR-011），不直接寫 DynamoDB；預期沒達成就丟錯（觸發 `Errors` 告警），不用自訂指標 |
| 模擬烘焙廠（ADR-031 D8，S2d） | `sim-roaster@example.com`（`simulator-roastery`，無租戶）；**同一個** run 函數（方案 A，共用 `run-errors` 告警）：每小時確認 90%、16 時排烘＋補貨、09 時烘焙（QR）、14 時出貨、出貨 2 天後完成（`services/simulator/src/roastery.ts`）；手動 `{"roastery": "<步驟>"}`；**告警已滿 10 個：新增要付費並修訂 ADR-030 D9，不要合併 DLQ** |

### 資料湖、海運追蹤與採購 / Data lake, shipment tracking and procurement（ADR-032，status §10.21、§10.22、§10.24–§10.26）

| 項目 Item | 值 Value |
|---|---|
| Lake | `brewline-<env>-lake`（module `data-lake`）：SSE-KMS（資料層 CMK＋Bucket Key → KMS 加密內容是 **bucket ARN**）；S3 → EventBridge 用 L1 `EventBridgeConfiguration`（**不要**用 L2 `eventBridgeEnabled`：會加 custom resource Lambda）；SSM `/brewline/<env>/lake/*` |
| 海運 Stack | `brewline-<env>-shipment`（module `shipment`；Prod 終止保護）；部署順序 … → api → lake → **shipment** → simulator → trace |
| 訂艙 API | `POST /admin/shipments`（`brewline/roastery`、`Idempotency-Key`）、`GET /admin/shipments[?lot=]`、`GET /admin/shipments/{id}`；伺服器依 `lot-routes.json` 決定 POL／POD；TW 批次 400 `no_sea_route` |
| 資料 | `SHIP#<id>/{META,EVT#…,TRACK}`、邊 `LOT#/SHIP#<出發>#<id>`、`VESSEL#/VOY#<出發>#<id>`；**不加 GSI**；邊的寫入以 `dynamodb:Attributes` 限制（`services/shipment/src/edge-attributes.ts`） |
| 偵測 | `brewline-<env>-shipment-voyage-detector`（保留併發 1）：預設 bus 規則只比對 `raw/positions/`；DCSA T&T 2.2.0 `DEPA`／`ARRI`；失敗 → `shipment-dlq`（告警，每環境 12 個）；**沒有** `PutEvents`：`VesselDeparted`／`VesselArrived` 由 Streams 發布函數產生 |
| 種子 | `services/shipment/seed/`：港口 10 個（座標＝World Port Index，`coordinates_status: wpi`；改回 `provisional` 會讓模擬器拒絕訂艙）；**開始訂艙後不要改座標或航點**（`planned_arrival` 改變 → 同一冪等鍵 422） |
| 虛構識別碼 | 船 `SIMV-nn`／`Demo <鳥名>`、`BLDEMO…`、`D<nnn>E`、貨櫃 `DMQU`（備用 `XBWU`）；貨櫃號、訂艙號不進事件、公開頁、日誌 |
| EDI（P2d，§10.24） | IFTSTA MIG：`docs/edi/iftsta-mig.md`（UNTDID D.24A、Rec 24 Rev. 6.1、SG5、只做報文層）；**目錄與代碼表檔不進 repo**（D.24A 授權不得修改後散布）；解析器 `brewline-<env>-shipment-edi-parser`（保留併發 1、預設 bus 規則只比對 `edi/inbound/`）→ 設備事件 `SHIP#…/EVT#…`＋標記 `EDIFILE#<sha256>`；壞檔 → `edi/quarantine/`＋`EdiParseFailed`（Streams 第 5 條過濾，**ESM 預設上限 5**）→ `ops-alerts`；模擬器 `positions` 段寫 `edi/inbound/`（只能寫這裡）；`edi.faults` Prod 全 0；**開始產生後不要改事件偏移量或比例**（同一時間窗內容會改變）；重新處理同一檔要先刪標記 |
| 採購（P2e，§10.25） | `brewline-<env>-procurement`（module `procurement`；Prod 終止保護）：擷取函數 `brewline-<env>-procurement-ingest`（保留併發 1；`{source}`、`{source, backfill}`、`{check:"freshness"}`，Dev 另有 `inject`、`now`）→ `raw/<source>/dt=` JSONL → 預設 bus 規則 → `brewline-<env>-procurement-curate`（Standard、**沒有 Lambda**、SQL 寫死在定義，`lib/constructs/curate-workflow.ts`）→ DQ → `curated/<table>/snapshot=<dt>/`（UNLOAD）或 `quarantine/`＋`DataQualityFailed`（`source=brewline.data`，兩個角色在 bus 白名單）；**每環境啟用來源** config `procurement.sources`（Prod 在 IMF 書面確認前沒有 `imf-pcps`，**未啟用的來源沒有任何資源**）；成功＝最後狀態 `SnapshotWritten`（`Quarantined` 也是 SUCCEEDED）；告警每環境 13（**已達上限，P2f 不新增**）；**origins.json 座標確定後不要改**；新增來源：adapter（`services/procurement/src/sources/`）＋SQL（`sql.ts`）＋CDK 欄位＋排程＋驗證腳本 |
| 採購消費端（P2f，§10.26） | `brewline-<env>-procurement-analytics`（保留併發 1，每日台北 18:10）→ **固定鍵** `analytics/serving/procurement/dashboard.json`（`schema 1`；不含任何貨運、租戶識別碼）；staff API `GET /admin/procurement/dashboard`、`POST /admin/procurement/landed-cost`（**只有 `brewline/admin`**，api stack，lake 先部署）；老化 `GreenLotAging`（`source=brewline.procurement`，analytics 角色在 bus 白名單；META 用 **Query** 不用 GetItem）；`now` 只在 Dev；天氣基準 `brewline_analytics.origin_precip_normals`（手動 `{build:"weather-normals"}`，回補 `{source:"open-meteo", baseline:{lots}}` **一次 1 點、同步呼叫**；UNLOAD 到表格根目錄需要 `NormalsRootCheck`）；**2028-11 前重建** |
| 驗證 | 唯讀驗證角色**看不到 Lambda 環境變數的值**：驗證腳本檢查 IAM 政策模擬，環境變數只在看得到時判定 |

### Lambda 標準 / Lambda standard（ADR-023）

- 一律用 `lib/constructs/brewline-function.ts`：Node 24、arm64、X-Ray、保留併發、自建 log group（Dev 7 天／Prod 30 天）、esbuild 打包（含 AWS SDK）。
- `lib/aspects/lambda-guardrails.ts` 在 synth 時檢查；CDK 內部函數需用 `LambdaGuardrailsChecker.exempt(scope, reason)` 明確豁免。
- cdk-nag `AwsSolutions-L1`（最新 runtime）以 `LATEST_RUNTIME_ACK` acknowledge：`nodejs26.x` 仍是 Lambda 預覽版，GA 前維持 Node 24（ADR-023 修訂）。新的 CDK provider 框架函數也要加上這個 acknowledge。
- Lambda 程式碼在 `services/`（獨立 package：`npm ci && npm test`）。

### CI/CD 身分 / CI/CD identities（GitHub OIDC）

| 角色 Role | 帳號 Account | 信任 `sub` | 用途 Use |
|---|---|---|---|
| `gha-readonly` | Dev、Prod | `repo:chesteran321@219534971/brewline@1451431799:pull_request` | PR 的 `cdk diff`（只能扮演 lookup role） |
| `gha-deploy-dev` | Dev | `repo:chesteran321@219534971/brewline@1451431799:ref:refs/heads/main` | main 合併後部署 Dev |
| `gha-deploy-prod` | Prod | `repo:chesteran321@219534971/brewline@1451431799:environment:production` | 經 `production` environment 核准後部署 Prod |

> **`sub` 格式**：GitHub 簽發的 `sub` 含不可變 ID（`<owner>@<owner_id>/<repo>@<repo_id>`；帳號 ID `219534971`、repo ID `1451431799`）。信任政策用 `StringEquals` 逐字比對，不要用 `*` 兼容舊格式。repo 刪除後以同名重建，ID 會改變，需更新信任政策。

## 絕對規則 / Hard rules

- **不使用任何 AWS 存取金鑰**（IAM User access key、長期憑證）。人員走 IAM Identity Center；CI 走 OIDC。
  **Never use AWS access keys.** People use IAM Identity Center; CI uses OIDC.
- **不要直接 push 到 `main`**。一律開分支、開 PR。
  **Never push to `main`.** Branch and open a PR.
- **不使用任何非公開的第三方資料或格式**（限制 C-03）。EDI 只依 UN/EDIFACT 公開目錄與 DCSA 公開標準自行設計。
  **No non-public third-party data or formats.** EDI follows public UN/EDIFACT / DCSA specs only.
- 區域一律 `ap-east-2`，除非是 CloudFront 憑證（`us-east-1`）。
- Serverless 優先；不建立 NAT Gateway、常駐 EC2、Kinesis Data Streams、MSK 等常駐計費資源（多數已被 `scp-deny-expensive` 拒絕）。
- 不把機密寫進程式碼、環境變數或 repo。第三方 API key 放 SSM Parameter Store SecureString。
- 這是**公開 repo**：不要提交 Email、存取入口網址、break-glass 細節、密碼或任何憑證。

## 工作方式 / How to work

- 回答使用繁體中文，關鍵術語附英文。
- 每一步附「學習重點」說明原因；每一步完成後提供驗證方式（正向 + 反向測試）。
- 給 CLI 指令時，先 `aws sts get-caller-identity` 確認身分，對台北的指令加 `--region ap-east-2`。
- 新增 AWS 資源前：確認該服務在 ap-east-2 可用（見 status §2）、估算成本、確認 cdk-nag 通過。
- cdk-nag 的刻意例外用 `Validations.of(construct).acknowledge({ id, reason })`，並在 PR 說明原因。
- 每個資源都要有標籤 `project`、`env`、`module`、`owner`（由 `infra/app/lib/aspects/required-tags.ts` 強制）。
- 完成影響基礎設施或治理的重要變更後，提醒更新 `docs/landing-zone-status.md`。

## 錯誤訊息判讀 / Reading AWS errors

| 訊息 Message | 查 Check |
|---|---|
| `explicit deny in a service control policy` | SCP（政策 ID 對照 status §4；`p-mljh1epv` 代表預算鎖定中） |
| `resource control policy` | RCP `rcp-data-perimeter` |
| `no identity-based policy allows` | IAM 角色權限 |
| `Not authorized to perform sts:AssumeRoleWithWebIdentity` | OIDC 信任政策的 `sub` / `aud` 條件 |

## 常用指令 / Common commands

```bash
(cd services && npm ci && npm test)   # Lambda 程式碼 / Lambda code
cd infra/app
npm ci
npm test
npx cdk synth -c env=dev     # 不需要 AWS 憑證 / no AWS credentials needed
npx cdk diff  -c env=dev --no-change-set
```
