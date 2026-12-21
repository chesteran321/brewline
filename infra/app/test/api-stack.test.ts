import { App, Stack, Tags, Validations } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpUrlIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { AwsSolutionsChecks } from 'cdk-nag';
import { ApiGuardrailsChecker } from '../lib/aspects/api-guardrails';
import { LambdaGuardrailsChecker } from '../lib/aspects/lambda-guardrails';
import { applyStandardTags, RequiredTagsChecker } from '../lib/aspects/required-tags';
import { ENVIRONMENTS, EnvName } from '../lib/config';
import { ApiStack } from '../lib/stacks/api-stack';
import { OVERVIEW_ALARMS, OVERVIEW_DLQS, OVERVIEW_METRIC_BUDGET } from '../lib/constructs/overview-dashboard';

function buildApp(envName: EnvName) {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const env = ENVIRONMENTS[envName];
  const stack = new ApiStack(app, `brewline-${envName}-api`, {
    envName,
    api: env.api,
    lambda: env.lambda,
    commitSha: 'abc1234',
    env: { account: env.account, region: env.region },
  });
  Tags.of(stack).add('module', 'ordering', { priority: 200 });
  applyStandardTags(app, { env: envName, module: 'platform' });
  RequiredTagsChecker.attach(app);
  LambdaGuardrailsChecker.attach(app);
  ApiGuardrailsChecker.attach(app);
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return { app, stack, template: Template.fromStack(stack) };
}

type Res = { Properties: Record<string, any>; DependsOn?: string[] };
const resources = (t: Template, type: string) => Object.entries(t.findResources(type)) as Array<[string, Res]>;

/** 找出附在某個 Lambda 角色上的所有 statement / All statements attached to a function's role. */
function statementsFor(t: Template, fnName: string): any[] {
  const fns = resources(t, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === fnName);
  expect(fns).toHaveLength(1);
  const roleId = fns[0]![1].Properties.Role['Fn::GetAtt'][0];
  return resources(t, 'AWS::IAM::Policy')
    .filter(([, p]) => p.Properties.Roles.some((r: any) => r.Ref === roleId))
    .flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
}

