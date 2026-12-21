import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, Validations } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { applyStandardTags, RequiredTagsChecker } from '../lib/aspects/required-tags';
import { ACCOUNTS, PRIMARY_REGION } from '../lib/config';
import { GithubOidcStack, WorkloadEnv } from '../lib/stacks/github-oidc-stack';

/**
 * 定義必須等於 2026-12-21 的讀回（`cdk import` 前提）：唯一允許的差異是補上 `env`、`module` 標籤（決定 A）。
 * The definition must equal the 2026-12-21 read-back; the only allowed difference is the two added tags.
 */
type Readback = {
  provider: { Url: string; ClientIDList: string[]; ThumbprintList: string[]; Tags: Record<string, string> };
  roles: Record<string, {
    Path: string; MaxSessionDuration: number; Description: null; PermissionsBoundary: null; ManagedPolicies: string[];
    Tags: Record<string, string>; Trust: unknown; Inline: Record<string, unknown>;
  }>;
  rolesTrustingGithub: string[];
};
const readback = (env: WorkloadEnv): Readback =>
  JSON.parse(readFileSync(join(__dirname, 'fixtures', `oidc-readback-${env}.json`), 'utf-8'));

type Res = { Type: string; DeletionPolicy?: string; UpdateReplacePolicy?: string; Properties: Record<string, any> };
const tagMap = (tags: Array<{ Key: string; Value: string }>) => Object.fromEntries(tags.map((t) => [t.Key, t.Value]));

function build(envName: WorkloadEnv) {
  const app = new App();
  const stack = new GithubOidcStack(app, `brewline-${envName}-github-oidc`, {
    env: { account: ACCOUNTS[envName], region: PRIMARY_REGION },
    terminationProtection: true,
    envName,
  });
  applyStandardTags(stack, { env: envName, module: 'landing-zone' });
  RequiredTagsChecker.attach(app);
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  const template = Template.fromStack(stack);
  const resources = template.toJSON().Resources as Record<string, Res>;
  return { stack, template, resources };
}

describe.each(['dev', 'prod'] as const)('GithubOidcStack (%s)', (envName) => {
  const { stack, template, resources } = build(envName);
  const rb = readback(envName);
  const roles = Object.values(resources).filter((r) => r.Type === 'AWS::IAM::Role');
  const roleByName = (name: string) => {
    const r = roles.find((x) => x.Properties.RoleName === name);
    if (!r) throw new Error(`role ${name} missing`);
    return r;
  };

  test('no synth errors (cdk-nag, required tags); right account, Taipei, termination protection', () => {
    expect(Annotations.fromStack(stack).findError('*', Match.anyValue())).toHaveLength(0);
    expect(stack.account).toBe(ACCOUNTS[envName]);
    expect(stack.region).toBe('ap-east-2');
    expect(stack.terminationProtection).toBe(true);
  });

  test('exactly the provider and the two roles: no Lambda, no custom resource, nothing else to import', () => {
    expect(Object.values(resources).map((r) => r.Type).sort()).toEqual(['AWS::IAM::OIDCProvider', 'AWS::IAM::Role', 'AWS::IAM::Role']);
    template.resourceCountIs('AWS::Lambda::Function', 0);
    expect(roles.map((r) => r.Properties.RoleName).sort()).toEqual([...rb.rolesTrustingGithub].sort());
  });

  test('every resource is retained (stack deletion must never delete CI identities)', () => {
    for (const r of Object.values(resources)) {
      expect(r.DeletionPolicy).toBe('Retain');
      expect(r.UpdateReplacePolicy).toBe('Retain');
    }
  });

  test('provider equals the read-back (URL, audience, thumbprint)', () => {
    const [p] = Object.values(resources).filter((r) => r.Type === 'AWS::IAM::OIDCProvider');
    expect(p!.Properties.Url).toBe(`https://${rb.provider.Url}`);
    expect(p!.Properties.ClientIdList).toEqual(rb.provider.ClientIDList);
    expect(p!.Properties.ThumbprintList).toEqual(rb.provider.ThumbprintList);
  });

  test.each(Object.keys(readback(envName).roles))('role %s equals the read-back (trust, inline policy, path, session)', (name) => {
    const want = rb.roles[name]!;
    const got = roleByName(name).Properties;
    expect(got.AssumeRolePolicyDocument).toEqual(want.Trust);
    expect(got.Path).toBe(want.Path);
    expect(got.MaxSessionDuration).toBe(want.MaxSessionDuration);
    expect(got.Description).toBeUndefined();
    expect(got.PermissionsBoundary).toBeUndefined();
    expect(got.ManagedPolicyArns ?? []).toEqual(want.ManagedPolicies);
    const inline = Object.fromEntries((got.Policies as Array<{ PolicyName: string; PolicyDocument: unknown }>).map((p) => [p.PolicyName, p.PolicyDocument]));
    expect(inline).toEqual(want.Inline);
  });

  test('trust conditions are exact matches: StringEquals only, no wildcard in sub (negative)', () => {
    for (const r of roles) {
      for (const st of r.Properties.AssumeRolePolicyDocument.Statement) {
        expect(Object.keys(st.Condition)).toEqual(['StringEquals']);
        expect(st.Condition.StringEquals['token.actions.githubusercontent.com:sub']).not.toContain('*');
        expect(st.Condition.StringEquals['token.actions.githubusercontent.com:aud']).toBe('sts.amazonaws.com');
      }
    }
  });

  test('tags: the read-back tags plus env/module (the only intended change, decision A)', () => {
    const expected = { project: 'brewline', owner: 'chester', env: envName, module: 'landing-zone' };
    const [p] = Object.values(resources).filter((r) => r.Type === 'AWS::IAM::OIDCProvider');
    expect(tagMap(p!.Properties.Tags)).toEqual(expected);
    expect(tagMap(p!.Properties.Tags)).toMatchObject(rb.provider.Tags);
    for (const r of roles) {
      expect(tagMap(r.Properties.Tags)).toEqual(expected);
      expect(tagMap(r.Properties.Tags)).toMatchObject(rb.roles[r.Properties.RoleName]!.Tags);
    }
  });
});

test('dev and prod differ only in account, deploy role name, deploy subject and env tag', () => {
  const strip = (env: WorkloadEnv) =>
    JSON.stringify(build(env).resources)
      .replaceAll(ACCOUNTS[env], '<ACCOUNT>')
      .replace(`gha-deploy-${env}`, 'gha-deploy-<ENV>')
      .replace(env === 'dev' ? 'ref:refs/heads/main' : 'environment:production', '<DEPLOY_SUBJECT>')
      .replaceAll(`"Value":"${env}"`, '"Value":"<ENV>"')
      .replaceAll(`brewline-${env}-github-oidc`, 'brewline-<ENV>-github-oidc');
  expect(strip('dev')).toBe(strip('prod'));
});
