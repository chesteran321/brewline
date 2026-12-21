import { RemovalPolicy, Stack, StackProps, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { GITHUB_OIDC } from '../config';

export type WorkloadEnv = 'dev' | 'prod';

export interface GithubOidcStackProps extends StackProps {
  readonly envName: WorkloadEnv;
}

/**
 * GitHub Actions 的 OIDC provider 與兩個角色（status §10.2；P3 決定 3、PR 2）。
 * GitHub Actions OIDC provider and its two roles.
 *
 * 這些資源 2026-11-10 以 CLI 建立，P3 起以 `cdk import` 交給本 app 管理（工作負載 app／CI **不**管理自己的身分）。
 * 定義逐字依 2026-12-21 讀回的現況寫死：名稱、Path、1 小時工作階段、信任條件、內嵌政策名稱與內容、Thumbprint。
 * 唯一的刻意差異是標籤：現況只有 `project`、`owner`，定義寫滿 4 個 → 匯入後第一次部署只補 `env`、`module`（決定 A）。
 * Created by CLI on 2026-11-10 and adopted with `cdk import`. The definition mirrors the 2026-12-21 read-back
 * exactly; the only intended difference is the two missing tags, added by the first deploy after import.
 *
 * 用 L1：L2 `OpenIdConnectProvider` 會多一個 custom resource Lambda。信任政策的 Federated 寫成字串 ARN
 * （不用 Ref），範本與現況逐字相同、也不產生資源之間的相依。
 * L1 on purpose (the L2 provider adds a custom-resource Lambda). The Federated principal is a literal ARN.
 *
 * 全部 `DeletionPolicy: Retain`：刪 stack 不會刪掉 CI 的身分（匯入也要求明確的 DeletionPolicy）。
 * All resources are retained: deleting the stack never deletes the CI identities.
 */
export class GithubOidcStack extends Stack {
  constructor(scope: Construct, id: string, props: GithubOidcStackProps) {
    super(scope, id, props);

    const account = Stack.of(this).account;
    const providerArn = `arn:aws:iam::${account}:oidc-provider/${GITHUB_OIDC.host}`;

    const provider = new iam.CfnOIDCProvider(this, 'GithubOidcProvider', {
      url: `https://${GITHUB_OIDC.host}`,
      clientIdList: [GITHUB_OIDC.audience],
      thumbprintList: [...GITHUB_OIDC.thumbprints],
    });

    const trust = (subject: string) => ({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Federated: providerArn },
          Action: 'sts:AssumeRoleWithWebIdentity',
          Condition: {
            StringEquals: {
              [`${GITHUB_OIDC.host}:aud`]: GITHUB_OIDC.audience,
              [`${GITHUB_OIDC.host}:sub`]: `${GITHUB_OIDC.subjectPrefix}:${subject}`,
            },
          },
        },
      ],
    });

    const assumePolicy = (policyName: string, rolePattern: string) => ({
      policyName,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AssumeCdkRoles',
            Effect: 'Allow',
            Action: 'sts:AssumeRole',
            Resource: `arn:aws:iam::${account}:role/${rolePattern}`,
          },
        ],
      },
    });

    const deploy = new iam.CfnRole(this, 'DeployRole', {
      roleName: `gha-deploy-${props.envName}`,
      path: '/',
      maxSessionDuration: 3600,
      assumeRolePolicyDocument: trust(GITHUB_OIDC.deploySubject[props.envName]),
      policies: [assumePolicy('assume-cdk-roles', 'cdk-hnb659fds-*')],
    });

    const readonly = new iam.CfnRole(this, 'ReadonlyRole', {
      roleName: 'gha-readonly',
      path: '/',
      maxSessionDuration: 3600,
      assumeRolePolicyDocument: trust(GITHUB_OIDC.readonlySubject),
      policies: [assumePolicy('assume-cdk-lookup', 'cdk-hnb659fds-lookup-role-*')],
    });

    for (const r of [provider, deploy, readonly]) {
      r.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }

    // 萬用字元只限本帳號的 CDK bootstrap 角色（qualifier hnb659fds）；部署權限由 bootstrap 角色與 SCP 決定。
    // The wildcard covers only this account's CDK bootstrap roles; real permissions live in those roles and the SCPs.
    Validations.of(deploy).acknowledge({
      id: `AwsSolutions-IAM5[Resource::arn:aws:iam::${account}:role/cdk-hnb659fds-*]`,
      reason: 'CI deploy role may only assume this account\'s CDK bootstrap roles (qualifier hnb659fds); status §10.2.',
    });
    Validations.of(readonly).acknowledge({
      id: `AwsSolutions-IAM5[Resource::arn:aws:iam::${account}:role/cdk-hnb659fds-lookup-role-*]`,
      reason: 'CI read-only role may only assume this account\'s CDK lookup role (ReadOnlyAccess) for cdk diff; status §10.2.',
    });
  }
}
