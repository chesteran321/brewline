import { Stack, StackProps } from 'aws-cdk-lib';
import * as accessanalyzer from 'aws-cdk-lib/aws-accessanalyzer';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { CSPM_SEVERITY_LABELS, GUARDDUTY_MIN_SEVERITY } from '../config';

export interface SecurityDetectionStackProps extends StackProps {
  /**
   * 建立 Security Hub CSPM 規則。CSPM 委派管理員只在台北（status §9），us-east-1 不建。
   * Create the Security Hub CSPM rule. CSPM is delegated only in ap-east-2.
   */
  readonly cspm: boolean;
  /**
   * 建立組織層級外部存取分析器（P3 決定 2：只建在台北；IAM 角色是全域資源，一個區域就能分析）。
   * Create the organization external-access analyzer (ap-east-2 only).
   */
  readonly accessAnalyzer: boolean;
}

/**
 * Security 帳號的偵測通知（P3 決定 2、3）：GuardDuty／CSPM 發現 → EventBridge → SNS → Email。
 * Security-account finding notifications: GuardDuty / CSPM findings → EventBridge → SNS → email.
 *
 * - 委派管理員架構：4 個帳號的發現都彙整到 Security 帳號，所以規則只建在這裡（status §7、§9）。
 *   Delegated-admin model: all four accounts' findings land in the Security account, so rules live here only.
 * - 只通知、不自動處置（沒有長期金鑰可停用；跨帳號高權限角色反而增加攻擊面）。
 *   Notify only, no auto-remediation.
 * - EventBridge 規則的 SNS 目標必須在同一區域 → 每個區域各一個主題（V3）。
 *   An SNS rule target must be in the rule's Region → one topic per Region.
 * - 主題**不用 SSE**（§6 Q1）：改以政策限制「只有本帳號的 EventBridge 能發布、只允許 TLS」。
 *   No SSE on the topic: access control instead (only this account's EventBridge may publish; TLS only).
 * - 不建 DLQ、不建告警：Security 帳號沒有告警，DLQ 沒人看就沒有意義；EventBridge 預設重試 24 小時。
 *   No DLQ and no alarm: an unwatched DLQ adds nothing; EventBridge retries for 24 hours by default.
 */
export class SecurityDetectionStack extends Stack {
  public readonly topic: sns.Topic;

  constructor(scope: Construct, id: string, props: SecurityDetectionStackProps) {
    super(scope, id, props);

    // --- 1) SNS 主題（Email 訂閱手動建立，不進 IaC）/ Topic (email subscription is manual, not in IaC) ---
    this.topic = new sns.Topic(this, 'FindingsTopic', {
      topicName: 'brewline-security-findings',
      displayName: 'BrewLine security findings',
      enforceSSL: true, // Deny aws:SecureTransport=false（AwsSolutions-SNS3）
    });
    this.topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowEventBridgeOfThisAccountToPublish',
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal('events.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.topic.topicArn],
        // 防止其他帳號的 EventBridge 規則把我們的主題當目標（confused deputy）。
        // Stop other accounts' rules from targeting this topic (confused deputy).
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );
    this.topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyPublishByNonServicePrincipals',
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ['sns:Publish'],
        resources: [this.topic.topicArn],
        // 人員（含 Admin）不能直接發布：通知只能來自 AWS 服務。aws:PrincipalIsAWSService 出現在所有已簽署的請求中。
        // Humans (Admin included) cannot publish directly. aws:PrincipalIsAWSService is present on every signed request.
        conditions: { Bool: { 'aws:PrincipalIsAWSService': 'false' } },
      }),
    );
    // cdk-nag 3.1.0 的 AwsSolutions 規則包沒有 SNS 加密規則（SNS2 已移除，只剩 SNS3＝TLS），所以不需要 acknowledge。
    // cdk-nag 3.1.0's AwsSolutions pack has no SNS encryption rule (SNS2 was removed; only SNS3 = TLS), so no acknowledgement.

    const topicTarget = (message: events.RuleTargetInput): events.IRuleTarget => ({
      // 不用 targets.SnsTopic：它會自動加一條沒有 aws:SourceAccount 條件的 Allow。
      // Not targets.SnsTopic: it would add an Allow without the aws:SourceAccount condition.
      bind: () => ({ arn: this.topic.topicArn, input: message }),
    });

    // --- 2) GuardDuty：嚴重度 ≥ 7（High）/ severity ≥ 7 ---
    const gd = (path: string) => events.EventField.fromPath(`$.detail.${path}`);
    new events.Rule(this, 'GuardDutyHighRule', {
      ruleName: 'brewline-security-guardduty-high',
      description: `GuardDuty findings with severity >= ${GUARDDUTY_MIN_SEVERITY} (all member accounts via delegated admin) -> email`,
      eventPattern: {
        source: ['aws.guardduty'],
        detailType: ['GuardDuty Finding'],
        detail: { severity: [{ numeric: ['>=', GUARDDUTY_MIN_SEVERITY] }] },
      },
      targets: [
        topicTarget(
          events.RuleTargetInput.fromText(
            `GuardDuty finding, severity ${gd('severity')}, account ${gd('accountId')}, region ${events.EventField.region}: ` +
              `${gd('type')} - ${gd('title')} (finding id ${gd('id')})`,
          ),
        ),
      ],
    });

    // --- 3) Security Hub CSPM：新出現、FAILED、CRITICAL／HIGH / new FAILED CRITICAL/HIGH findings ---
    if (props.cspm) {
      const f = (path: string) => events.EventField.fromPath(`$.detail.findings[0].${path}`);
      new events.Rule(this, 'CspmFailedRule', {
        ruleName: 'brewline-security-cspm-failed',
        description: 'Security Hub CSPM: new FAILED findings with CRITICAL or HIGH severity -> email',
        eventPattern: {
          source: ['aws.securityhub'],
          detailType: ['Security Hub Findings - Imported'],
          detail: {
            findings: {
              Compliance: { Status: ['FAILED'] },
              Severity: { Label: [...CSPM_SEVERITY_LABELS] },
              // SUPPRESSED（有寫明理由的已接受項目）與 RESOLVED 不通知 / suppressed and resolved findings stay quiet.
              Workflow: { Status: ['NEW'] },
              RecordState: ['ACTIVE'],
            },
          },
        },
        targets: [
          topicTarget(
            events.RuleTargetInput.fromText(
              `Security Hub CSPM FAILED, ${f('Severity.Label')}, account ${f('AwsAccountId')}: ` +
                `${f('Compliance.SecurityControlId')} ${f('Title')} (resource ${f('Resources[0].Id')})`,
            ),
          ),
        ],
      });
    }

    // --- 4) Access Analyzer：組織層級外部存取（免費）/ organization external-access analyzer (free) ---
    if (props.accessAnalyzer) {
      // 前置：管理帳號先註冊 Security 為 access-analyzer.amazonaws.com 的委派管理員（一次性 CLI）。
      // Prerequisite: the management account registers Security as delegated admin (one-time CLI).
      new accessanalyzer.CfnAnalyzer(this, 'OrgExternalAccessAnalyzer', {
        analyzerName: 'brewline-org-external-access',
        type: 'ORGANIZATION',
      });
    }
  }
}
