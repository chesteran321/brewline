import { App, Stack, Validations } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as sns from 'aws-cdk-lib/aws-sns';
import { AwsSolutionsChecks } from 'cdk-nag';
import { applyStandardTags, RequiredTagsChecker } from '../lib/aspects/required-tags';
import { ACCOUNTS, GLOBAL_REGION, PRIMARY_REGION } from '../lib/config';
import { AccessAnalyzerStack } from '../lib/stacks/access-analyzer-stack';
import { SecurityDetectionStack } from '../lib/stacks/security-detection-stack';

function build(region: string, cspm: boolean) {
  const app = new App();
  const stack = new SecurityDetectionStack(app, `test-${region}`, {
    env: { account: ACCOUNTS.security, region },
    terminationProtection: true,
    cspm,
  });
  applyStandardTags(app, { env: 'security', module: 'landing-zone' });
  RequiredTagsChecker.attach(app);
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return { stack, template: Template.fromStack(stack) };
}

type Statement = { Sid?: string; Effect: string; Principal: any; Action: any; Condition?: any };
function topicStatements(template: Template): Statement[] {
  const [policy] = Object.values(template.findResources('AWS::SNS::TopicPolicy')) as Array<{ Properties: { PolicyDocument: { Statement: Statement[] } } }>;
  return policy!.Properties.PolicyDocument.Statement;
}

describe('SecurityDetectionStack (ap-east-2)', () => {
  const { stack, template } = build(PRIMARY_REGION, true);

  test('synth has no errors (cdk-nag, required tags); termination protection on', () => {
    expect(Annotations.fromStack(stack).findError('*', Match.anyValue())).toHaveLength(0);
    expect(stack.terminationProtection).toBe(true);
    expect(stack.account).toBe('978684888186');
  });

  test('topic: fixed name, no SSE (plan §6 Q1), no subscriptions in IaC', () => {
    template.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'brewline-security-findings' });
    const [topic] = Object.values(template.findResources('AWS::SNS::Topic')) as Array<{ Properties: Record<string, unknown> }>;
    expect(topic!.Properties.KmsMasterKeyId).toBeUndefined();
    template.resourceCountIs('AWS::SNS::Subscription', 0);
  });

  test('topic policy: TLS only; only this account EventBridge may publish; non-service principals denied', () => {
    const st = topicStatements(template);
    expect(st).toContainEqual(expect.objectContaining({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }));
    const allow = st.find((s) => s.Sid === 'AllowEventBridgeOfThisAccountToPublish')!;
    expect(allow.Principal).toEqual({ Service: 'events.amazonaws.com' });
    expect(allow.Action).toBe('sns:Publish');
    expect(allow.Condition).toEqual({ StringEquals: { 'aws:SourceAccount': '978684888186' } });
    const deny = st.find((s) => s.Sid === 'DenyPublishByNonServicePrincipals')!;
    expect(deny).toMatchObject({ Effect: 'Deny', Principal: { AWS: '*' }, Action: 'sns:Publish' });
    expect(deny.Condition).toEqual({ Bool: { 'aws:PrincipalIsAWSService': 'false' } });
    // 反向：唯一的 Allow 就是上面那條；沒有不帶條件的 Allow（targets.SnsTopic 會加的那種）。
    // Negative: the only Allow is the one above; no unconditioned Allow (the kind targets.SnsTopic adds).
    const allows = st.filter((s) => s.Effect === 'Allow');
    expect(allows).toHaveLength(1);
    expect(allows.every((s) => s.Condition !== undefined)).toBe(true);
  });

  test('GuardDuty rule: severity >= 7 -> topic, readable message', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'brewline-security-guardduty-high',
      EventPattern: {
        source: ['aws.guardduty'],
        'detail-type': ['GuardDuty Finding'],
        detail: { severity: [{ numeric: ['>=', 7] }] },
      },
      Targets: [Match.objectLike({ Arn: { Ref: Match.stringLikeRegexp('FindingsTopic') }, InputTransformer: Match.objectLike({ InputPathsMap: Match.objectLike({ 'detail-severity': '$.detail.severity' }) }) })],
    });
  });

  test('CSPM rule: new ACTIVE FAILED CRITICAL/HIGH only', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'brewline-security-cspm-failed',
      EventPattern: {
        source: ['aws.securityhub'],
        'detail-type': ['Security Hub Findings - Imported'],
        detail: {
          findings: {
            Compliance: { Status: ['FAILED'] },
            Severity: { Label: ['CRITICAL', 'HIGH'] },
            Workflow: { Status: ['NEW'] },
            RecordState: ['ACTIVE'],
          },
        },
      },
    });
  });

  test('no analyzer here (it lives in AccessAnalyzerStack)', () => {
    template.resourceCountIs('AWS::AccessAnalyzer::Analyzer', 0);
  });

  test('no Lambda, no KMS key, no alarm (cost 0)', () => {
    template.resourceCountIs('AWS::Lambda::Function', 0);
    template.resourceCountIs('AWS::KMS::Key', 0);
    template.resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });
});