describe.each(['dev', 'prod'] as const)('ApiStack (%s)', (envName) => {
  const { app, stack, template } = buildApp(envName);
  const cfg = ENVIRONMENTS[envName];

  test('HTTP API with twenty-four routes, all JWT + scope', () => {
    template.resourceCountIs('AWS::ApiGatewayV2::Api', 1);
    const routes = Object.fromEntries(resources(template, 'AWS::ApiGatewayV2::Route').map(([, r]) => [r.Properties.RouteKey, r.Properties]));
    expect(Object.keys(routes).sort()).toEqual([
      'GET /admin/orders', 'GET /admin/products/{id}/stock', 'GET /admin/tenants/{tenantId}/orders/{orderId}',
      'GET /orders', 'GET /orders/{id}', 'GET /products', 'GET /products/{id}',
      'DELETE /replenishments/{id}', 'GET /replenishments', 'GET /tenant/contact', 'PATCH /admin/tenants/{tenantId}/orders/{orderId}',
      'POST /orders', 'POST /replenishments', 'PUT /tenant/contact',
      'POST /admin/roasts', 'PATCH /admin/roasts/{id}', 'POST /admin/roasts/{id}/recall', 'POST /admin/products/{id}/restock', 'GET /admin/trace',
      'POST /admin/shipments', 'GET /admin/shipments', 'GET /admin/shipments/{id}',
      'GET /admin/procurement/dashboard', 'POST /admin/procurement/landed-cost',
    ].sort());
    // P2f A2：採購只有 staff（烘焙廠沒有 admin → 403）/ Procurement is staff-only.
    for (const k of ['GET /admin/procurement/dashboard', 'POST /admin/procurement/landed-cost']) {
      expect(routes[k]).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/admin'] });
    }
    // P2b-1：訂艙由烘焙廠建立；查詢 staff 或烘焙廠 / Bookings by the roastery; reads by staff or roastery.
    expect(routes['POST /admin/shipments']).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/roastery'] });
    for (const k of ['GET /admin/shipments', 'GET /admin/shipments/{id}']) {
      expect(routes[k]).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/admin', 'brewline/roastery'] });
    }
    expect(routes['POST /replenishments']).toMatchObject({ AuthorizationScopes: ['brewline/orders.write'] });
    expect(routes['GET /replenishments']).toMatchObject({ AuthorizationScopes: ['brewline/orders.read'] });
    expect(routes['DELETE /replenishments/{id}']).toMatchObject({ AuthorizationScopes: ['brewline/orders.write'] });
    expect(routes['GET /tenant/contact']).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/profile.read'] });
    expect(routes['PUT /tenant/contact']).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/profile.write'] });
    // staff 訂單端點：admin 或 roastery（S2a）/ Staff order endpoints: admin or roastery.
    for (const k of ['GET /admin/orders', 'GET /admin/tenants/{tenantId}/orders/{orderId}', 'PATCH /admin/tenants/{tenantId}/orders/{orderId}',
      'GET /admin/products/{id}/stock', 'GET /admin/trace']) {
      expect(routes[k]).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/admin', 'brewline/roastery'] });
    }
    for (const k of ['POST /admin/roasts', 'PATCH /admin/roasts/{id}', 'POST /admin/products/{id}/restock']) {
      expect(routes[k]).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/roastery'] });
    }
    // 反向：召回只有 admin（模擬烘焙廠沒有 admin）/ Negative: recall needs admin, which the simulated roastery lacks.
    expect(routes['POST /admin/roasts/{id}/recall']).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/admin'] });
    expect(routes['POST /orders']).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/orders.write'] });
    expect(routes['GET /orders']).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/orders.read'] });
    expect(routes['GET /orders/{id}']).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/orders.read'] });
    expect(routes['GET /products']).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/catalog.read'] });
    expect(routes['GET /products/{id}']).toMatchObject({ AuthorizationType: 'JWT', AuthorizationScopes: ['brewline/catalog.read'] });
  });

  test('JWT authorizer reads issuer and audience from SSM; simulator client in both envs, smoke client only in Dev', () => {
    const [[, a]] = resources(template, 'AWS::ApiGatewayV2::Authorizer') as [[string, Res]];
    expect(a.Properties.AuthorizerType).toBe('JWT');
    const aud = JSON.stringify(a.Properties.JwtConfiguration.Audience);
    expect(a.Properties.JwtConfiguration.Audience).toHaveLength(cfg.api.smokeTest ? 3 : 2);
    expect(aud).toContain(`brewline${envName}authwebclientid`);
    expect(aud).toContain(`brewline${envName}authsimulatorclientid`);
    expect(aud.includes('smoketestclientid')).toBe(cfg.api.smokeTest);
    const params = Object.keys(template.toJSON().Parameters);
    expect(params.some((p) => p.includes(`brewline${envName}authissuer`))).toBe(true);
    expect(params.some((p) => p.includes('smoketestclientid'))).toBe(cfg.api.smokeTest);
  });

  test('stage: $default, throttling, JSON access logs with retention', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      AutoDeploy: true,
      DefaultRouteSettings: { ThrottlingRateLimit: cfg.api.throttleRateLimit, ThrottlingBurstLimit: cfg.api.throttleBurstLimit },
      AccessLogSettings: { DestinationArn: Match.anyValue(), Format: Match.stringLikeRegexp('"status":"\\$context.status"') },
    });
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: `/aws/apigateway/brewline-${envName}-api`,
      RetentionInDays: cfg.lambda.logRetentionDays,
    });
    // POST /orders 另有更嚴的路由限流（D3），stage 依賴該路由 / Stricter route throttle; stage depends on the route.
    const [[, st]] = resources(template, 'AWS::ApiGatewayV2::Stage') as [[string, Res]];
    expect(st.Properties.RouteSettings).toEqual({
      'POST /orders': { ThrottlingRateLimit: cfg.api.orderThrottleRateLimit, ThrottlingBurstLimit: cfg.api.orderThrottleBurstLimit },
    });
    expect(cfg.api.orderThrottleRateLimit).toBeLessThan(cfg.api.throttleRateLimit);
    expect(st.DependsOn!.some((d) => d.startsWith('HttpApiPOSTorders'))).toBe(true);
    // 反向：access log 不可記錄 Authorization 標頭 / Negative: never log the Authorization header.
    const stageFormat = resources(template, 'AWS::ApiGatewayV2::Stage')[0]![1].Properties.AccessLogSettings.Format;
    expect(stageFormat).not.toMatch(/authorization|header/i);
  });

  test('no CORS configuration in A1', () => {
    const [[, api]] = resources(template, 'AWS::ApiGatewayV2::Api') as [[string, Res]];
    expect(api.Properties.CorsConfiguration).toBeUndefined();
  });

  test('read functions: least-privilege DynamoDB, KMS via DynamoDB only, Scan denied', () => {
    const expected: Record<string, string[]> = {
      'list-products': ['dynamodb:Query', 'dynamodb:BatchGetItem'],
      'get-product': ['dynamodb:Query'],
      'get-product-stock': ['dynamodb:GetItem'],
    };
    for (const [name, actions] of Object.entries(expected)) {
      const st = statementsFor(template, `brewline-${envName}-ordering-${name}`);
      const allowDdb = st.filter((s) => s.Effect === 'Allow' && [].concat(s.Action).some((a: string) => a.startsWith('dynamodb:')));
      expect(allowDdb.flatMap((s) => [].concat(s.Action)).sort()).toEqual([...actions].sort());
      // 每個 DynamoDB Allow 都有 LeadingKeys 條件 / Every DynamoDB allow is scoped by LeadingKeys.
      for (const s of allowDdb) {
        expect(JSON.stringify(s.Condition)).toContain('dynamodb:LeadingKeys');
        expect(JSON.stringify(s.Condition)).not.toContain('TENANT#');
      }
      // 反向：沒有任何寫入或 Scan 的 Allow / Negative: no write or Scan allows.
      const allActions = st.filter((s) => s.Effect === 'Allow').flatMap((s) => [].concat(s.Action));
      for (const bad of ['dynamodb:Scan', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:*', 'kms:*']) {
        expect(allActions).not.toContain(bad);
      }
      expect(st).toContainEqual(expect.objectContaining({ Sid: 'DenyScan', Effect: 'Deny', Action: 'dynamodb:Scan' }));
      expect(st).toContainEqual(
        expect.objectContaining({
          Action: 'kms:Decrypt',
          Condition: { StringEquals: { 'kms:ViaService': 'dynamodb.ap-east-2.amazonaws.com' } },
        }),
      );
    }
  });

  test('order functions: fixed orders-* role names, NO DynamoDB/KMS permissions, may only assume the tenant role', () => {
    for (const [name, suffix] of [
      ['create-order', 'create'], ['list-orders', 'list'], ['get-order', 'get'],
      ['get-contact', 'contact-get'], ['put-contact', 'contact-put'],
    ] as const) {
      const fnName = `brewline-${envName}-ordering-${name}`;
      const [[, fn]] = resources(template, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === fnName) as [[string, Res]];
      const roleId = fn.Properties.Role['Fn::GetAtt'][0];
      expect(template.toJSON().Resources[roleId].Properties.RoleName).toBe(`brewline-${envName}-orders-${suffix}`);
      expect(fn.Properties.Environment.Variables.TENANT_ROLE_ARN).toEqual({ 'Fn::GetAtt': [expect.stringContaining('TenantAccess'), 'Arn'] });
      const st = statementsFor(template, fnName);
      const actions = st.filter((s) => s.Effect === 'Allow').flatMap((s) => [].concat(s.Action));
      // 反向：函數本身碰不到資料表與金鑰 / Negative: the function itself cannot touch the table or the key.
      expect(actions.filter((a: string) => a.startsWith('dynamodb:') || a.startsWith('kms:'))).toEqual([]);
      const assume = st.find((s) => [].concat(s.Action).includes('sts:AssumeRole' as never));
      expect([].concat(assume.Action).sort()).toEqual(['sts:AssumeRole', 'sts:TagSession']);
      expect(JSON.stringify(assume.Resource)).toContain('TenantAccess');
    }
  });

  test('contact functions (A4c) get the CMK ARN from SSM (used only through tenant credentials)', () => {
    for (const name of ['get-contact', 'put-contact']) {
      const [[, fn]] = resources(template, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === `brewline-${envName}-ordering-${name}`) as [[string, Res]];
      expect(JSON.stringify(fn.Properties.Environment.Variables.KMS_KEY_ARN)).toContain('datakmskeyarn');
    }
  });

  test('replenishment (A4e): orders-* roles without data access; scheduler perms scoped to the group; run publishes one event type', () => {
    const group = `brewline-${envName}-replenish`;
    template.hasResourceProperties('AWS::Scheduler::ScheduleGroup', { Name: group });
    const schedArn = `arn:aws:scheduler:ap-east-2:${cfg.account}:schedule/${group}/*`;
    for (const [name, suffix] of [['create-replenishment', 'repl-create'], ['list-replenishments', 'repl-list'], ['delete-replenishment', 'repl-delete'], ['replenish', 'replenish']] as const) {
      const fnName = `brewline-${envName}-ordering-${name}`;
      const [[, fn]] = resources(template, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === fnName) as [[string, Res]];
      expect(template.toJSON().Resources[fn.Properties.Role['Fn::GetAtt'][0]].Properties.RoleName).toBe(`brewline-${envName}-orders-${suffix}`);
      const actions = statementsFor(template, fnName).filter((x) => x.Effect === 'Allow').flatMap((x) => [].concat(x.Action));
      expect(actions.filter((a: string) => a.startsWith('dynamodb:') || a.startsWith('kms:'))).toEqual([]);
    }
    const create = statementsFor(template, `brewline-${envName}-ordering-create-replenishment`);
    expect(create.find((x) => x.Sid === 'CreateSchedule')).toMatchObject({ Action: 'scheduler:CreateSchedule', Resource: schedArn });
    expect(create.find((x) => x.Sid === 'PassSchedulerRole').Condition).toEqual({ StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' } });
    expect(statementsFor(template, `brewline-${envName}-ordering-delete-replenishment`).find((x) => x.Sid === 'DeleteSchedule'))
      .toMatchObject({ Action: 'scheduler:DeleteSchedule', Resource: schedArn });
    // 反向：list 不能動排程 / Negative: list cannot touch schedules.
    expect(statementsFor(template, `brewline-${envName}-ordering-list-replenishments`).flatMap((x) => [].concat(x.Action))
      .filter((a: string) => a.startsWith('scheduler:') || a === 'iam:PassRole')).toEqual([]);
    const run = statementsFor(template, `brewline-${envName}-ordering-replenish`).find((x) => x.Sid === 'PublishReplenishmentFailed');
    expect(run.Condition).toEqual({ StringEquals: { 'events:source': 'brewline.ordering', 'events:detail-type': 'ReplenishmentFailed' } });
    // Scheduler 角色：只有這個帳號、這個群組的排程能扮演 / Only this account's group schedules may assume it.
    const [role] = resources(template, 'AWS::IAM::Role').filter(([, r]) => r.Properties.RoleName === `brewline-${envName}-replenish-scheduler`);
    expect(role![1].Properties.AssumeRolePolicyDocument.Statement[0]).toMatchObject({
      Principal: { Service: 'scheduler.amazonaws.com' },
      // SourceArn 必須是排程群組 ARN（Scheduler 文件；寫成 schedule/* 會 ValidationException）
      Condition: { StringEquals: { 'aws:SourceAccount': cfg.account, 'aws:SourceArn': `arn:aws:scheduler:ap-east-2:${cfg.account}:schedule-group/${group}` } },
    });
    template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', { MaximumRetryAttempts: 2 });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: `brewline-${envName}-replenish-dlq-not-empty`, AlarmActions: Match.anyValue() });
  });

  test('staff order functions (A3c): never orders-* roles; tenant keys, status index, stock attributes only', () => {
    for (const name of ['admin-list-orders', 'admin-get-order', 'admin-update-order']) {
      const fnName = `brewline-${envName}-ordering-${name}`;
      const [[, fn]] = resources(template, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === fnName) as [[string, Res]];
      const roleId = fn.Properties.Role['Fn::GetAtt'][0];
      // 反向：角色名稱不是 orders-*（無法扮演租戶角色）/ Negative: cannot assume the tenant role.
      expect(template.toJSON().Resources[roleId].Properties.RoleName).toBeUndefined();
      const st = statementsFor(template, fnName);
      expect(st.flatMap((x) => [].concat(x.Action))).not.toContain('sts:AssumeRole');
      expect(st).toContainEqual(expect.objectContaining({ Sid: 'DenyScan', Effect: 'Deny' }));
    }
    const list = statementsFor(template, `brewline-${envName}-ordering-admin-list-orders`);
    expect(list.find((x) => x.Sid === 'QueryStatusIndex')).toMatchObject({
      Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['STATUS#*'] } },
    });
    const upd = statementsFor(template, `brewline-${envName}-ordering-admin-update-order`);
    expect(upd.find((x) => x.Sid === 'TransitionTenantOrder')).toMatchObject({
      Action: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
      Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['TENANT#*'] } },
    });
    expect(upd.find((x) => x.Sid === 'AdjustStockOnly').Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual([
      'pk', 'sk', 'available_kg', 'reserved_kg', 'version', 'updated_at',
    ]);
    // S2a：只能批次讀 ROAST#（確認批次已烘焙）/ Batch reads only on ROAST# (roasted-batch check).
    expect(upd.find((x) => x.Sid === 'ReadRoastBatches')).toMatchObject({
      Action: 'dynamodb:BatchGetItem',
      Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['ROAST#*'] } },
    });
    // 反向：沒有 Put／Delete／BatchWrite（建不了、刪不了訂單）/ Negative: cannot create or delete items.
    const acts = upd.filter((x) => x.Effect === 'Allow').flatMap((x) => [].concat(x.Action)) as string[];
    expect(acts.filter((a) => /dynamodb:(Put|Delete|BatchWrite)/.test(a))).toEqual([]);
  });

  test('roastery functions (S2a): never orders-* roles; orders get line allocations only; no Delete, no Scan', () => {
    const fnNames = ['create-roast', 'update-roast', 'recall-roast', 'restock', 'trace'].map((n) => `brewline-${envName}-ordering-${n}`);
    for (const fnName of fnNames) {
      const [[, fn]] = resources(template, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === fnName) as [[string, Res]];
      expect(template.toJSON().Resources[fn.Properties.Role['Fn::GetAtt'][0]].Properties.RoleName).toBeUndefined();
      const st = statementsFor(template, fnName);
      expect(st).toContainEqual(expect.objectContaining({ Sid: 'DenyScan', Effect: 'Deny' }));
      const acts = st.filter((x) => x.Effect === 'Allow').flatMap((x) => [].concat(x.Action)) as string[];
      expect(acts.filter((a) => /dynamodb:(Delete|Scan|BatchWrite)|sts:/.test(a))).toEqual([]);
    }
    const create = statementsFor(template, fnNames[0]!);
    expect(create.find((x) => x.Sid === 'AllocateOrderLinesOnly')).toMatchObject({
      Action: 'dynamodb:UpdateItem',
      Condition: {
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['TENANT#*'] },
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'items', 'status', 'updated_at', 'synthetic'] },
      },
    });
    // 反向：Put 只在 ROAST#／LOT#（不能在租戶分割區建立項目）/ Negative: Put only under ROAST#/LOT#, never in a tenant partition.
    expect(create.find((x) => x.Sid === 'PutBatchAndEdges')).toMatchObject({
      Action: 'dynamodb:PutItem',
      Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['ROAST#*', 'LOT#*'] } },
    });
    const restock = statementsFor(template, fnNames[3]!);
    expect(restock.find((x) => x.Sid === 'AdjustStockOnly').Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual([
      'pk', 'sk', 'available_kg', 'version', 'updated_at',
    ]);
    // 反向：recall／update 只碰 ROAST# / Negative: recall and update touch ROAST# only.
    for (const n of [fnNames[1]!, fnNames[2]!]) {
      const ddb = statementsFor(template, n).filter((x) => x.Effect === 'Allow' && [].concat(x.Action).some((a: string) => a.startsWith('dynamodb:')));
      expect(ddb.map((x) => x.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys'])).toEqual([['ROAST#*']]);
    }
  });

  test('shipment functions (P2b-1): never orders-* roles; SHIP#/LOT#/VESSEL# only; edges pinned to edge attributes; no Delete/Update/Scan', () => {
    const fnNames = ['create-shipment', 'get-shipment', 'list-shipments'].map((n) => `brewline-${envName}-ordering-${n}`);
    for (const fnName of fnNames) {
      const [[, fn]] = resources(template, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === fnName) as [[string, Res]];
      expect(fn.Properties.ReservedConcurrentExecutions).toBe(cfg.lambda.reservedConcurrency.api);
      // 角色名稱由 CloudFormation 產生 → 不能扮演租戶角色 / Generated role name → cannot assume the tenant role.
      expect(template.toJSON().Resources[fn.Properties.Role['Fn::GetAtt'][0]].Properties.RoleName).toBeUndefined();
      const st = statementsFor(template, fnName);
      expect(st).toContainEqual(expect.objectContaining({ Sid: 'DenyScan', Effect: 'Deny' }));
      const allow = st.filter((x) => x.Effect === 'Allow');
      const acts = allow.flatMap((x) => [].concat(x.Action)) as string[];
      expect(acts.filter((a) => /dynamodb:(Delete|Scan|BatchWrite|Update)|sts:|s3:|events:/.test(a))).toEqual([]);
      // 每個 DynamoDB 敘述都有 LeadingKeys，而且只在海運前綴 / Every DynamoDB statement is pinned to shipment prefixes.
      for (const x of allow.filter((y) => [].concat(y.Action).some((a: string) => a.startsWith('dynamodb:')))) {
        const keys = x.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys'] as string[];
        expect(keys.every((k) => ['SHIP#*', 'LOT#*', 'VESSEL#*'].includes(k))).toBe(true);
      }
    }
    const create = statementsFor(template, fnNames[0]!);
    expect(create.find((x) => x.Sid === 'PutShipment')).toMatchObject({
      Action: 'dynamodb:PutItem',
      Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SHIP#*'] } },
    });
    // 邊只能寫邊的欄位 → 不能覆寫 LOT#…/META（需要 producer_display_name 等欄位）/ Edges cannot overwrite a lot's META.
    expect(create.find((x) => x.Sid === 'PutEdgesOnly')).toMatchObject({
      Action: 'dynamodb:PutItem',
      Condition: {
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['LOT#*', 'VESSEL#*'] },
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'entity', 'shipment_id', 'planned_departure', 'pol', 'pod', 'status', 'synthetic'] },
      },
    });
    expect(JSON.stringify(create)).not.toContain('producer_display_name');
    // 讀取函數沒有任何寫入 / Read functions write nothing.
    for (const n of [fnNames[1]!, fnNames[2]!]) {
      const acts = statementsFor(template, n).filter((x) => x.Effect === 'Allow').flatMap((x) => [].concat(x.Action)) as string[];
      expect(acts.filter((a) => /dynamodb:(Put|Update|Delete|BatchWrite)|kms:(Encrypt|GenerateDataKey)/.test(a))).toEqual([]);
    }
  });

  test('order timeout workflow (A3d): Standard, wait = config, retries, logging ALL, tracing', () => {
    const [[, sm]] = resources(template, 'AWS::StepFunctions::StateMachine') as [[string, Res]];
    expect(sm.Properties).toMatchObject({
      StateMachineName: `brewline-${envName}-order-lifecycle`,
      StateMachineType: 'STANDARD',
      TracingConfiguration: { Enabled: true },
      LoggingConfiguration: { Level: 'ALL', IncludeExecutionData: false },
    });
    const def = JSON.stringify(sm.Properties.DefinitionString);
    expect(def).toContain(`\\"Seconds\\":${cfg.api.orderTimeoutSeconds}`);
    expect(def).toContain('RetryableError');
    // Lambda 節流也要重試（保留併發 2，同時到期的訂單會被節流）/ Throttles are retried with jitter.
    expect(def).toContain('Lambda.TooManyRequestsException');
    expect(def).toContain('\\"JitterStrategy\\":\\"FULL\\"');
    expect(def).toContain('States.ALL');
    expect(cfg.api.orderTimeoutSeconds).toBe(envName === 'dev' ? 600 : 172800);
  });

  test('OrderCreated rule → state machine with a minimal input and a DLQ', () => {
    const rules = resources(template, 'AWS::Events::Rule').map(([, r]) => r.Properties);
    const rule = rules.find((r) => r.Name === `brewline-${envName}-order-timeout`)!;
    expect(rule.EventPattern).toEqual({ source: ['brewline.ordering'], 'detail-type': ['OrderCreated'] });
    expect(rule.EventBusName).toEqual({ Ref: expect.stringContaining('eventsbusname') });
    const target = rule.Targets[0];
    expect(target.InputTransformer.InputPathsMap).toEqual({
      'detail-tenant_id': '$.detail.tenant_id',
      'detail-order_id': '$.detail.order_id',
      'detail-event_id': '$.detail.event_id',
    });
    expect(target.DeadLetterConfig.Arn).toEqual({ 'Fn::GetAtt': [expect.stringContaining('OrderTimeoutDlq'), 'Arn'] });
    template.hasResourceProperties('AWS::SQS::Queue', { QueueName: `brewline-${envName}-order-timeout-dlq`, SqsManagedSseEnabled: true });
    const alarms = resources(template, 'AWS::CloudWatch::Alarm').map(([, a]) => a.Properties.AlarmName);
    expect(alarms).toEqual(expect.arrayContaining([`brewline-${envName}-order-lifecycle-failed`, `brewline-${envName}-order-timeout-dlq-not-empty`]));
  });

  test('timeout function: own role (not orders-*), tenant orders Get/Update, stock attributes only, no Put/Delete', () => {
    const fnName = `brewline-${envName}-ordering-order-timeout`;
    const [[, fn]] = resources(template, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === fnName) as [[string, Res]];
    expect(template.toJSON().Resources[fn.Properties.Role['Fn::GetAtt'][0]].Properties.RoleName).toBeUndefined();
    const st = statementsFor(template, fnName);
    const acts = st.filter((x) => x.Effect === 'Allow').flatMap((x) => [].concat(x.Action)) as string[];
    expect(acts.filter((a) => /dynamodb:(Put|Delete|Batch|Query)/.test(a) || a === 'sts:AssumeRole')).toEqual([]);
    expect(st.find((x) => x.Sid === 'ReleaseStockOnly').Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toContain('available_kg');
  });

  test('order tests (A2b-2): Dev only, orders-tests role, fixture access limited to exact test keys', () => {
    const fns = resources(template, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === `brewline-${envName}-ordering-order-tests`);
    if (!cfg.api.orderTests) {
      expect(fns).toHaveLength(0);
      expect(template.toJSON().Outputs).not.toHaveProperty('OrderTestsFunctionName');
      return;
    }
    expect(fns).toHaveLength(1);
    const [[, fn]] = fns as [[string, Res]];
    expect(fn.Properties.Timeout).toBe(120);
    const roleId = fn.Properties.Role['Fn::GetAtt'][0];
    expect(template.toJSON().Resources[roleId].Properties.RoleName).toBe(`brewline-${envName}-orders-tests`);
    const st = statementsFor(template, `brewline-${envName}-ordering-order-tests`);
    expect(st.find((x) => x.Sid === 'ResetRaceProduct')).toMatchObject({
      Action: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem'],
      Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['PRODUCT#p-9001'] } },
    });
    expect(st.find((x) => x.Sid === 'CleanTestTenants')).toMatchObject({
      Action: ['dynamodb:Query', 'dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem'],
      Condition: {
        'ForAllValues:StringEquals': {
          'dynamodb:LeadingKeys': ['TENANT#t_01CNCRTST000000000000000A1', 'TENANT#t_01CNCRTST000000000000000B1'],
        },
      },
    });
    expect(st).toContainEqual(expect.objectContaining({ Sid: 'DenyScan', Effect: 'Deny' }));
    // 反向：沒有其他 DynamoDB 允許（只有兩段夾具）/ Negative: no other DynamoDB allows.
    const ddbAllows = st.filter((x) => x.Effect === 'Allow' && [].concat(x.Action).some((a: string) => a.startsWith('dynamodb:')));
    expect(ddbAllows.map((x) => x.Sid).sort()).toEqual(['CleanTestTenants', 'ResetRaceProduct']);
    expect(st.find((x) => [].concat(x.Action).includes('sts:AssumeRole' as never))).toBeDefined();
  });

  test('seed: PutItem on PRODUCT# and LOT# keys only, never updates STOCK by property', () => {
    const st = statementsFor(template, `brewline-${envName}-ordering-seed-catalog`);
    const ddb = st.filter((s) => s.Effect === 'Allow' && [].concat(s.Action).some((a: string) => a.startsWith('dynamodb:')));
    expect(ddb).toHaveLength(1);
    expect(ddb[0]).toMatchObject({ Action: 'dynamodb:PutItem', Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['PRODUCT#*', 'LOT#*'] } } });
    template.hasResourceProperties('Custom::BrewlineCatalogSeed', {
      SeedHash: Match.stringLikeRegexp('^[0-9a-f]{64}$'),
      IncludeTestProducts: String(cfg.api.testProducts), // 只有 Dev 寫入 p-9xxx / test products only in Dev
    });
  });

  test(`smoke test ${cfg.api.smokeTest ? 'runs after routes, stage and seed (Dev)' : 'is absent (Prod)'}`, () => {
    const smoke = resources(template, 'Custom::BrewlineSmokeTest');
    expect(smoke).toHaveLength(cfg.api.smokeTest ? 1 : 0);
    const names = resources(template, 'AWS::Lambda::Function').map(([, r]) => r.Properties.FunctionName).filter(Boolean);
    expect(names.includes(`brewline-${envName}-ordering-smoke-a1`)).toBe(cfg.api.smokeTest);
    if (cfg.api.smokeTest) {
      const [, s] = smoke[0]!;
      expect(s.Properties).toMatchObject({ ProductId: 'p-0001', OrderProductId: 'p-9002', Commit: 'abc1234' });
      expect(JSON.stringify(s.Properties.SimulatorClientId)).toContain('simulatorclientid');
      expect(s.DependsOn).toEqual(expect.arrayContaining(['CatalogSeed']));
      expect(s.DependsOn!.some((d) => d.startsWith('DefaultStage'))).toBe(true);
      expect(s.DependsOn!.filter((d) => /^HttpApi(GET|POST|PUT|PATCH|DELETE)/.test(d) && !d.includes('Integration'))).toHaveLength(24);
      // 只能管理這個 pool 的使用者 / User management limited to this pool.
      const st = statementsFor(template, `brewline-${envName}-ordering-smoke-a1`);
      const cognito = st.find((x) => x.Sid === 'ManageThrowawayUsers');
      expect(cognito.Resource).toEqual({ Ref: expect.stringContaining('authuserpoolarn') });
      // 測試夾具的 DynamoDB 權限只限測試商品與固定測試租戶（完全比對）/ Fixture access: exact test keys only.
      expect(st.find((x) => x.Sid === 'ResetTestProductStock')).toMatchObject({
        Action: 'dynamodb:PutItem',
        Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['PRODUCT#p-9002'] } },
      });
      expect(st.find((x) => x.Sid === 'CleanTestTenants')).toMatchObject({
        Action: ['dynamodb:Query', 'dynamodb:DeleteItem'],
        Condition: {
          'ForAllValues:StringEquals': {
            'dynamodb:LeadingKeys': ['TENANT#t_01SMKTEST000000000000000A1', 'TENANT#t_01SMKTEST000000000000000B1'],
          },
        },
      });
      // P2b-1：清理 smoke 貨運只限測試批次、SHIP#、smoke 船（SIMV-98／99）/ Smoke shipment cleanup: test lot, SHIP#, smoke vessels.
      expect(st.find((x) => x.Sid === 'CleanSmokeShipments')).toMatchObject({
        Action: ['dynamodb:Query', 'dynamodb:DeleteItem'],
        Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['LOT#L-9999-002', 'SHIP#*', 'VESSEL#SIMV-98', 'VESSEL#SIMV-99'] } },
      });
      expect(st).toContainEqual(expect.objectContaining({ Sid: 'DenyScan', Effect: 'Deny' }));
    }
  });

  test('all first-party Lambdas follow the standard; provider framework functions are explicitly exempt', () => {
    const fns = resources(template, 'AWS::Lambda::Function');
    const ours = fns.filter(([, r]) => String(r.Properties.FunctionName ?? '').startsWith(`brewline-${envName}-`));
    expect(ours).toHaveLength(27 + (cfg.api.smokeTest ? 1 : 0) + (cfg.api.orderTests ? 1 : 0));
    for (const [, r] of ours) {
      expect(r.Properties).toMatchObject({ Runtime: 'nodejs24.x', Architectures: ['arm64'], TracingConfig: { Mode: 'Active' } });
    }
    expect(fns.length - ours.length).toBe(cfg.api.smokeTest ? 2 : 1); // provider framework
  });

  test('procurement staff API (P2f A2): read only dashboard.json — no DynamoDB, no writes, KMS via S3 on the lake', () => {
    for (const name of ['dashboard', 'landed-cost']) {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: `brewline-${envName}-procurement-${name}`,
        Environment: { Variables: Match.objectLike({ LAKE_BUCKET: Match.anyValue() }) },
      });
      const st = statementsFor(template, `brewline-${envName}-procurement-${name}`);
      const actions = st.flatMap((x) => ([] as string[]).concat(x.Action as string | string[]));
      expect(actions.filter((a) => !a.startsWith('logs:') && !a.startsWith('xray:')).sort()).toEqual(['kms:Decrypt', 's3:GetObject', 's3:ListBucket']);
      const read = st.find((x) => x.Sid === 'ReadDashboard')!;
      expect(JSON.stringify(read.Resource)).toContain('/analytics/serving/procurement/dashboard.json');
      expect(JSON.stringify(read.Resource)).not.toContain('*');
      expect(st.find((x) => x.Sid === 'ListDashboardKey')!.Condition).toEqual({ StringEquals: { 's3:prefix': 'analytics/serving/procurement/dashboard.json' } });
      const kms = st.find((x) => x.Sid === 'KmsViaS3')!;
      expect(kms.Condition!.StringEquals!['kms:ViaService']).toBe('s3.ap-east-2.amazonaws.com');
      expect(JSON.stringify(kms.Condition)).toContain('lakebucketarn'); // 加密內容＝lake bucket ARN（SSM）/ context = lake bucket ARN
    }
  });

  test('API endpoint published to SSM for the simulator (ADR-030)', () => {
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: `/brewline/${envName}/api/endpoint`,
      Tier: 'Standard',
      Value: { 'Fn::GetAtt': [Match.stringLikeRegexp('^HttpApi'), 'ApiEndpoint'] },
    });
  });

  test('no CloudFormation exports', () => {
    const outputs = template.toJSON().Outputs as Record<string, { Export?: unknown }>;
    expect(Object.values(outputs).every((o) => o.Export === undefined)).toBe(true);
  });

  test('no guardrail or tag errors', () => {
    expect(Annotations.fromStack(stack).findError('*', Match.anyValue())).toHaveLength(0);
  });

  test('passes cdk-nag (only the documented acknowledgments)', () => {
    expect(() => app.synth()).not.toThrow();
  });
});

