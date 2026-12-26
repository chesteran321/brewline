# 02 部署與環境 / Deployment & Environments

> 相關文件 Related：[01 架構](01-architecture.md)｜[10 資安](10-security.md)｜[13 維運](13-operations.md)
>
> **v0.2（2026-12-21；2026-12-23 更新 §2.1）**：依 [landing-zone-status](landing-zone-status.md) §12 套用實際建置（P3 決定 7）。實際值以 status 為準。

本專案有兩條部署流程：**一次性的 Landing Zone 建置**，以及**日常的應用程式 CI/CD**。兩者權限、頻率、風險完全不同，因此分開設計。
There are two deployment flows: a **one-time Landing Zone bootstrap** and the **routine application CI/CD**. They differ in permissions, frequency, and risk, so they are designed separately.

---

## 1. Landing Zone 建置流程 / Landing Zone Bootstrap

```mermaid
flowchart TB
    A["1. Create management account<br/>(Paid plan, root MFA)"] --> B["2. Enable Organizations<br/>create OUs: Security, Workloads"]
    B --> C["3. Enable IAM Identity Center<br/>create admin permission set, MFA"]
    C --> D["4. Lock root user<br/>centralized root access"]
    D --> E["5. Create member accounts<br/>Security, Prod, Dev"]
    E --> F["6. Deploy baseline SCP / RCP"]
    F --> G["7. Budgets + Budget Actions<br/>Cost Anomaly Detection"]
    G --> H["8. Org CloudTrail to Security<br/>S3 Object Lock"]
    H --> I["9. Delegate GuardDuty<br/>to Security account"]
    I --> J["10. Config (scoped recording)"]
    J --> I2["9b. Security Hub CSPM<br/>(after Config)"]
    I2 --> K["11. GitHub OIDC provider + deploy roles"]
    K --> L["12. CDK bootstrap Prod / Dev"]
    L --> M["Ready for app CI/CD"]
```

| 步驟 Step | 執行方式 Method | 執行身分 Identity | 驗證 Verification |
|---|---|---|---|
| 1–3 | 主控台手動 Console | Root → Identity Center admin | 登入測試 / Login test |
| 4 | 主控台 Console | Identity Center admin | 成員帳號無 root 憑證 / No member root credentials |
| 5–12 | **主控台／CLI 手動**（ADR-017，學習目的）/ Console or CLI | Identity Center Admin | 讀回比對、正向＋反向測試（status §1–§10） |
| 11（P3 起）| `infra/landing-zone`：`brewline-<env>-github-oidc`，以 `cdk import` 匯入（2026-12-21） | SSO Admin，CloudShell 本機部署 | drift `IN_SYNC`、`cdk diff` 無資源差異 |
| P3a | `infra/landing-zone`：Security 帳號偵測通知、Access Analyzer（新建＋匯入） | SSO Admin，CloudShell | status §10.27 |
| 12 | `cdk bootstrap`：Dev、Prod、Security 的 ap-east-2 與 us-east-1 | Identity Center admin | `CDKToolkit` 存在、終止保護 |

**原則 Principles**
- v0.1 原則是步驟 1–4 以外全部 IaC 化；實際上步驟 5–12 為學習目的手動建置（ADR-017），細節與驗證記錄在 status。P3 起逐步納入 `infra/landing-zone`（OIDC、Security 偵測）；SCP、RCP、Budgets、Identity Center、Config recorder 仍是手動（P3 決定 3）。
  Steps 5–12 were built by hand for learning (ADR-017); from P3, OIDC and security detection moved into `infra/landing-zone`.
- 步驟順序實際為 9 → 10 → 9b：Security Hub CSPM 需要 Config 先記錄資源，控制項才不會停在「不明」。
  The actual order is 9 → 10 → 9b (CSPM after Config).
- Landing Zone 堆疊**不進** GitHub Actions，只能由管理員本機部署，避免 CI 擁有組織層級權限。
  Landing Zone stacks are **never** deployed from CI to keep org-level permissions out of the pipeline.
- Budgets 與 SCP 必須在任何工作負載部署**之前**完成（步驟 6–7）。
  Budgets and SCPs must exist **before** any workload.

## 2. 應用程式 CI/CD 流程 / Application CI/CD