describe('SecurityDetectionStack (us-east-1)', () => {
  const { stack, template } = build(GLOBAL_REGION, false);

  test('only topic + GuardDuty rule; no CSPM rule, no analyzer', () => {
    expect(Annotations.fromStack(stack).findError('*', Match.anyValue())).toHaveLength(0);
    template.resourceCountIs('AWS::Events::Rule', 1);
    template.hasResourceProperties('AWS::Events::Rule', { Name: 'brewline-security-guardduty-high' });
    template.resourceCountIs('AWS::AccessAnalyzer::Analyzer', 0);
    template.resourceCountIs('AWS::SNS::Topic', 1);
  });
});

describe('RequiredTagsChecker', () => {
  test('negative: a resource without required tags fails synth', () => {
    const app = new App();
    const stack = new Stack(app, 'Untagged', { env: { account: ACCOUNTS.security, region: PRIMARY_REGION } });
    new sns.Topic(stack, 'T');
    RequiredTagsChecker.attach(app);
    expect(Annotations.fromStack(stack).findError('*', Match.stringLikeRegexp('Missing required tags: project, env, module, owner'))).toHaveLength(1);
  });
});

describe('AccessAnalyzerStack', () => {
  const app = new App();
  const stack = new AccessAnalyzerStack(app, 'test-aa', {
    env: { account: ACCOUNTS.security, region: PRIMARY_REGION },
    terminationProtection: true,
  });
  applyStandardTags(app, { env: 'security', module: 'landing-zone' });
  RequiredTagsChecker.attach(app);
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  const template = Template.fromStack(stack);

  test('only the organization external-access analyzer, Taipei, termination protection', () => {
    expect(Annotations.fromStack(stack).findError('*', Match.anyValue())).toHaveLength(0);
    expect(stack.region).toBe('ap-east-2');
    expect(stack.terminationProtection).toBe(true);
    expect(Object.keys(template.toJSON().Resources)).toHaveLength(1);
    template.hasResourceProperties('AWS::AccessAnalyzer::Analyzer', { AnalyzerName: 'brewline-org-external-access', Type: 'ORGANIZATION' });
  });

  test('tags match the CLI-created analyzer (needed for a clean cdk import)', () => {
    const [aa] = Object.values(template.findResources('AWS::AccessAnalyzer::Analyzer')) as Array<{ Properties: { Tags: Array<{ Key: string; Value: string }> } }>;
    const tags = Object.fromEntries(aa!.Properties.Tags.map((t) => [t.Key, t.Value]));
    expect(tags).toEqual({ project: 'brewline', env: 'security', module: 'landing-zone', owner: 'chester' });
  });

  test('explicit DeletionPolicy (required by CloudFormation resource import)', () => {
    const [aa] = Object.values(template.findResources('AWS::AccessAnalyzer::Analyzer')) as Array<{ DeletionPolicy?: string }>;
    expect(aa!.DeletionPolicy).toBe('Delete');
  });
});
