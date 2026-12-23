# 10 資安設計 / Security Design

> 相關文件 Related：[01 架構](01-architecture.md)｜[02 部署](02-deployment.md)｜[09 服務配置](09-service-configuration.md)｜[13 維運](13-operations.md)
>
> **v0.2（2026-12-21）**：依 [landing-zone-status](landing-zone-status.md) §12 與 P3 決定 2 套用實際建置。政策全文見 status §4。

---

## 1. 安全目標 / Security Objectives

1. 保護咖啡廳聯絡人個資與訂單資料的機密性與完整性。
   Protect confidentiality and integrity of café contact PII and order data.
2. 確保任一帳號被入侵時，稽核日誌仍不可竄改。
   Keep audit logs tamper-proof even if a workload account is compromised.
3. 防止「錢包阻斷」（Denial of Wallet）造成預算失控。
   Prevent Denial-of-Wallet attacks from blowing the budget.
4. 以預防性控制為主、偵測性控制為輔。
   Prefer preventive controls, backed by detective controls.

## 2. 信任邊界 / Trust Boundaries

```mermaid
flowchart LR
    subgraph INTERNET["Untrusted: Internet"]
        U["Anonymous / café / staff"]
        EXT["External data APIs"]
        GH["GitHub Actions"]
    end
    subgraph EDGE["Boundary 1: Edge (trace pages only)"]
        CF["CloudFront + WAF"]
    end
    subgraph APP["Boundary 2: Workload account"]
        API["API Gateway + Cognito"]
        L["Lambda"]
        D["DynamoDB / S3"]
    end
    subgraph SECACC["Boundary 3: Security account"]
        LOG["Immutable logs"]
    end
    U --> CF
    CF -- "OAC" --> D
    U -- "JWT + scope" --> API --> L --> D
    EXT --> L
    GH -- "OIDC" --> APP
    APP -- "write-only" --> LOG
```

## 3. 威脅模型 / Threat Model（STRIDE）

| 編號 ID | 類別 Category | 威脅 Threat | 緩解 Mitigation | 控制 Control |
|---|---|---|---|---|
| T-01 | Spoofing | 冒用咖啡廳身分下單 / Impersonate a café | Cognito JWT＋scope、不開放註冊、token 15 分鐘；staff TOTP 為選用＋偵測（Cognito 無法依群組強制，RSK-015） | SEC-010 |
| T-02 | Spoofing | 冒用寄件網域發釣魚信 / Spoof sender domain | SPF、DKIM、DMARC | SEC-031 |
| T-03 | Tampering | 竄改他租戶訂單 / Modify other tenant's order | STS session tag＋`LeadingKeys` **完全比對**（ADR-024）；訂單函數本身沒有 DynamoDB 權限 | SEC-020 |
| T-04 | Tampering | 竄改稽核日誌 / Tamper with audit logs | 跨帳號封存 + Object Lock | SEC-040 |
| T-05 | Repudiation | 否認管理操作 / Deny admin action | CloudTrail 組織 trail + 日誌檔驗證 | SEC-041 |
| T-06 | Info disclosure | 溯源頁洩漏個資 / PII leak on public page | 回應欄位白名單 | SEC-022 |
| T-07 | Info disclosure | S3 誤設為公開 / Public S3 by mistake | 帳號層級 BPA + SCP 禁止關閉 | SEC-021 |
| T-08 | Info disclosure | API key 外洩 / API key leak | Parameter Store + 不進程式碼 + secret scanning | SEC-032 |
| T-09 | DoS | 流量灌爆 API / Flood API | API 限流、Lambda 保留併發、DynamoDB 上限（API 不掛 WAF，ADR-020）；溯源頁有 WAF 速率規則 | SEC-050 |
| T-10 | Denial of Wallet | 大量請求或 AI 呼叫拉高帳單 / Cost exhaustion | 固定費率 CDN、限流、Bedrock 配額、Budget Actions | SEC-051 |
| T-11 | Elevation | CI 管線被濫用取得高權限 / Pipeline privilege abuse | OIDC 限定 repo 與分支、Landing Zone 不進 CI | SEC-012 |
| T-12 | Elevation | 提示注入讓 AI 洩漏資料 / Prompt injection | Guardrails、輸出驗證、不送個資（AI 模組延到 P4 之後） | SEC-033 |
| T-13 | Tampering | 供應鏈：惡意相依套件 / Malicious dependency | Dependabot、鎖定版本、一次合併並部署一個 | SEC-060 |
| T-14 | Spoofing | 偽造內部事件（例如假的 `OrderCreated`）/ Forged events | bus 資源政策 Deny 白名單以外的 `PutEvents`（RSK-017） | SEC-034 |
| T-15 | Spoofing | 偽造安全通知 / Forged security alerts | Security 帳號主題拒絕非服務主體發布（連 Admin 也不能） | SEC-045 |