```mermaid
flowchart LR
    PR["Pull request"] --> CI["PR checks (gha-readonly)<br/>typecheck, Jest,<br/>cdk synth dev/prod + cdk-nag,<br/>landing-zone synth"]
    CI --> DIFF["cdk diff (Dev)<br/>--no-change-set"]
    DIFF --> MERGE["Merge to main"]
    MERGE --> DDEV["Deploy Dev<br/>(gha-deploy-dev)"]
    DDEV --> SMOKE["Smoke test custom resource<br/>(fails → rollback)"]
    SMOKE --> VDEV["verify-*.sh<br/>(lookup role, read-only)"]
    VDEV --> APPR["Manual approval<br/>(GitHub Environment production)"]
    APPR --> DPROD["Deploy Prod<br/>(gha-deploy-prod)"]
    DPROD --> VPROD["verify-*.sh"]
```

### 2.1 各階段要求 / Stage Requirements

| 階段 Stage | 必須通過 Must pass | 失敗處理 On failure |
|---|---|---|
| PR checks | services、infra/app、landing-zone 的 typecheck 與 Jest；覆蓋率門檻（services 行 90%／分支 80%、infra/app 行 95%／分支 80%）；`cdk synth` dev／prod（cdk-nag v3 無 Error、自訂 Aspect）；required status check `checks` | 阻擋合併 / Block merge |
| cdk diff | Dev，結果寫入 Job Summary；人工看 IAM、刪除與取代 | 人工審查 / Manual review |
| Deploy Dev | CloudFormation 成功＋smoke test（Dev 每次部署執行，失敗即 rollback） | 自動回滾堆疊 / Stack rollback |
| Verify Dev | 每個 stack 的 `verify-*.sh`（不變條件：設定、政策模擬、正向＋反向）全部 ✅；HTTP 沒有回應時重試一次，收到狀態碼不重試 | Prod 自動跳過 / Prod skipped |
| Manual approval | GitHub Environment `production`（不允許管理員繞過、只限 main） | — |
| Deploy／Verify Prod | 同 Dev（Prod 沒有 smoke test） | 修正後以新 commit 重新部署 |

- **與 v0.1 不同**：checkov 評估後**不導入**（2026-12-23，status §10.32：與 cdk-nag＋自訂 Aspect 重疊，主要是維護例外清單）；Lambda canary（CodeDeploy）**延後**到 DR 演練之後再評估。覆蓋率門檻 2026-12-23 導入（防止退步，不是品質分數）。部署後以驗證腳本取代 canary 的告警判斷；依賴更新由 Dependabot 每週一提出、一次只合併並部署一個。
  Checkov was evaluated and not adopted; canary is deferred; a coverage threshold was added on 2026-12-23. Post-deploy verification scripts gate Prod; Dependabot PRs are merged and deployed one at a time.
- 每個環境一把部署鎖（`deploy-dev`、`deploy-prod`）；Job 逾時 40 分鐘（等待 GSI 回填）。
  One deploy lock per environment; 40-minute job timeout.

### 2.2 GitHub OIDC 信任條件 / OIDC Trust Conditions

| 角色 Role | 允許的 `sub` Allowed subject | 權限範圍 Scope |
|---|---|---|
| `gha-deploy-dev` | `repo:chesteran321@219534971/brewline@1451431799:ref:refs/heads/main` | Dev：只能扮演 `cdk-hnb659fds-*` |
| `gha-deploy-prod` | `repo:chesteran321@219534971/brewline@1451431799:environment:production` | Prod：只能扮演 `cdk-hnb659fds-*` |
| `gha-readonly`（Dev、Prod 各一） | `repo:chesteran321@219534971/brewline@1451431799:pull_request` | 只能扮演 `cdk-hnb659fds-lookup-role-*`（`cdk diff` 唯讀） |

- `sub` 含 GitHub 不可變的帳號 ID 與 repo ID（`<owner>@<owner_id>/<repo>@<repo_id>`，2026-11-10 實測）；信任政策 `StringEquals` 逐字比對、`aud = sts.amazonaws.com`，不用 `*`。
  The `sub` carries immutable owner and repo IDs; trust policies match it exactly.
- `Deploy Dev` job 不宣告 `environment`，否則 `sub` 變成 `environment:…`。
- 2026-12-21 起 provider 與角色由 `infra/landing-zone` 管理（`cdk import`，全部 Retain，status §10.28）。
- 不建立任何 IAM User 或長期存取金鑰。/ No IAM users or long-lived keys.

## 3. 環境定義 / Environments

