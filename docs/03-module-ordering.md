# 03 訂貨模組 / Ordering Module

> 需求前綴 Prefix：ORD｜優先階段 Phase：P1
> 相關文件 Related：[01 架構](01-architecture.md)｜[04 溯源](04-module-traceability.md)｜[10 資安](10-security.md)
>
> **實作狀態 Status**：A1–A4 完成（2026-11-12～16，[status §10.5–§10.15](landing-zone-status.md)，ADR-020–ADR-029）。本文件 v0.2（2026-12-21）依實作更新；細節以 status 為準。

---

## 1. 目的 / Purpose

讓咖啡廳（租戶）線上瀏覽商品、下單、設定定期補貨，並追蹤訂單狀態；內部人員可確認訂單與安排烘焙。
Enable cafés (tenants) to browse products, place orders, set up recurring replenishment, and track status; staff confirm orders and schedule roasting.

## 2. 範圍 / Scope

| 包含 In scope | 不包含 Out of scope |
|---|---|
| 商品目錄、下單、訂單狀態、定期補貨、用量預估 | 真實金流（以模擬付款取代）/ Real payments (mocked) |
| 多租戶隔離 / Multi-tenant isolation | 發票開立 / E-invoicing |
| 訂單通知信 / Order emails | 物流配送整合 / Last-mile delivery integration |

## 3. 功能需求 / Functional Requirements

| 編號 ID | 需求 Requirement | 優先 Priority | 實作服務 Implemented by | 驗證 Verified by |
|---|---|---|---|---|
| ORD-F-001 | 咖啡廳帳號由內部人員建立開通（**不開放自助註冊**，ADR-022）/ Accounts are created by staff; no self sign-up | Must | Cognito（`selfSignUpEnabled: false`）、`custom:tenant_id` | ✅ 反向：`sign-up` → `NotAuthorizedException` |
| ORD-F-002 | 瀏覽商品目錄，含產地、處理法、杯測分數、價格、庫存狀態 / Browse catalog | Must | API Gateway、Lambda、DynamoDB（GSI1 `CATALOG`） | ✅ smoke test（咖啡廳只看到 `stock_status`，不含公斤數） |
| ORD-F-003 | 下單時同時預留庫存，庫存不足則整筆失敗 / Atomic stock reservation | Must | DynamoDB `TransactWriteItems`（冪等記錄＋訂單＋扣庫存，ADR-025） | ✅ 100 個請求搶 10 kg 不超賣 |
| ORD-F-004 | 下單 API 支援 Idempotency-Key，重送不產生重複訂單 / Idempotent order creation | Must | **同一交易內的冪等記錄** `IDEMP#<key>`（TTL 24 小時）；不用 Powertools Idempotency（ADR-025） | ✅ 同一個 key 同時 10 次 → 1 筆 |
| ORD-F-005 | 訂單狀態流轉：建立 → 確認 → 排程烘焙 → 已烘焙 → 出貨 → 完成 / Order state machine | Must | **staff API 推進**（ADR-027，狀態以 DynamoDB 為準）；Step Functions **只負責逾時取消**（ADR-028，Dev 10 分／Prod 48 小時）；模擬烘焙廠呼叫同一組 API（ADR-031 D8） | ✅ smoke test 走完生命週期；逾時端到端 |
| ORD-F-006 | 狀態變更時寄送電子郵件通知（建立、確認、出貨、取消）/ Email on status change | Should | 事件 → 通知 Lambda → SES（`NOTIFY#<event_id>` 防重複，ADR-029 D5） | ✅ Dev 端到端 4 封；SPF／DKIM／DMARC pass |
| ORD-F-007 | 設定定期補貨（每週／雙週／每月）/ Recurring replenishment | Should | EventBridge Scheduler（每筆一個排程，台北 09:00）、Lambda（重用下單程式） | ✅ `replenish-check` 10/10 |
| ORD-F-008 | 依歷史訂單預估「豆子預計用完日」/ Predict run-out date | Could | **未實作** | — |
| ORD-F-009 | 內部人員可查看所有租戶訂單並更新狀態 / Staff view and update | Must | scope `brewline/admin`（或 `roastery`）、staff 函數用自己的角色（不扮演租戶角色） | ✅ 權限測試（cafe → 403） |
| ORD-F-010 | 模擬付款：訂單建立後標記 `PAID_MOCK` / Mock payment | Must | Lambda | ✅ |

## 4. 非功能需求 / Non-Functional Requirements