## 4. 控制措施 / Controls

### 4.1 身分與存取 / Identity & Access

| 編號 ID | 控制 Control |
|---|---|
| SEC-010 | 人員一律透過 IAM Identity Center 登入並強制 MFA；不建立 IAM User（break-glass 例外：管理帳號一個 IAM User、無存取金鑰，RB-SEC-03） |
| SEC-011 | 成員帳號移除 root 憑證，由 Management 帳號集中管理 root 存取 |
| SEC-012 | GitHub Actions 以 OIDC 取得臨時憑證；`sub` 含不可變的帳號 ID 與 repo ID、`StringEquals` 逐字比對；角色由 `infra/landing-zone` 管理，CI 不能修改自己的身分 |
| SEC-013 | 每個 Lambda 獨立 IAM 角色；cdk-nag 檢查萬用字元；部署後以政策模擬（正向＋反向）驗證（`verify-*.sh`） |
| SEC-014 | IAM Access Analyzer 組織層級分析器（委派 Security）；已知的 Identity Center 與 GitHub OIDC 角色以封存規則處理，其餘 ACTIVE 發現每週檢視 |

### 4.2 組織防護欄 / Organization Guardrails（SCP / RCP，status §4）

| 政策 Policy | 內容 Content | 掛載 Attached | 目的 Purpose |
|---|---|---|---|
| `scp-baseline` | 合併 v0.1 的 leave-org、deny-root、protect-s3-bpa、protect-security-services（以 `Sid` 區分），另加保護稽核日誌 bucket、禁止 Object Lock bypass | Root | 資安 |
| `scp-deny-expensive` | 拒絕 NAT Gateway、EKS、SageMaker 端點／notebook、Redshift、OpenSearch、MSK、Kinesis Data Streams、Shield Advanced、長期承諾購買、大型 EC2 | Root | 成本 |
| `scp-region-restrict` | 只允許 **ap-east-2、us-east-1**（`NotAction` 排除全域服務）；東京只在 DR 演練時**暫時**加入允許清單 | Root | 資安＋成本 |
| `scp-budget-lockdown` | 拒絕建立類動作與按次計費呼叫（含 `cognito-idp:AdminInitiateAuth` → 模擬器停止）；SSO Admin 豁免；**平時不掛**，只由 Budget Actions 掛載 | 無 | 成本 |
| `rcp-data-perimeter` | S3、KMS、SQS、Secrets Manager、`sts:AssumeRole` 只允許組織內身分（AWS 服務主體例外）；S3 一律要求 TLS | Root | 資安 |

- 每個節點最多 5 條 SCP（含 FullAWSAccess）→ 合併成 `scp-baseline`；Root 目前 4/5。所有政策先掛 Dev OU 試套用再改掛 Root。
  At most five SCPs per node, so the baseline controls were merged; every policy was trialled on the Dev OU first.
