#!/usr/bin/env node
import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { applyStandardTags, RequiredTagsChecker } from '../lib/aspects/required-tags';
import { ACCOUNTS, GLOBAL_REGION, PRIMARY_REGION } from '../lib/config';
import { AccessAnalyzerStack } from '../lib/stacks/access-analyzer-stack';
import { GithubOidcStack } from '../lib/stacks/github-oidc-stack';
import { SecurityDetectionStack } from '../lib/stacks/security-detection-stack';

/**
 * BrewLine landing zone app（P3 決定 3）。
 * - 只由 SSO Admin 在本機部署（`npx cdk deploy <stack>`），**不進 CI**：避免 CI 擁有組織層級權限（docs/02 §1）。
 *   CI 只做 typecheck、單元測試、synth。
 * - Deployed locally by an SSO Admin only, never from CI (keeps org-level rights out of the pipeline).
 *   CI only typechecks, tests and synthesizes.
 */
const app = new App();

// Security 帳號：偵測通知（決定 2）/ Security account: finding notifications.
const detection = new SecurityDetectionStack(app, 'brewline-security-detection', {
  env: { account: ACCOUNTS.security, region: PRIMARY_REGION },
  description: 'BrewLine security detection (Taipei): GuardDuty + CSPM findings -> SNS email',
  terminationProtection: true,
  cspm: true,
});

const detectionUse1 = new SecurityDetectionStack(app, 'brewline-security-detection-use1', {
  env: { account: ACCOUNTS.security, region: GLOBAL_REGION },
  description: 'BrewLine security detection (us-east-1): GuardDuty findings -> SNS email',
  terminationProtection: true,
  cspm: false, // CSPM 只在台北委派（status §9）/ CSPM is delegated only in ap-east-2
});

// 組織外部存取分析器：獨立 stack（見 access-analyzer-stack.ts 的原因）/ separate stack.
const analyzer = new AccessAnalyzerStack(app, 'brewline-security-access-analyzer', {
  env: { account: ACCOUNTS.security, region: PRIMARY_REGION },
  description: 'BrewLine organization external-access analyzer (Taipei, delegated admin)',
  terminationProtection: true,
});

for (const s of [detection, detectionUse1, analyzer]) {
  applyStandardTags(s, { env: 'security', module: 'landing-zone' });
}

// Dev／Prod：GitHub Actions OIDC provider 與角色（PR 2，`cdk import`）。IAM 是全域資源，stack 放台北。
// Dev/Prod: GitHub Actions OIDC provider and roles (adopted with cdk import). IAM is global; stacks live in Taipei.
for (const envName of ['dev', 'prod'] as const) {
  const oidc = new GithubOidcStack(app, `brewline-${envName}-github-oidc`, {
    env: { account: ACCOUNTS[envName], region: PRIMARY_REGION },
    description: `BrewLine GitHub Actions OIDC provider and CI roles (${envName}); adopted with cdk import`,
    terminationProtection: true,
    envName,
  });
  applyStandardTags(oidc, { env: envName, module: 'landing-zone' });
}

RequiredTagsChecker.attach(app);
// 刻意例外請用 Validations.of(construct).acknowledge({ id, reason })。
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