| 編號 ID | 需求 Requirement | 目標 Target |
|---|---|---|
| ORD-N-001 | 租戶只能存取自己的資料，於資料庫層強制 / Tenant isolation enforced at data layer | 跨租戶存取測試 100% 失敗 / 100% denied（✅ 租戶真實憑證 IAM／KMS 探測全部 `AccessDenied`） |
| ORD-N-002 | 下單 API p95 延遲 / p95 latency | < 500 ms |
| ORD-N-003 | 每租戶限流 / Per-tenant throttling | **HTTP API 無法原生做到**（只有 stage 與路由限流，ADR-021）→ A2 決定只做路由限流：`POST /orders` Prod 10／20、Dev 2／5 req/s（已知限制） |
| ORD-N-004 | 訂單資料保留 / Order retention | 帳號存續期間 + 2 年 |
| ORD-N-005 | 聯絡人個資最小化：僅姓名、Email、電話、地址 / PII minimization | 欄位審查；4 欄逐欄 KMS 加密（ADR-029 D2） |

## 5. 租戶隔離設計 / Tenant Isolation Design（ADR-024）

1. Cognito 使用者帶自訂屬性 `custom:tenant_id`（`t_<ULID>`，任何 app client 都不能寫）；pre token 觸發器把它放進 **access token** 的 `tenant_id` claim。
2. 訂單函數（角色名稱 `brewline-<env>-orders-*`）**本身沒有 DynamoDB／KMS 權限**。它從已驗證的 JWT 取出 `tenant_id`，以 `sts:AssumeRole`＋`sts:TagSession` 帶 session tag 扮演 `brewline-<env>-tenant-access`，取得最長 1 小時的租戶憑證（依租戶快取）。
   Order functions have no data permissions; they assume the tenant role with a `tenant_id` session tag.
3. 信任政策：只允許 `orders-*` 角色；tag 必須是 `t_` ＋ 26 個字元（以 26 個 `?` 比對）、`aws:TagKeys` 只能是 `tenant_id`。
4. 權限：自己的分割區用 `LeadingKeys` **完全比對**（`StringEquals`，不是前綴）；商品只能讀，以及只改庫存欄位（`dynamodb:Attributes`、`ReturnValues` 不可 `ALL_*`）；交易需要 `ConditionCheckItem`；明確 Deny `Scan`；沒有 `DeleteItem`；KMS 限 `kms:ViaService`，聯絡人欄位另限 encryption context（ADR-029 D2）。
5. 即使程式碼有漏洞，IAM 也會拒絕跨租戶讀寫。/ Even with an app bug, IAM denies cross-tenant access.

```json
{
  "Sid": "OwnTenantItems",
  "Effect": "Allow",
  "Action": ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:ConditionCheckItem"],
  "Resource": "arn:aws:dynamodb:ap-east-2:<account>:table/brewline-<env>-core",
  "Condition": {
    "ForAllValues:StringEquals": {
      "dynamodb:LeadingKeys": ["TENANT#${aws:PrincipalTag/tenant_id}"]
    }
  }
}
```

- **v0.1 範例的錯誤**：`StringLike` 加結尾 `*` 是前綴比對，`t_1` 也能存取 `TENANT#t_12…`；也缺 `ConditionCheckItem` 與信任政策的 `sts:TagSession`。
  The v0.1 example used a prefix match (`*`), which would let `t_1` reach `t_12…`.

## 6. 資料模型 / Data Model（DynamoDB 單表 Single Table，ADR-018）

| 實體 Entity | PK | SK | 主要屬性 Key attributes |
|---|---|---|---|
| 聯絡人 Contact | `TENANT#<t>` | `CONTACT#primary` | `enc.{name,email,phone,address}`（KMS 密文，context `{tenant_id, field}`） |
| 訂單 Order | `TENANT#<t>` | `ORDER#<ULID>` | status, items（價格快照）, total, `status_history`, `synthetic` |
| 冪等記錄 Idempotency | `TENANT#<t>` | `IDEMP#<key>` | 請求雜湊、order_id、`expires_at`（24 小時） |
| 定期補貨 Replenishment | `TENANT#<t>` | `REPL#<ULID>` | items, frequency, status（軟刪除＋TTL 30 天） |
| 寄送紀錄 Notification | `NOTIFY#<event_id>` | — | TTL 7 天（防止重複寄信） |
| 商品 Product | `PRODUCT#<id>` | `META` | lot_id, roast_level, price_per_kg（每次部署覆寫） |
| 庫存 Inventory | `PRODUCT#<id>` | `STOCK` | available_kg, reserved_kg, version（只寫一次，部署不重設） |

| 索引 Index | PK | SK | 用途 Purpose |
|---|---|---|---|
| GSI1（多用途、sparse） | `CATALOG`／`STATUS#<status>` | `PRODUCT#<id>`／`<created_at>#<order_id>` | 商品目錄；staff 依狀態查訂單 |

- v0.1 的租戶 `PROFILE` 項目**未建立**（租戶資訊只在 Cognito）；`SUB#` 改名為 `REPL#`；訂單 sk 由 `ORDER#<ts>#<id>` 改為 `ORDER#<ULID>`（可直接 `GetItem`）。
  No tenant profile item; subscriptions are `REPL#`; order sort key is a ULID.