- RCP 的 STS 只放 `sts:AssumeRole`，**不可**改成 `sts:*`（會擋住 OIDC 與 SAML）。
- `scp-baseline` 刻意**不**禁止 `guardduty:UpdateDetector`、`config:PutConfigurationRecorder`（委派管理員要能調整；2026-12-21 依 `Config.1` 新增記錄類型即靠這一點）。
- v0.1 的「`env=drill` 標籤例外」不採用：改為演練前暫時修改 `scp-region-restrict`（RB-DR-01）。

### 4.3 資料保護 / Data Protection

| 編號 ID | 控制 Control |
|---|---|
| SEC-020 | 租戶隔離以 IAM 條件於資料層強制：租戶角色＋session tag `tenant_id`＋`LeadingKeys` 完全比對（ADR-024，見 [03](03-module-ordering.md)） |
| SEC-021 | S3 帳號層級封鎖公開存取，網站僅透過 CloudFront OAC 存取 |
| SEC-022 | 公開資料以欄位白名單**建構**（不是複製再刪減）：溯源頁投影、事件 detail、儀表板 JSON（RSK-019） |
| SEC-023 | 靜態加密依資料性質：DynamoDB、lake、`ops-alerts` 用 CMK；DLQ 用 SSE-SQS；CloudTrail 與溯源頁用 SSE-S3（ADR-014）；Security 帳號發現主題不加密（ADR-033 Q1）。傳輸加密：TLS 1.2+（S3 由 RCP 強制） |
| SEC-024 | 資料分級標籤 `data-class`（synth 時強制）；`pii` 表由 `DataProtectionChecker` 要求 CMK、PITR、Prod 刪除保護；聯絡人欄位另以 KMS＋encryption context 逐欄加密（ADR-029 D2） |

### 4.4 應用程式 / Application

| 編號 ID | 控制 Control |
|---|---|
| SEC-030 | 所有輸入以 zod schema 驗證（例：body 帶 `tenant_id`、`synthetic` → 400）；EDI 解析在獨立 Lambda 執行，壞檔隔離到 `edi/quarantine/` |
| SEC-031 | SES 網域設定 SPF、DKIM、DMARC |
| SEC-032 | 第三方 API key 存於 SSM SecureString；GitHub 開啟 secret scanning 與 push protection |
| SEC-033 | Bedrock 使用 Guardrails，輸出僅接受目錄內 ID（AI 模組延到 P4 之後） |
| SEC-034 | 自訂 event bus 資源政策：只有白名單角色能 `PutEvents`（RSK-017） |

### 4.5 稽核與偵測 / Logging & Detection

| 編號 ID | 控制 Control |
|---|---|
| SEC-040 | CloudTrail 寫入 Security 帳號 S3，Object Lock Governance 模式 1 年 |
| SEC-041 | 開啟 CloudTrail 日誌檔完整性驗證 |
| SEC-042 | GuardDuty 由 Security 帳號委派管理，涵蓋所有帳號（ap-east-2、us-east-1） |
| SEC-043 | Security Hub FSBP 標準，Prod 合規分數 ≥ 90%（實際 100%，2026-11-20）；隱藏的 finding 一律附資源層級理由（status §9） |
| SEC-044 | AWS Config 範圍化記錄（Prod 59 種、Dev 8 種）；記錄範圍由 CSPM `Config.1` 把關（FSBP 新增控制項時會轉 FAILED）；不另建 Config 規則 |
| SEC-045 | Security 帳號偵測通知：GuardDuty ≥ 7（兩區）、CSPM FAILED CRITICAL／HIGH `NEW` → SNS Email；只通知、不自動處置（P3 決定 2） |

### 4.6 可用性與成本攻擊 / Availability & Cost Attacks

| 編號 ID | 控制 Control |
|---|---|
| SEC-050 | ADR-020 分層控制：API Gateway stage／路由限流、Lambda 保留併發、DynamoDB 最大吞吐量、不開放註冊；WAF 速率規則只在溯源頁 |
| SEC-051 | CloudFront 固定費率方案無超額費用；Budget Actions 自動鎖定 |