| 項目 Item | Dev | Prod |
|---|---|---|
| 帳號 Account | Workload-Dev | Workload-Prod |
| 資料 Data | 模擬資料 / Simulated only | 模擬資料 + 外部公開資料 / Simulated + public |
| GuardDuty | 開啟 On | 開啟 On |
| Security Hub CSPM | 關閉 Off | 開啟 On（只有 FSBP v1.0.0） |
| Config | 每日記錄 8 種類型 / Daily, 8 types | 連續記錄 59 種類型（含 FSBP 需要的類型）/ Continuous, 59 types |
| DynamoDB PITR | **開啟 On**（ADR-019：費用約 0、可練習還原） | 開啟 On |
| 日誌保留 Log retention | 7 天 days | 30 天 days |
| 部署方式 Deploy trigger | 合併 main 自動 / Auto on merge | 人工核准 / Manual approval |
| Smoke test | 每次部署（custom resource，失敗即 rollback） | 無 |
| 測試商品 Test products | `p-9001`、`p-9002`（不在目錄） | 無 |

## 4. 程式庫結構 / Repository Structure

```text
brewline/
├── docs/                    # 本文件集；landing-zone-status.md 為實際建置 / As-built status
├── api/openapi.yaml
├── infra/
│   ├── landing-zone/        # 組織層級：Security 偵測、OIDC；SSO Admin 本機部署 / Org-level, local deploy only
│   │   ├── bin/  lib/{stacks,aspects}/  test/
│   └── app/                 # 工作負載 / Workload app（CI 部署）
│       ├── bin/
│       ├── lib/{stacks,constructs,aspects}/  lib/config.ts
│       ├── scripts/         # verify-*.sh、run-order-tests.sh
│       └── test/
├── services/                # Lambda 程式（獨立 npm package）/ Lambda code
│   ├── identity/  ordering/  traceability/
│   ├── shipment/  simulator/  procurement/
└── .github/{workflows/{pr,deploy}.yml, dependabot.yml}
```

- 前端（`frontend/`）與 AI 模組（`services/ai`）尚未建立（P4 之後）。
  No frontend or AI module yet.

## 5. 命名規範 / Naming Convention

格式 Format：`brewline-<env>-<module>-<resource>`

| 資源 Resource | 範例 Example |
|---|---|
| Lambda | `brewline-prod-ordering-create-order` |
| DynamoDB | `brewline-prod-core`（單表 single table） |
| S3 | `brewline-prod-lake-<account-id>` |
| Step Functions | `brewline-prod-order-lifecycle`、`brewline-prod-procurement-curate` |
| SNS | `brewline-prod-ops-alerts` |

## 6. 標籤規範 / Tagging Policy

| 標籤 Tag | 必填 Required | 值 Values | 用途 Purpose |
|---|---|---|---|
| `project` | 是 Yes | `brewline` | 成本分配 / Cost allocation |
| `env` | 是 Yes | `dev`、`prod`、`drill`、`security`（landing-zone） | 成本分配 / Cost allocation |
| `module` | 是 Yes | `ordering`、`traceability`… | 模組成本 / Per-module cost |
| `owner` | 是 Yes | `chester` | 責任歸屬 / Ownership |
| `data-class` | 資料資源 Data resources | `public`、`internal`、`pii` | 資料分級 / Data classification |


- 標籤由 CDK Aspect `RequiredTagsChecker` 在 synth 時強制（缺少即失敗，含 GlobalTable 的 `Replicas[].Tags`；`infra/app` 與 `infra/landing-zone` 各一份）。**沒有建立 Organizations Tag Policy**；`ttl` 標籤與自動清除 Lambda 不用（演練改為收尾盤點，§7）。
  Tags are enforced at synth time by a CDK Aspect; no Organizations Tag Policy and no `ttl` cleanup Lambda.
- 手動建立後匯入的資源（例如 OIDC 角色），`cdk import` 不會套用 stack 標籤，要另外補（status §10.28）。

## 7. 演練環境 / Drill Environment

- DR 演練在 **Prod 帳號**、**ap-northeast-1（東京）**，`env=drill`、stack 名稱 `brewline-drill-*`（P3 決定 5、6；排在 2027-01）。
- 東京平時被 `scp-region-restrict` 拒絕：演練前由管理帳號**暫時**把 `ap-northeast-1` 加入允許清單（`diff` 只有一行）→ 演練 → 還原並讀回與備份相同（status §4.3）。取代 v0.1 的「`env=drill` 標籤例外」。
- 資料：Prod 表 `ExportTableToPointInTime` → S3 → 東京 `ImportTable`；只重建 data、auth、ops、events、api，由 SSO Admin 本機 `cdk deploy -c env=drill`（不改 CI）。
- **不用 `ttl` 標籤與每小時清除 Lambda**：演練收尾時盤點並刪除東京所有資源，確認 0 個，隔天看 Cost Explorer。
- 程序見 docs/13 RB-DR-01（演練前寫程序、演練後補實測）。

Drills run in the Prod account in ap-northeast-1 after temporarily allowing the region in `scp-region-restrict`; cleanup is an inventory to zero, not a TTL Lambda.
