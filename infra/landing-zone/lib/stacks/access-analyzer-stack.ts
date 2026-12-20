import { RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as accessanalyzer from 'aws-cdk-lib/aws-accessanalyzer';
import { Construct } from 'constructs';
import { GITHUB_OIDC_ROLE_ARNS } from '../config';

/** 分析器名稱（CLI 建立與 `cdk import` 都用這個名稱）/ Analyzer name (shared by CLI creation and `cdk import`). */
export const ORG_ANALYZER_NAME = 'brewline-org-external-access';

/**
 * 封存規則（2026-12-20 決定 A）。同一條規則內的過濾條件是 AND，同一個條件內的多個值是 OR。
 * Archive rules (decision A). Filters within a rule are ANDed; values within one filter are ORed.
 *
 * ① Identity Center：角色在 `/aws-reserved/sso.amazonaws.com/` 底下（只有 Identity Center 能建立）且主體是
 *    `saml-provider/AWSSSO_…` → 依主體＋路徑封存，之後新增許可集也自動封存。
 * ② GitHub OIDC：**只**封存 `GITHUB_OIDC_ROLE_ARNS` 列出的角色，且主體必須是 GitHub 的 OIDC provider。
 *    新的 OIDC 角色留在 ACTIVE，由人檢查信任條件。
 * 注意：Access Analyzer 的發現不顯示 `sub`／`aud` 條件（`condition: {}`，2026-12-20 實測），
 * 所以放寬 `sub` 不會讓這幾個角色產生新的發現 → 條件由讀回與（PR 2 之後的）CDK 定義把關。
 * ① Identity Center roles live under /aws-reserved/sso.amazonaws.com/ (only Identity Center can create them).
 * ② GitHub OIDC: only the listed role ARNs, and only when the principal is GitHub's OIDC provider.
 * Note: findings do not show the sub/aud conditions, so loosening `sub` would not raise a new finding.
 */
export const ARCHIVE_RULES: accessanalyzer.CfnAnalyzer.ArchiveRuleProperty[] = [
  {
    ruleName: 'identity-center-saml-roles',
    filter: [
      { property: 'resourceType', eq: ['AWS::IAM::Role'] },
      { property: 'resource', contains: [':role/aws-reserved/sso.amazonaws.com/'] },
      { property: 'principal.Federated', contains: [':saml-provider/AWSSSO_'] },
    ],
  },
  {
    ruleName: 'github-oidc-known-roles',
    filter: [
      { property: 'resourceType', eq: ['AWS::IAM::Role'] },
      { property: 'resource', eq: [...GITHUB_OIDC_ROLE_ARNS] },
      { property: 'principal.Federated', contains: [':oidc-provider/token.actions.githubusercontent.com'] },
    ],
  },
];

/**
 * 組織層級外部存取分析器（P3 決定 2；SEC-014）。只建在台北：IAM 角色是全域資源，一個區域就能分析。
 * Organization external-access analyzer, ap-east-2 only (IAM roles are global; one Region is enough).
 *
 * 為什麼是獨立的 stack：2026-12-19 第一次部署時，CloudFormation 的 `CreateAnalyzer` 失敗，整個偵測 stack
 * 因此 rollback。真正原因（直接用 CLI 呼叫才看到）：**管理帳號沒有服務連結角色
 * `AWSServiceRoleForAccessAnalyzer`**——用 Organizations API 註冊委派管理員不會建立它（主控台會）；
 * CloudFormation 卻把錯誤轉述成「同名已存在」。現在分析器由 CLI 建立、以 `cdk import` 納入；
 * 獨立 stack 讓匯入只涉及這一個資源，也讓分析器的問題不會連累 SNS 主題與通知規則。
 * Why a separate stack: on the first deploy CreateAnalyzer failed and the detection stack rolled back.
 * Root cause (seen only by calling the API directly): the management account lacked the
 * AWSServiceRoleForAccessAnalyzer service-linked role (registering the delegated admin through the
 * Organizations API does not create it; the console does). CloudFormation reported it as "same name exists".
 * The analyzer is now created by CLI and adopted with `cdk import`; a single-resource stack keeps the import
 * clean and keeps analyzer problems away from the topic and rules.
 *
 * 前置（2026-12-19 完成）：管理帳號開啟信任存取、註冊 Security 為委派管理員、建立服務連結角色。
 * Prerequisites (done 2026-12-19): trusted access, Security as delegated admin, service-linked role in the management account.
 * 若分析器已由 CLI 建立，以 `npx cdk import brewline-security-access-analyzer` 匯入（名稱與標籤需一致）。
 * If the analyzer was created by CLI, adopt it with `cdk import` (name and tags must match).
 */
export class AccessAnalyzerStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    const analyzer = new accessanalyzer.CfnAnalyzer(this, 'OrgExternalAccessAnalyzer', {
      analyzerName: ORG_ANALYZER_NAME,
      type: 'ORGANIZATION',
      // 更新 ArchiveRules 不會取代分析器（CloudFormation：No interruption；名稱、類型才會取代）。
      // Updating ArchiveRules does not replace the analyzer (only name/type changes do).
      archiveRules: ARCHIVE_RULES,
    });
    // CloudFormation 匯入要求資源明確寫出 DeletionPolicy；分析器免費、可由 IaC 重建 → Delete。
    // Resource import requires an explicit DeletionPolicy; the analyzer is free and recreatable → Delete.
    analyzer.applyRemovalPolicy(RemovalPolicy.DESTROY);
  }
}
