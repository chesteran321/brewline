# BrewLine landing zone（`infra/landing-zone`）

組織層級的 CDK app（P3 決定 3，`docs/session-notes/2026-12-19-p3-plan.md`）。
Organization-level CDK app.

- **不進 CI**：只由 SSO Admin 在本機部署，避免 CI 擁有組織層級權限（docs/02 §1）。CI（`pr.yml`）只做型別檢查、單元測試、synth（含 cdk-nag）。
  **Never deployed from CI.** Only an SSO Admin deploys it, locally. CI only typechecks, tests and synthesizes.
- SCP、RCP、Budgets、Identity Center 仍是手動（ADR-017），記錄在 `docs/landing-zone-status.md`。

## Stacks

| Stack | 帳號／區域 Account / Region | 內容 Contents |
|---|---|---|
| `brewline-security-detection` | Security `978684888186`／ap-east-2 | SNS `brewline-security-findings`（不用 SSE；只允許 TLS、只允許本帳號 EventBridge 發布、拒絕非服務主體發布）；規則 GuardDuty 嚴重度 ≥ 7、CSPM 新的 FAILED＋CRITICAL／HIGH |
| `brewline-security-detection-use1` | Security／us-east-1 | 同名 SNS 主題＋GuardDuty 規則（EventBridge 規則的 SNS 目標必須在同一區域） |
| `brewline-security-access-analyzer` | Security／ap-east-2 | 組織外部存取分析器 `brewline-org-external-access`（獨立 stack，原因見程式註解；由 CLI 建立後用 `npx cdk import brewline-security-access-analyzer` 匯入） |

費用約 0：AWS 服務事件的規則免費、SNS Email 在免費額度內、外部存取分析器免費；沒有 Lambda、KMS、告警。

## 一次性前置 / One-time prerequisites

1. 管理帳號（SSO Admin）：開啟 Access Analyzer 的 Organizations 信任存取、註冊 Security 為委派管理員，**並建立服務連結角色** `aws iam create-service-linked-role --aws-service-name access-analyzer.amazonaws.com`（用 CLI 註冊委派不會自動建立；少了它，組織分析器建立失敗，CloudFormation 會誤報成「同名已存在」）。
2. Security 帳號（SSO Admin）：`cdk bootstrap aws://978684888186/ap-east-2`、`aws://978684888186/us-east-1`。

## 部署 / Deploy（Security 帳號 SSO Admin，本機）

```bash
aws sts get-caller-identity   # Account 必須是 978684888186
cd infra/landing-zone && npm ci
npx cdk diff brewline-security-detection brewline-security-detection-use1
npx cdk deploy brewline-security-detection brewline-security-detection-use1
# 分析器：新建用 deploy，已由 CLI 建立則用 import / analyzer: deploy if new, import if CLI-created
npx cdk import brewline-security-access-analyzer
```

部署後在兩個區域各手動訂閱一次 Email（Email 不進 repo），並點確認信。

## 驗證重點 / Verification

- 正向：GuardDuty `create-sample-findings` 產生 High 範例發現 → 收到信。
- 反向：Low 範例發現 → 不收信；Security Admin 直接 `sns publish` → `explicit deny in a resource-based policy`。