### 4.7 供應鏈 / Supply Chain

| 編號 ID | 控制 Control |
|---|---|
| SEC-060 | 相依套件鎖定版本（lockfile）；Dependabot 每週一提出，一次合併並部署一個，部署後健康檢查 |
| SEC-061 | CI 執行 cdk-nag v3 與自訂 Aspect，違規阻擋合併；例外以 `acknowledge` 附理由。**checkov 評估後不導入**（status §10.32） |
| SEC-062 | main 分支保護（ruleset `protect-main`）：需 PR、required check `checks`、禁止強制推送與刪除；Prod 部署需 `production` environment 核准 |

## 5. 事件回應 / Incident Response

```mermaid
flowchart LR
    GD["GuardDuty finding<br/>severity ≥ 7 (ap-east-2, us-east-1)"] --> EB["EventBridge rules<br/>(Security account)"]
    CS["CSPM FAILED<br/>CRITICAL / HIGH, NEW, ACTIVE"] --> EB
    EB --> SNS["SNS brewline-security-findings<br/>(Email)"]
    SNS --> HUMAN["Human triage<br/>(runbook RB-SEC-01)"]
    HUMAN --> FIX["Fix, or set Workflow NOTIFIED / SUPPRESSED (with reason)"]
```

- **只通知、不自動處置**（P3 決定 2）：沒有長期金鑰可以停用；跨帳號的高權限處置角色反而增加攻擊面。v0.1 的 Remediation Lambda 不建。
  Notify only: there are no long-lived keys to disable, and a cross-account remediation role would add attack surface.
- 成員帳號（Dev、Prod）的發現集中在 Security 帳號產生事件：GuardDuty（Dev 範例發現）與 CSPM（Prod `Config.1`，2026-12-21）都已實測（status §10.27）。
- **沒有處理的 CSPM finding 每次重新評估都會再寄**（約每 12 小時）：修正，或把 Workflow 改成 `NOTIFIED`／`SUPPRESSED`（附理由）就停止；轉成 PASSED 時自動 `RESOLVED`，再 FAILED 時自動回到 `NEW`（ADR-033）。
- 偽造通知：主題拒絕非服務主體發布，Security Admin 直接 `sns publish` 也被拒。

| 嚴重度 Severity | 通知 Notification | 人工回應時間 Human response |
|---|---|---|
| GuardDuty ≥ 7／CSPM CRITICAL、HIGH | Email（即時） | 24 小時內 within 24 h |
| GuardDuty 4–6.9／CSPM MEDIUM | 不寄信，主控台檢視 | 每週 Weekly |
| Low | 不寄信 | 每週檢視 Weekly review |

詳細步驟見 [13 維運手冊](13-operations.md) RB-SEC-01。

## 6. 安全測試 / Security Testing

| 測試 Test | 頻率 Frequency | 方法 Method |
|---|---|---|
| IaC 靜態掃描 IaC scanning | 每個 PR | cdk-nag v3＋自訂 Aspect（checkov 評估後不導入） |
| 相依套件掃描 Dependency scan | 每週 | Dependabot |
| 租戶隔離測試 Tenant isolation | 每次部署＋手動 | 部署：`verify-tenant-access.sh` 政策模擬、Dev smoke test（B 讀 A → 404）；手動：`run-order-tests.sh` 以租戶真實憑證 IAM／KMS 探測 |
| 偵測通知演練 Detection drill | 每季 | GuardDuty 範例發現（High 收信、Low 不收）、CSPM 自訂 finding；測完封存 |
| 告警通知 Alarm notification | 新增告警時 | `set-alarm-state ALARM` → 收信 → 自行回 OK |
| 提示注入測試 Prompt injection | AI 模組變更時 | 紅隊題庫 |
