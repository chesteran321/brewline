# BrewLine

在 AWS 上從零建置的 B2B 精品咖啡供應平台，用於展示 AWS Solutions Architect 的設計、資安、成本治理與維運能力。非商業作品集。
A B2B specialty-coffee supply platform built from scratch on AWS — a non-commercial AWS Solutions Architect portfolio.

- 設計文件 Design docs：[`docs/`](docs/)（從 [`docs/00-overview.md`](docs/00-overview.md) 開始；實際狀態見 [`docs/landing-zone-status.md`](docs/landing-zone-status.md)）
- 工作規則 Working rules：[`CLAUDE.md`](CLAUDE.md)

## 目前狀態 / Status

| 階段 Phase | 狀態 Status |
|---|---|
| P0 Landing Zone | ✅ 完成：Organizations、Identity Center、SCP／RCP、稽核日誌、預算與 Budget Actions |
| P1 | ✅ 完成：CI/CD（GitHub OIDC）、資料層、身分、訂貨 API、事件、通知信、模擬器、溯源公開頁 |
| P2 | ✅ 完成：資料湖、海運追蹤（模擬航程、DCSA、IFTSTA）、採購資料管線與分析 |
| P3 強化 Hardening | 🚧 進行中：資安偵測、OIDC 匯入 IaC、可觀測性、文件 ✅；跨區 DR 演練 2027-01 |

## 作品集導覽 / Portfolio Guide

| 想看什麼 What to look at | 從哪裡開始 Start here |
|---|---|
| 整體架構與帳號結構 | [01 架構](docs/01-architecture.md)、[status §1–§4](docs/landing-zone-status.md) |
| 實際建置與驗證證據（每一步的正向／反向測試與教訓） | [status §10](docs/landing-zone-status.md) |
| 架構決策與取捨 | [14 ADR 與風險](docs/14-adr-and-risks.md)（ADR-001～033） |
| 多租戶隔離（IAM session tag＋`LeadingKeys`） | [03 §5](docs/03-module-ordering.md)、ADR-024 |
| 資安：SCP／RCP、偵測只通知不自動處置 | [10 資安](docs/10-security.md)、ADR-033 |
| 成本治理（年度 ≤ USD 300、告警數量上限、Budget Actions 鎖定） | [11 成本](docs/11-cost-governance.md)、ADR-030 D9 |
| 事件驅動與冪等（Streams Outbox、交易內冪等、決定性模擬器） | [03](docs/03-module-ordering.md)、[07](docs/07-module-simulator.md)、ADR-025／026 |
| 公開頁零後端（S3 投影＋CloudFront Free 方案＋WAF） | [04 溯源](docs/04-module-traceability.md)、ADR-031 |
| 資料湖、外部資料授權與品質 | [05](docs/05-module-procurement-analytics.md)、[12 資料治理](docs/12-data-governance.md)、ADR-032 |
| 海運標準（DCSA T&T 2.2.0、UN/EDIFACT IFTSTA） | [06](docs/06-module-shipment-tracking.md)、[IFTSTA MIG](docs/edi/iftsta-mig.md) |
| 維運：告警、處置手冊、DR 演練 | [13 維運](docs/13-operations.md) |

- `docs/00`～`14` 的 v0.2 已依實際建置修正；與 status 衝突時以 status 為準（v0.1 → v0.2 的差異清單在 status §12）。

## 程式庫結構 / Layout

```text
.
├── .github/
│   ├── workflows/pr.yml       # PR：typecheck、test、synth（cdk-nag）、唯讀 diff
│   ├── workflows/deploy.yml   # main：Dev 自動 → Prod 需核准
│   └── dependabot.yml
├── api/openapi.yaml           # 訂貨 API 合約 / API contract
├── docs/                      # 設計文件 / design docs
├── services/                  # Lambda 程式碼（獨立 package：npm ci && npm test）
├── infra/landing-zone/        # Security 帳號偵測、OIDC（SSO Admin 本機部署，不進 CI）
└── infra/app/                 # 工作負載 CDK app（TypeScript）
    ├── bin/app.ts             # 進入點：-c env=dev|prod
    ├── lib/config.ts          # 帳號、區域（ap-east-2）
    ├── lib/aspects/           # 標籤規範、資料保護檢查 Aspect
    ├── lib/stacks/            # data、auth、ops、events、api、notify、lake、shipment、simulator、trace、procurement…
    ├── scripts/               # 部署後驗證 / post-deploy checks
    └── test/                  # Jest 單元測試
```

## 本機開發 / Local development

### 前置需求 / Prerequisites

- Node.js 24 LTS（見 `.nvmrc`；`nvm use` 或 `fnm use`）
- 只有 `cdk diff` / `cdk deploy` 需要 AWS 憑證，且一律透過 IAM Identity Center（**不使用存取金鑰**）

### Synth（不需要 AWS 憑證）

```bash
cd infra/app
npm ci
npm test                         # 單元測試（含 cdk-nag 正反向測試）
npx cdk synth -c env=dev         # 產生 cdk.out/brewline-dev-pipeline-check.template.json
npx cdk synth -c env=prod
```

`-c env` 必填；漏掉或拼錯會直接失敗，避免部署到錯的帳號。cdk-nag（AwsSolutions）違規也會讓 synth 失敗。

### Diff（需要 AWS 憑證）