describe('ApiGuardrailsChecker', () => {
  function bare() {
    const app = new App();
    const stack = new Stack(app, 'Bare', { env: { account: '111111111111', region: 'ap-east-2' } });
    ApiGuardrailsChecker.attach(app);
    const api = new apigwv2.HttpApi(stack, 'Api', { createDefaultStage: false });
    return { stack, api };
  }
  const errors = (stack: Stack, pattern: string) =>
    Annotations.fromStack(stack).findError('*', Match.stringLikeRegexp(pattern));
  const integration = () => new HttpUrlIntegration('I', 'https://example.com');
  const jwt = () => new HttpJwtAuthorizer('J', 'https://issuer.example.com', { jwtAudience: ['a'] });

  // 反向 / Negative
  test('errors on a route without an authorizer', () => {
    const { stack, api } = bare();
    api.addRoutes({ path: '/open', methods: [apigwv2.HttpMethod.GET], integration: integration() });
    expect(errors(stack, 'must use the JWT authorizer')).toHaveLength(1);
  });

  test('errors on a JWT route without scopes ("signed in" is not authorization)', () => {
    const { stack, api } = bare();
    api.addRoutes({ path: '/any-user', methods: [apigwv2.HttpMethod.GET], integration: integration(), authorizer: jwt() });
    expect(errors(stack, 'at least one OAuth scope')).toHaveLength(1);
  });

  test('errors on a stage without access logs or throttling', () => {
    const { stack, api } = bare();
    new apigwv2.HttpStage(stack, 'S', { httpApi: api, stageName: '$default' });
    expect(errors(stack, 'access logging')).toHaveLength(1);
    expect(errors(stack, 'default throttling')).toHaveLength(1);
  });

  test('accepts a JWT route with a scope', () => {
    const { stack, api } = bare();
    api.addRoutes({
      path: '/ok',
      methods: [apigwv2.HttpMethod.GET],
      integration: integration(),
      authorizer: jwt(),
      authorizationScopes: ['brewline/catalog.read'],
    });
    expect(errors(stack, 'ApiGuardrails')).toHaveLength(0);
  });
});