## 7. API 端點 / API Endpoints

| 方法 Method | 路徑 Path | Scope | 說明 Description |
|---|---|---|---|
| GET | `/products`、`/products/{id}` | `brewline/catalog.read` | 商品列表與明細（只有 `stock_status`） |
| GET | `/admin/products/{id}/stock` | `brewline/admin` 或 `roastery` | 庫存公斤數（staff） |
| POST | `/orders` | `brewline/orders.write` | 下單（必填 `Idempotency-Key`） |
| GET | `/orders`、`/orders/{id}` | `brewline/orders.read` | 自己的訂單；別的租戶 → 404 |
| GET | `/admin/orders?status=` | `brewline/admin` 或 `roastery` | 依狀態列出所有租戶的訂單 |
| GET、PATCH | `/admin/tenants/{tenantId}/orders/{orderId}` | `brewline/admin` 或 `roastery` | 查看、推進狀態 |
| GET、PUT | `/tenant/contact` | `brewline/profile.read`／`profile.write`（**只有 cafe**） | 聯絡人 |
| POST、GET | `/replenishments` | `orders.write`／`orders.read` | 建立、列出定期補貨（每租戶 ≤ 5） |
| DELETE | `/replenishments/{id}` | `orders.write` | 刪除（軟刪除） |

- 每條路由都要有 JWT＋scope（`ApiGuardrailsChecker`）。v0.1 的 `/subscriptions`、`/forecast`、`/admin/orders/{id}` 改為上表（`/forecast` 未實作）。溯源、海運、採購的 staff 路由見 [04](04-module-traceability.md)、[06](06-module-shipment-tracking.md)、[05](05-module-procurement-analytics.md)。
- 完整規格見 `api/openapi.yaml`。/ Full spec in `api/openapi.yaml`.

## 8. 發布事件 / Published Events（EventBridge）

| 事件 Event | 觸發 Trigger | 訂閱者 Consumers |
|---|---|---|
| `OrderCreated` | 訂單建立 | 逾時工作流（Step Functions）、通知信、資料湖（Firehose）、稽核日誌 |
| `OrderStatusChanged` | 狀態變更 | 通知信（確認、出貨、取消）、資料湖、稽核日誌 |
| `StockLow` | 可用庫存從門檻以上跌破門檻（只發一次） | `ops-alerts` |
| `ReplenishmentFailed` | 定期補貨庫存不足或商品下架 | 通知信 |

- 訂單與庫存事件由 **DynamoDB Streams → 發布函數** 產生（ADR-026），detail 白名單、`event_id`＝stream eventID（下游去重）；`ReplenishmentFailed` 沒有對應的寫入，由補貨執行函數直接 `PutEvents`（角色在 bus 發布者白名單）。

## 9. 使用服務 / Services Used

API Gateway（HTTP API）、Lambda、DynamoDB（Streams）、Cognito、STS、Step Functions、EventBridge、EventBridge Scheduler、SES、SNS、KMS、Route 53。設定細節見 [09 服務配置](09-service-configuration.md)。

## 10. 資安重點 / Security Notes

- 不處理真實信用卡資料，PCI DSS 範圍排除（[ADR-006](14-adr-and-risks.md)）。
- 聯絡人：表層級 SSE-KMS（CMK）**＋欄位層級**加密（4 欄各自 `kms:Encrypt`，context `{tenant_id, field}`；租戶角色只能用自己的 `tenant_id` context）；表標記 `data-class=pii`；**日誌不記錄聯絡人內容與收件地址**。
- SES 設定 SPF、DKIM、DMARC，防止寄件網域遭冒用。
- **HTTP API 不能直接掛 WAF**；登入走 Cognito 端點、不經 CloudFront → v0.1 的「登入、註冊端點套用 WAF 速率規則」改為 ADR-020 的分層控制（不開放註冊、JWT＋scope、限流、保留併發、DynamoDB 上限、Budget Actions；RSK-014）。

## 11. 驗收條件 / Acceptance Criteria

- [x] 兩個租戶互相存取對方訂單時被拒：API 回 **404**（不透露是否存在，A2 決定 D4）；證據是應用層日誌＋租戶真實憑證的 IAM 探測（`AccessDeniedException`），**不依賴 CloudTrail**（未開資料事件，DynamoDB 的拒絕不會進 CloudTrail）
- [x] 同一 Idempotency-Key 同時送 10 次只產生 1 筆訂單（`created 1`、`replayed 9`，status §10.9）
- [x] 100 個並發下單搶最後 10 kg 庫存，不會超賣（`created 10`、`available 0`）
- [x] 下單後收到確認信（Dev 端到端；Gmail 標頭顯示傳輸 2 秒；未做系統化的 1 分鐘量測）