```bash
# 一次性設定 Identity Center 設定檔（存取入口網址在密碼管理器 / status 文件）
aws configure sso --profile brewline-dev-ro
#   SSO region: ap-east-2；account: 610935435571；role: ReadOnly；default region: ap-east-2

aws sso login --profile brewline-dev-ro
aws sts get-caller-identity --profile brewline-dev-ro    # 確認是 610935435571
npx cdk diff -c env=dev --no-change-set --profile brewline-dev-ro
```

> 正式部署請走 CI，不要從本機 `cdk deploy` 到 Prod。
> Deploy through CI; do not `cdk deploy` to Prod from a laptop.

## 部署流程 / How deployment is triggered

```mermaid
flowchart LR
    PR["Pull request"] --> C["pr.yml<br/>typecheck · test · synth + cdk-nag<br/>diff (gha-readonly)"]
    C --> M["Merge to main"]
    M --> D["deploy.yml: Deploy Dev<br/>gha-deploy-dev"]
    D --> A{"production<br/>environment approval"}
    A -- "Approve" --> P["Deploy Prod<br/>gha-deploy-prod"]
    A -- "Reject / ignore" --> X["Prod unchanged"]
```

1. **開 PR** → `PR checks` 自動執行。Job Summary 會顯示對 Dev 的 `cdk diff`。
2. **合併到 `main`** → `Deploy` workflow 啟動，`Deploy Dev` 自動部署並驗證 SSM 參數值等於該 commit。
3. **核准 Prod** → GitHub Actions 頁面的 `Deploy Prod` 會停在 *Waiting*，按 **Review deployments → production → Approve**。不核准就不會動。

### OIDC 身分如何對應 / How OIDC identities map

| Job | `sub` claim | AWS 角色 Role |
|---|---|---|
| PR checks | `repo:chesteran321@219534971/brewline@1451431799:pull_request` | Dev `gha-readonly` |
| Deploy Dev（無 environment） | `repo:chesteran321@219534971/brewline@1451431799:ref:refs/heads/main` | Dev `gha-deploy-dev` |
| Deploy Prod（`environment: production`） | `repo:chesteran321@219534971/brewline@1451431799:environment:production` | Prod `gha-deploy-prod` |

`sub` 含 GitHub 帳號與 repo 的不可變 ID，即使 repo 改名或被同名重建也不會誤放行。

repo 裡沒有任何 AWS 金鑰；GitHub 每次執行時簽發短期 OIDC token，AWS STS 驗證 `sub` 後才給 1 小時內的臨時憑證。
No AWS keys live in this repo.

## 疑難排解 / Troubleshooting

| 症狀 Symptom | 可能原因 Likely cause |
|---|---|
| `Not authorized to perform sts:AssumeRoleWithWebIdentity` | `sub` 不符信任政策（例如 Dev job 誤加了 `environment`） |
| `explicit deny in a service control policy` 且含 `p-mljh1epv` | 預算鎖定中（`scp-budget-lockdown`），見 docs/13 RB-COST-01 |
| `explicit deny ... scp-region-restrict` | 區域不是 ap-east-2 / us-east-1 |
| `Missing or invalid context "env"` | 少了 `-c env=dev` 或 `-c env=prod` |
| `cdk diff` 提示無法扮演 deploy-role | 預期行為：PR 只有 lookup role（唯讀） |

## 資料湖前綴慣例 / Data lake prefixes（P2a，`brewline-<env>-lake`）

S3 沒有資料夾，前綴不預先建立；同一份慣例也寫在 SSM `/brewline/<env>/lake/bucket-name` 的說明。
S3 has no folders, so nothing is pre-created; the same convention is in the SSM parameter description.

| 前綴 Prefix | 內容 Content | 保存 Retention |
|---|---|---|
| `raw/<source>/dt=YYYY-MM-DD/` | 原始資料（JSON，gzip） | Prod 90 天轉 Glacier IR、730 天刪除；Dev 30 天刪除 |
| `raw/events/dt=YYYY-MM-DD/` | 訂單事件（Firehose，JSON Lines，gzip；`brewline_raw.order_events`，P2a-2） | 同 `raw/` |
| `raw/positions/source=sim/dt=YYYY-MM-DD/` | 船舶位置（模擬器每 30 分一檔，JSON Lines，gzip；`brewline_raw.positions`；新物件 → EventBridge → 航程偵測，P2b-2；`source=ais` 只在 P2b-spike，已不採用） | 同 `raw/` |
| `raw/events-errors/` | Firehose 錯誤輸出（正常情況應為空） | 同 `raw/` |
| `curated/<table>/…` | Parquet（Athena UNLOAD） | 730 天 |
| `analytics/<table>/…`、`analytics/serving/` | 彙總、儀表板 JSON | 730 天 |
| `quarantine/<source>/dt=…/` | DQ 失敗 | 90 天 |
| `edi/{inbound,archive,quarantine}/` | IFTSTA（P2d） | inbound 14 天、archive 365 天、quarantine 90 天 |
| `raw/_smoke/`（Dev） | P2a smoke 表 `brewline_raw.lake_smoke` | 30 天 |

所有前綴：舊版本 30 天刪除、未完成的 multipart 7 天中止。上傳一律 SSE-KMS（資料層 CMK）；指定其他金鑰或 SSE-S3 會被 bucket policy 拒絕。
All prefixes: noncurrent versions 30 days, incomplete multipart uploads 7 days. Uploads naming another key or SSE-S3 are denied.

## 授權與資料 / Data & licensing

所有咖啡廳、訂單、貨櫃資料皆為模擬產生；外部資料來源與授權見 [`docs/12-data-governance.md`](docs/12-data-governance.md)。
All café, order, and container data are synthetic.
