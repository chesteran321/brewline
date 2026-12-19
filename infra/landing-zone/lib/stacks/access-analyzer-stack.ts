import { RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as accessanalyzer from 'aws-cdk-lib/aws-accessanalyzer';
import { Construct } from 'constructs';

/** 分析器名稱（CLI 建立與 `cdk import` 都用這個名稱）/ Analyzer name (shared by CLI creation and `cdk import`). */
export const ORG_ANALYZER_NAME = 'brewline-org-external-access';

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
    });
    // CloudFormation 匯入要求資源明確寫出 DeletionPolicy；分析器免費、可由 IaC 重建 → Delete。
    // Resource import requires an explicit DeletionPolicy; the analyzer is free and recreatable → Delete.
    analyzer.applyRemovalPolicy(RemovalPolicy.DESTROY);
  }
}