// --- P3b 可觀測性：5xx 告警與總覽儀表板 / Observability: 5xx alarm and overview dashboard ---
describe.each(['dev', 'prod'] as const)('observability (%s)', (envName) => {
  const { template } = buildApp(envName);

  /** 把 DashboardBody 的 Fn::Join 還原成 JSON（token 以字串佔位）/ Rebuild the body JSON, tokens as placeholders. */
  function dashboardBody(): any {
    const dashboards = resources(template, 'AWS::CloudWatch::Dashboard');
    expect(dashboards).toHaveLength(1);
    const body = dashboards[0]![1].Properties.DashboardBody;
    const parts: any[] = typeof body === 'string' ? [body] : body['Fn::Join'][1];
    return JSON.parse(parts.map((x) => (typeof x === 'string' ? x : 'TOKEN')).join(''));
  }

  test('5xx alarm: Sum ≥ 1 in 5 minutes, 1/1, ApiId only, missing data not breaching, wired to the ops topic', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: `brewline-${envName}-api-5xx`,
      Namespace: 'AWS/ApiGateway',
      MetricName: '5xx',
      Dimensions: [{ Name: 'ApiId', Value: Match.anyValue() }],
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
      EvaluationPeriods: 1,
      DatapointsToAlarm: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: [Match.anyValue()],
      OKActions: [Match.anyValue()],
    });
  });

  test('dashboard name and metric budget (alarms counted as metrics, ≤ 40, free tier ≤ 50)', () => {
    template.hasResourceProperties('AWS::CloudWatch::Dashboard', { DashboardName: `brewline-${envName}-overview` });
    const widgets: any[] = dashboardBody().widgets;
    const metricLines = widgets.flatMap((w) => w.properties?.metrics ?? []);
    const alarmEntries = widgets.flatMap((w) => (w.type === 'alarm' ? w.properties.alarms : []));
    expect(alarmEntries).toHaveLength(OVERVIEW_ALARMS.length);
    expect(metricLines.length + alarmEntries.length).toBe(37);
    expect(metricLines.length + alarmEntries.length).toBeLessThanOrEqual(OVERVIEW_METRIC_BUDGET);
  });

  test('dashboard covers every DLQ and the api-5xx alarm; no SEARCH expressions (they would hide the real count)', () => {
    const json = JSON.stringify(dashboardBody());
    for (const q of OVERVIEW_DLQS) expect(json).toContain(`"brewline-${envName}-${q}"`);
    expect(json).toContain(`alarm:brewline-${envName}-api-5xx`);
    expect(json).not.toMatch(/SEARCH\(/);
    expect(OVERVIEW_ALARMS).toContain('api-5xx');
    expect(new Set(OVERVIEW_ALARMS).size).toBe(OVERVIEW_ALARMS.length);
  });
});
