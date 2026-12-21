import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { CfnOutput, CustomResource, Duration, RemovalPolicy, Stack, StackProps, Validations } from 'aws-cdk-lib';
import { AccessLogFormat } from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { SCOPES } from '../../../../services/identity/src/scopes';
import { EDGE_ATTRIBUTES } from '../../../../services/shipment/src/edge-attributes';
import { LambdaGuardrailsChecker } from '../aspects/lambda-guardrails';
import { ApiSettings, EnvName, LambdaSettings } from '../config';
import { BrewlineFunction, LATEST_RUNTIME_ACK, SERVICES_ROOT } from '../constructs/brewline-function';
import { OrderTimeoutWorkflow } from '../constructs/order-timeout-workflow';
import { OverviewDashboard } from '../constructs/overview-dashboard';
import { Replenishment } from '../constructs/replenishment';
import { TenantAccessRole } from '../constructs/tenant-access-role';
import { EventsStack } from './events-stack';
import { notifyAlarms } from './ops-stack';
import { AuthStack } from './auth-stack';
import { DataStack } from './data-stack';
import { LakeStack } from './lake-stack';
import { SERVING_KEY } from '../../../../services/procurement/src/dashboard/model';

export interface ApiStackProps extends StackProps {
  readonly envName: EnvName;
  readonly api: ApiSettings;
  readonly lambda: LambdaSettings;
  /** Commit SHA：讓 smoke test 每次部署都執行 / Makes the smoke test run on every deploy. */
  readonly commitSha: string;
}

/** Smoke test 使用的商品（必須存在於 seed/products.json）/ Product used by the smoke test. */
const SMOKE_PRODUCT_ID = 'p-0001';
/** Smoke test 下單用的 Dev 測試商品（seed/test-products.json）/ Dev test product the smoke test orders. */
const SMOKE_ORDER_PRODUCT_ID = 'p-9002';
/** p-9002 的生豆批次（seed/test-lots.json）/ The test product's green lot. */
const SMOKE_ORDER_LOT_ID = 'L-9999-002';
/** Smoke test 訂艙用的虛構船（與模擬器的 SIMV-01…24 分開）/ Fictional vessels for smoke bookings (apart from the simulator's). */
const SMOKE_VESSELS = ['SIMV-98', 'SIMV-99'];
/** Smoke test 的固定測試租戶（services/ordering/src/custom-resources/smoke-test.ts）/ Fixed smoke-test tenants. */
const SMOKE_TENANTS = ['t_01SMKTEST000000000000000A1', 't_01SMKTEST000000000000000B1'];
/** 訂單測試（A2b-2）的商品與租戶（services/ordering/src/order-tests/run.ts）/ Order-test fixtures. */
const ORDER_TEST_PRODUCT_ID = 'p-9001';
const ORDER_TEST_TENANTS = ['t_01CNCRTST000000000000000A1', 't_01CNCRTST000000000000000B1'];

/**
 * 訂貨 API（A1：商品唯讀；A2：訂單，ADR-025）。HTTP API ＋ Cognito JWT authorizer，以 scope 授權（ADR-021、ADR-022）。
 * Ordering API (A1: read-only catalog). HTTP API with a Cognito JWT authorizer and scope-based authorization.
 *
 * 不掛 WAF（ADR-020）：錢包阻斷防護靠 JWT（未登入在 Gateway 擋下）、stage 限流、Lambda 保留併發、
 * DynamoDB 最大吞吐量與 Budget Actions。
 * No WAF (ADR-020): Denial-of-Wallet protection comes from JWT, stage throttling, reserved concurrency,
 * DynamoDB max throughput and Budget Actions.
 *
 * 共用資料層與身分層一律由 SSM 取得（部署時解析），不用 CloudFormation Export。
 * Data and identity layers are read from SSM at deploy time, never via CloudFormation exports.
 */
export class ApiStack extends Stack {
  public readonly httpApi: apigwv2.HttpApi;
  public readonly orderTimeout: OrderTimeoutWorkflow;
  public readonly tenantAccess: TenantAccessRole;

  public static parameterPrefix(envName: EnvName): string {
    return `/brewline/${envName}/api`;
  }

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const { envName } = props;

    // --- 1) 從 SSM 取得共用資源 / Shared resources from SSM ---
    const param = (name: string) => ssm.StringParameter.valueForStringParameter(this, name);
    const dataPrefix = DataStack.parameterPrefix(envName);
    const authPrefix = AuthStack.parameterPrefix(envName);
    const tableName = param(`${dataPrefix}/table-name`);
    const tableArn = param(`${dataPrefix}/table-arn`);
    const keyArn = param(`${dataPrefix}/kms-key-arn`);
    const issuer = param(`${authPrefix}/issuer`);
    const webClientId = param(`${authPrefix}/web-client-id`);
    const smokeClientId = props.api.smokeTest ? param(`${authPrefix}/smoke-test-client-id`) : undefined;
    // 模擬器 client（ADR-030 D2，Dev 與 Prod）/ Simulator client (Dev and Prod).
    const simulatorClientId = param(`${authPrefix}/simulator-client-id`);
    const gsi1Arn = `${tableArn}/index/${DataStack.GSI1.indexName}`;

    // --- 2) IAM 片段 / IAM building blocks ---
    // ⚠️ ForAllValues 遇到「沒有 LeadingKeys」（例如 Scan）會判定為 true → 絕不授予 Scan，並明確 Deny。
    // ForAllValues is true when the key set is empty (e.g. Scan) → never grant Scan, and deny it explicitly.
    const productKeysOnly = { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['PRODUCT#*'] } };
    const catalogIndexOnly = { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['CATALOG'] } };
    const denyScan = new iam.PolicyStatement({
      sid: 'DenyScan',
      effect: iam.Effect.DENY,
      actions: ['dynamodb:Scan'],
      resources: [tableArn, `${tableArn}/index/*`],
    });
    // 只能經由 DynamoDB 使用金鑰 / The key is usable only through DynamoDB.
    const kmsViaDynamo = (actions: string[]) =>
      new iam.PolicyStatement({
        actions,
        resources: [keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `dynamodb.${this.region}.amazonaws.com` } },
      });
    const tableEnv = { TABLE_NAME: tableName, GSI1_NAME: DataStack.GSI1.indexName };

    // 租戶存取角色（A2a，ADR-024）：A2b 的訂單函數以 session tag 扮演，只能碰自己的 TENANT#。
    // Tenant access role: A2b order functions assume it with a session tag and reach only their own TENANT#.
    this.tenantAccess = new TenantAccessRole(this, 'TenantAccess', { envName, tableArn, keyArn });

    const fn = (fid: string, name: string, entry: string, description: string, statements: iam.PolicyStatement[]) => {
      const f = new BrewlineFunction(this, fid, {
        envName,
        lambda: props.lambda,
        module: 'ordering',
        name,
        entry,
        description,
        reservedConcurrency: props.lambda.reservedConcurrency.api,
        environment: { ...tableEnv, POWERTOOLS_SERVICE_NAME: `ordering-${name}`, POWERTOOLS_TRACER_CAPTURE_RESPONSE: 'false' },
      });
      for (const s of [...statements, denyScan, kmsViaDynamo(['kms:Decrypt'])]) f.role.addToPolicy(s);
      return f;
    };

    // --- 3) Lambda（每個路由一個函數、一個角色，SEC-013）/ One function and role per route ---
    const listProducts = fn('ListProducts', 'list-products', 'ordering/src/handlers/list-products.ts',
      'GET /products: active catalog with stock status', [
        new iam.PolicyStatement({ sid: 'QueryCatalogIndex', actions: ['dynamodb:Query'], resources: [gsi1Arn], conditions: catalogIndexOnly }),
        new iam.PolicyStatement({ sid: 'BatchGetStock', actions: ['dynamodb:BatchGetItem'], resources: [tableArn], conditions: productKeysOnly }),
      ]);
    const getProduct = fn('GetProduct', 'get-product', 'ordering/src/handlers/get-product.ts',
      'GET /products/{id}: product detail with stock status', [
        new iam.PolicyStatement({ sid: 'QueryProduct', actions: ['dynamodb:Query'], resources: [tableArn], conditions: productKeysOnly }),
      ]);
    const getStock = fn('GetProductStock', 'get-product-stock', 'ordering/src/handlers/get-product-stock.ts',
      'GET /admin/products/{id}/stock: stock detail for staff', [
        new iam.PolicyStatement({ sid: 'GetStock', actions: ['dynamodb:GetItem'], resources: [tableArn], conditions: productKeysOnly }),
      ]);

    // --- 3b) 訂單函數（A2，ADR-024／025）/ Order functions ---
    // 角色名稱必須是 brewline-<env>-orders-*（租戶角色的信任政策）。函數角色本身**沒有任何 DynamoDB／KMS 權限**，
    // 只能扮演租戶角色取得 TENANT#<自己> 範圍的憑證。
    // Role names must match brewline-<env>-orders-* (the tenant role's trust policy). The function roles have NO
    // DynamoDB/KMS permissions; they can only assume the tenant role for TENANT#<own>-scoped credentials.
    const orderFn = (fid: string, name: string, roleSuffix: string, description: string) => {
      const f = new BrewlineFunction(this, fid, {
        envName,
        lambda: props.lambda,
        module: 'ordering',
        name,
        entry: `ordering/src/handlers/${name}.ts`,
        description,
        reservedConcurrency: props.lambda.reservedConcurrency.api,
        roleName: `${TenantAccessRole.callerRolePrefix(envName)}${roleSuffix}`,
        environment: {
          TABLE_NAME: tableName,
          TENANT_ROLE_ARN: this.tenantAccess.role.roleArn,
          POWERTOOLS_SERVICE_NAME: `ordering-${name}`,
          POWERTOOLS_TRACER_CAPTURE_RESPONSE: 'false',
        },
      });
      this.tenantAccess.grantAssume(f.role);
      return f;
    };
    const createOrder = orderFn('CreateOrder', 'create-order', 'create',
      'POST /orders: idempotent order, reserves stock in one transaction (tenant-scoped credentials)');
    const listOrders = orderFn('ListOrders', 'list-orders', 'list', "GET /orders: own tenant's orders, newest first");
    const getOrder = orderFn('GetOrder', 'get-order', 'get', "GET /orders/{id}: own tenant's order");

    // --- 3b-2) 租戶聯絡人（A4c，ADR-029 D2／D4）/ Tenant contact ---
    // 同樣只扮演租戶角色；KMS 也用租戶憑證（encryption context 的 tenant_id 必須是自己）。
    // Same pattern: tenant role only; KMS calls also use tenant credentials (context tenant_id must be own).
    const getContact = orderFn('GetContact', 'get-contact', 'contact-get', "GET /tenant/contact: own tenant's contact (field-level KMS)");
    const putContact = orderFn('PutContact', 'put-contact', 'contact-put', "PUT /tenant/contact: replace own tenant's contact (field-level KMS)");
    for (const f of [getContact, putContact]) f.function.addEnvironment('KMS_KEY_ARN', keyArn);

    // --- 3b-3) 定期補貨（A4e，ADR-029 D6）/ Recurring replenishment ---
    const replenishment = new Replenishment(this, 'Replenishment', {
      envName,
      lambda: props.lambda,
      tableName,
      busName: param(`${EventsStack.parameterPrefix(envName)}/bus-name`),
      busArn: param(`${EventsStack.parameterPrefix(envName)}/bus-arn`),
      tenantAccess: this.tenantAccess,
      apiConcurrency: props.lambda.reservedConcurrency.api,
    });

    // --- 3c) staff 訂單函數（A3c，ADR-027）/ Staff order functions ---
    // 跨租戶，但**不扮演租戶角色**（角色名稱由 CloudFormation 產生，不符合 orders-*，信任政策不接受）。
    // Cross-tenant, but they never assume the tenant role (generated role names do not match orders-*).
    const tenantKeys = { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['TENANT#*'] } };
    const statusIndexOnly = { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['STATUS#*'] } };
    const roastKeys = { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['ROAST#*'] } };
    const roastOrLotKeys = { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['ROAST#*', 'LOT#*'] } };
    const adminList = fn('AdminListOrders', 'admin-list-orders', 'ordering/src/handlers/admin-list-orders.ts',
      'GET /admin/orders?status=: all tenants, by status (GSI1)', [
        new iam.PolicyStatement({ sid: 'QueryStatusIndex', actions: ['dynamodb:Query'], resources: [gsi1Arn], conditions: statusIndexOnly }),
      ]);
    const adminGet = fn('AdminGetOrder', 'admin-get-order', 'ordering/src/handlers/admin-get-order.ts',
      'GET /admin/tenants/{tenantId}/orders/{orderId}: order detail with history', [
        new iam.PolicyStatement({ sid: 'GetTenantOrder', actions: ['dynamodb:GetItem'], resources: [tableArn], conditions: tenantKeys }),
      ]);
    const adminUpdate = fn('AdminUpdateOrder', 'admin-update-order', 'ordering/src/handlers/admin-update-order.ts',
      'PATCH /admin/tenants/{tenantId}/orders/{orderId}: status transition + stock in one transaction', [
        new iam.PolicyStatement({
          sid: 'TransitionTenantOrder',
          actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
          resources: [tableArn],
          conditions: tenantKeys,
        }),
        // 商品只能動庫存欄位（與租戶角色相同）→ 改不了價格 / Stock attributes only, like the tenant role.
        new iam.PolicyStatement({
          sid: 'AdjustStockOnly',
          actions: ['dynamodb:UpdateItem'],
          resources: [tableArn],
          conditions: {
            ...productKeysOnly,
            'ForAllValues:StringEquals': {
              'dynamodb:Attributes': ['pk', 'sk', 'available_kg', 'reserved_kg', 'version', 'updated_at'],
            },
            StringEqualsIfExists: { 'dynamodb:ReturnValues': ['NONE', 'UPDATED_NEW', 'UPDATED_OLD'] },
          },
        }),
        kmsViaDynamo(['kms:Encrypt', 'kms:GenerateDataKey']),
        // S2a：轉成 ROASTED 前確認分配的烘焙批次都已烘焙 / Check allocated batches are roasted before ROASTED.
        new iam.PolicyStatement({ sid: 'ReadRoastBatches', actions: ['dynamodb:BatchGetItem'], resources: [tableArn], conditions: roastKeys }),
      ]);

    // --- 3d) 溯源與烘焙廠（S2a，ADR-031）/ Traceability and roastery ---
    // 跨租戶、不扮演租戶角色；訂單只能更新品項分配（dynamodb:Attributes），批次與邊只在 ROAST#／LOT#。
    // Cross-tenant without the tenant role; orders only get line allocations, batches and edges live under ROAST#/LOT#.
    const createRoast = fn('CreateRoast', 'create-roast', 'ordering/src/handlers/create-roast.ts',
      'POST /admin/roasts: roast batch + order-line allocations in one transaction (roastery)', [
        new iam.PolicyStatement({
          sid: 'ReadForAllocation',
          actions: ['dynamodb:GetItem'],
          resources: [tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['PRODUCT#*', 'LOT#*', 'ROAST#*', 'TENANT#*'] } },
        }),
        new iam.PolicyStatement({ sid: 'PutBatchAndEdges', actions: ['dynamodb:PutItem'], resources: [tableArn], conditions: roastOrLotKeys }),
        new iam.PolicyStatement({
          sid: 'AllocateOrderLinesOnly',
          actions: ['dynamodb:UpdateItem'],
          resources: [tableArn],
          conditions: {
            ...tenantKeys,
            'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'items', 'status', 'updated_at', 'synthetic'] },
            StringEqualsIfExists: { 'dynamodb:ReturnValues': ['NONE'] },
          },
        }),
        kmsViaDynamo(['kms:Encrypt', 'kms:GenerateDataKey']),
      ]);
    const updateRoast = fn('UpdateRoast', 'update-roast', 'ordering/src/handlers/update-roast.ts',
      'PATCH /admin/roasts/{id}: SCHEDULED → ROASTED, mints the QR token (roastery)', [
        new iam.PolicyStatement({ sid: 'UpdateRoastBatch', actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'], resources: [tableArn], conditions: roastKeys }),
        kmsViaDynamo(['kms:Encrypt', 'kms:GenerateDataKey']),
      ]);
    const recallRoast = fn('RecallRoast', 'recall-roast', 'ordering/src/handlers/recall-roast.ts',
      'POST /admin/roasts/{id}/recall: recall notice for the public trace page (admin)', [
        new iam.PolicyStatement({ sid: 'RecallRoastBatch', actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'], resources: [tableArn], conditions: roastKeys }),
        kmsViaDynamo(['kms:Encrypt', 'kms:GenerateDataKey']),
      ]);
    const restock = fn('Restock', 'restock', 'ordering/src/handlers/restock.ts',
      'POST /admin/products/{id}/restock: add available stock with an optimistic lock (roastery)', [
        new iam.PolicyStatement({ sid: 'ReadStock', actions: ['dynamodb:GetItem'], resources: [tableArn], conditions: productKeysOnly }),
        new iam.PolicyStatement({
          sid: 'AdjustStockOnly',
          actions: ['dynamodb:UpdateItem'],
          resources: [tableArn],
          conditions: {
            ...productKeysOnly,
            'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'available_kg', 'version', 'updated_at'] },
            StringEqualsIfExists: { 'dynamodb:ReturnValues': ['NONE'] },
          },
        }),
        kmsViaDynamo(['kms:Encrypt', 'kms:GenerateDataKey']),
      ]);
    const trace = fn('Trace', 'trace', 'ordering/src/handlers/trace.ts',
      'GET /admin/trace: lot ↔ roast batch ↔ order (staff and roastery)', [
        new iam.PolicyStatement({
          sid: 'ReadTrace',
          actions: ['dynamodb:GetItem'],
          resources: [tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['LOT#*', 'ROAST#*', 'TENANT#*'] } },
        }),
        new iam.PolicyStatement({ sid: 'QueryEdges', actions: ['dynamodb:Query', 'dynamodb:BatchGetItem'], resources: [tableArn], conditions: roastOrLotKeys }),
      ]);

    // --- 3e) 訂艙（P2b-1，ADR-032 補充 E3／E10）/ Shipment bookings ---
    // 不扮演租戶角色；只在 SHIP#／LOT#／VESSEL#。邊的寫入以 dynamodb:Attributes 限定邊的欄位 → 寫不了 LOT#…/META。
    // Never the tenant role; SHIP#/LOT#/VESSEL# only. Edge writes are pinned to the edge attributes, so a lot's META is safe.
    const shipKeys = { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SHIP#*'] } };
    const createShipment = fn('CreateShipment', 'create-shipment', 'shipment/src/handlers/create-shipment.ts',
      'POST /admin/shipments: booking = shipment META + lot and vessel edges in one transaction (roastery)', [
        new iam.PolicyStatement({
          sid: 'ReadLotAndShipment',
          actions: ['dynamodb:GetItem'],
          resources: [tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['LOT#*', 'SHIP#*'] } },
        }),
        new iam.PolicyStatement({ sid: 'PutShipment', actions: ['dynamodb:PutItem'], resources: [tableArn], conditions: shipKeys }),
        new iam.PolicyStatement({
          sid: 'PutEdgesOnly',
          actions: ['dynamodb:PutItem'],
          resources: [tableArn],
          conditions: {
            'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['LOT#*', 'VESSEL#*'] },
            'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...EDGE_ATTRIBUTES] },
          },
        }),
        kmsViaDynamo(['kms:Encrypt', 'kms:GenerateDataKey']),
      ]);
    const getShipment = fn('GetShipment', 'get-shipment', 'shipment/src/handlers/get-shipment.ts',
      'GET /admin/shipments/{id}: shipment with DCSA transport events and track (staff and roastery)', [
        new iam.PolicyStatement({ sid: 'QueryShipment', actions: ['dynamodb:Query'], resources: [tableArn], conditions: shipKeys }),
      ]);
    const listShipments = fn('ListShipments', 'list-shipments', 'shipment/src/handlers/list-shipments.ts',
      "GET /admin/shipments?lot=: a lot's shipments, newest first (staff and roastery)", [
        new iam.PolicyStatement({
          sid: 'QueryLotEdges',
          actions: ['dynamodb:Query'],
          resources: [tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['LOT#*'] } },
        }),
        new iam.PolicyStatement({ sid: 'BatchGetShipments', actions: ['dynamodb:BatchGetItem'], resources: [tableArn], conditions: shipKeys }),
      ]);

    // --- 3f) 採購 staff API（P2f A2，規格 D3／D4）/ Procurement staff API ---
    // 只讀預先計算的 dashboard.json（ADR-032 D10：查詢時不跑 Athena）；沒有 DynamoDB、沒有任何寫入。
    // Reads only the pre-computed dashboard.json (no Athena on the request path); no DynamoDB, no writes.
    const lakePrefix = LakeStack.parameterPrefix(envName);
    const lakeBucketName = param(`${lakePrefix}/bucket-name`);
    const lakeBucketArn = param(`${lakePrefix}/bucket-arn`);
    const procFn = (fid: string, name: string, description: string) => {
      const f = new BrewlineFunction(this, fid, {
        envName,
        lambda: props.lambda,
        module: 'procurement',
        name,
        entry: `procurement/src/handlers/${name}-api.ts`,
        description,
        reservedConcurrency: props.lambda.reservedConcurrency.api,
        environment: { LAKE_BUCKET: lakeBucketName, POWERTOOLS_SERVICE_NAME: `procurement-${name}`, POWERTOOLS_TRACER_CAPTURE_RESPONSE: 'false' },
      });
      // 只有這一個鍵；沒有 ListBucket → 檔案不存在時 S3 回 403 而不是 404，所以給一個只限這個鍵的 ListBucket。
      // This one key only. Without ListBucket a missing key is a 403, not a 404 → ListBucket scoped to the key.
      f.role.addToPolicy(new iam.PolicyStatement({ sid: 'ReadDashboard', actions: ['s3:GetObject'], resources: [`${lakeBucketArn}/${SERVING_KEY}`] }));
      f.role.addToPolicy(
        new iam.PolicyStatement({ sid: 'ListDashboardKey', actions: ['s3:ListBucket'], resources: [lakeBucketArn], conditions: { StringEquals: { 's3:prefix': SERVING_KEY } } }),
      );
      f.role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'KmsViaS3',
          actions: ['kms:Decrypt'],
          resources: [keyArn],
          conditions: { StringEquals: { 'kms:ViaService': `s3.${this.region}.amazonaws.com`, 'kms:EncryptionContext:aws:s3:arn': lakeBucketArn } },
        }),
      );
      return f;
    };
    const procurementDashboard = procFn('ProcurementDashboard', 'dashboard', 'GET /admin/procurement/dashboard: pre-computed procurement dashboard (staff)');
    const landedCost = procFn('LandedCost', 'landed-cost', 'POST /admin/procurement/landed-cost: landed-cost estimate, fixed-point (staff)');

    // --- 4) HTTP API ---
    this.httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: `brewline-${envName}-api`,
      description: 'BrewLine ordering API (catalog + orders)',
      createDefaultStage: false,
      // A1 沒有前端 → 不開 CORS；之後經 CloudFront 同網域也不需要 / No CORS in A1.
    });

    const accessLogs = new logs.LogGroup(this, 'AccessLogs', {
      logGroupName: `/aws/apigateway/brewline-${envName}-api`,
      retention: props.lambda.logRetentionDays as logs.RetentionDays,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const stage = new apigwv2.HttpStage(this, 'DefaultStage', {
      httpApi: this.httpApi,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: props.api.throttleRateLimit, burstLimit: props.api.throttleBurstLimit },
      accessLogSettings: {
        destination: new apigwv2.LogGroupLogDestination(accessLogs),
        // 不記錄 token 或 query string（可能含個資）/ Never log tokens or query strings.
        format: AccessLogFormat.custom(
          JSON.stringify({
            requestId: '$context.requestId',
            time: '$context.requestTime',
            ip: '$context.identity.sourceIp',
            method: '$context.httpMethod',
            route: '$context.routeKey',
            status: '$context.status',
            latencyMs: '$context.responseLatency',
            integrationStatus: '$context.integrationStatus',
            authError: '$context.authorizer.error',
            sub: '$context.authorizer.claims.sub',
          }),
        ),
      },
    });

    // access token 帶 client_id（不是 aud）；JWT authorizer 比對 aud 或 client_id 是否在清單內。
    // Access tokens carry client_id (not aud); the authorizer accepts either claim from this list.
    const authorizer = new HttpJwtAuthorizer('CognitoJwt', issuer, {
      authorizerName: 'cognito-jwt',
      jwtAudience: [webClientId, simulatorClientId, ...(smokeClientId ? [smokeClientId] : [])],
      identitySource: ['$request.header.Authorization'],
    });

    // 多個 scope = 任一即可（S2：staff 或烘焙廠）/ Several scopes mean any of them (S2: staff or roastery).
    const staffOrRoastery = [SCOPES.admin, SCOPES.roastery];
    const routes: Array<[apigwv2.HttpMethod, string, BrewlineFunction, string | string[]]> = [
      [apigwv2.HttpMethod.GET, '/products', listProducts, SCOPES.catalogRead],
      [apigwv2.HttpMethod.GET, '/products/{id}', getProduct, SCOPES.catalogRead],
      [apigwv2.HttpMethod.GET, '/admin/products/{id}/stock', getStock, staffOrRoastery],
      [apigwv2.HttpMethod.POST, '/orders', createOrder, SCOPES.ordersWrite],
      [apigwv2.HttpMethod.GET, '/orders', listOrders, SCOPES.ordersRead],
      [apigwv2.HttpMethod.GET, '/orders/{id}', getOrder, SCOPES.ordersRead],
      [apigwv2.HttpMethod.GET, '/tenant/contact', getContact, SCOPES.profileRead],
      [apigwv2.HttpMethod.PUT, '/tenant/contact', putContact, SCOPES.profileWrite],
      [apigwv2.HttpMethod.POST, '/replenishments', replenishment.createFn, SCOPES.ordersWrite],
      [apigwv2.HttpMethod.GET, '/replenishments', replenishment.listFn, SCOPES.ordersRead],
      [apigwv2.HttpMethod.DELETE, '/replenishments/{id}', replenishment.deleteFn, SCOPES.ordersWrite],
      [apigwv2.HttpMethod.GET, '/admin/orders', adminList, staffOrRoastery],
      [apigwv2.HttpMethod.GET, '/admin/tenants/{tenantId}/orders/{orderId}', adminGet, staffOrRoastery],
      [apigwv2.HttpMethod.PATCH, '/admin/tenants/{tenantId}/orders/{orderId}', adminUpdate, staffOrRoastery],
      [apigwv2.HttpMethod.POST, '/admin/roasts', createRoast, SCOPES.roastery],
      [apigwv2.HttpMethod.PATCH, '/admin/roasts/{id}', updateRoast, SCOPES.roastery],
      // 召回只有 staff / Recall is staff-only.
      [apigwv2.HttpMethod.POST, '/admin/roasts/{id}/recall', recallRoast, SCOPES.admin],
      [apigwv2.HttpMethod.POST, '/admin/products/{id}/restock', restock, SCOPES.roastery],
      [apigwv2.HttpMethod.GET, '/admin/trace', trace, staffOrRoastery],
      // P2b-1：訂艙由烘焙廠（模擬烘焙廠）建立；查詢 staff 或烘焙廠 / Bookings by the roastery; reads by staff or roastery.
      [apigwv2.HttpMethod.POST, '/admin/shipments', createShipment, SCOPES.roastery],
      [apigwv2.HttpMethod.GET, '/admin/shipments', listShipments, staffOrRoastery],
      [apigwv2.HttpMethod.GET, '/admin/shipments/{id}', getShipment, staffOrRoastery],
      // P2f A2：採購是內部判斷 → 只有 staff（烘焙廠不行）/ Procurement is an internal decision: staff only.
      [apigwv2.HttpMethod.GET, '/admin/procurement/dashboard', procurementDashboard, SCOPES.admin],
      [apigwv2.HttpMethod.POST, '/admin/procurement/landed-cost', landedCost, SCOPES.admin],
    ];
    const routeConstructs: Construct[] = [];
    for (const [method, routePath, f, scope] of routes) {
      routeConstructs.push(
        ...this.httpApi.addRoutes({
          path: routePath,
          methods: [method],
          integration: new HttpLambdaIntegration(`${f.node.id}Integration`, f.function),
          authorizer,
          authorizationScopes: Array.isArray(scope) ? scope : [scope],
        }),
      );
    }

    // POST /orders 的路由限流（比 stage 預設更嚴；A2 決策 D3）。route key 必須已存在 → stage 依賴路由。
    // Route-level throttle for POST /orders (stricter than the stage default). The route must exist first.
    const cfnStage = stage.node.defaultChild as apigwv2.CfnStage;
    // RouteSettings 是 Json 型別：CDK 不會轉換鍵名 → 必須直接用 CloudFormation 的 PascalCase。
    // RouteSettings is typed as Json, so CDK passes keys through as-is: use CloudFormation's PascalCase.
    cfnStage.routeSettings = {
      'POST /orders': {
        ThrottlingRateLimit: props.api.orderThrottleRateLimit,
        ThrottlingBurstLimit: props.api.orderThrottleBurstLimit,
      },
    };
    stage.node.addDependency(...routeConstructs);

    // --- 5) 商品目錄種子 / Catalog seed ---
    const seedFn = new BrewlineFunction(this, 'SeedCatalog', {
      envName,
      lambda: props.lambda,
      module: 'ordering',
      name: 'seed-catalog',
      entry: 'ordering/src/custom-resources/seed-catalog.ts',
      description: 'Deploy-time catalog seed: upsert META, create STOCK only if absent',
      reservedConcurrency: props.lambda.reservedConcurrency.customResource,
      timeout: Duration.seconds(60),
      environment: { POWERTOOLS_SERVICE_NAME: 'ordering-seed-catalog' },
    });
    seedFn.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PutCatalogItems',
        actions: ['dynamodb:PutItem'],
        resources: [tableArn],
        // S2a：生豆批次 LOT#<id>/META 也由種子寫入 / Green lots are seeded too.
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['PRODUCT#*', 'LOT#*'] } },
      }),
    );
    seedFn.role.addToPolicy(denyScan);
    seedFn.role.addToPolicy(kmsViaDynamo(['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey']));
    const seedFile = Buffer.concat(['products.json', 'lots.json'].map((f) => readFileSync(path.join(SERVICES_ROOT, 'ordering', 'seed', f))));
    const seed = new CustomResource(this, 'CatalogSeed', {
      serviceToken: this.provider('SeedProvider', seedFn).serviceToken,
      resourceType: 'Custom::BrewlineCatalogSeed',
      properties: {
        TableName: tableName,
        // Dev 才寫入隱藏的測試商品 p-9xxx（ADR-025）/ Hidden p-9xxx test products in Dev only.
        IncludeTestProducts: String(props.api.testProducts),
        // 種子檔變更時才觸發 Update / Update only when the seed file changes.
        SeedHash: createHash('sha256')
          .update(seedFile)
          .update(props.api.testProducts ? readFileSync(path.join(SERVICES_ROOT, 'ordering', 'seed', 'test-products.json')) : '')
          .update(props.api.testProducts ? readFileSync(path.join(SERVICES_ROOT, 'ordering', 'seed', 'test-lots.json')) : '')
          .digest('hex'),
      },
    });
    new CfnOutput(this, 'SeededProducts', { value: seed.getAttString('Products') });
    new CfnOutput(this, 'SeededLots', { value: seed.getAttString('Lots') });

    // --- 6) Dev smoke test ---
    if (props.api.smokeTest && smokeClientId) {
      const userPoolArn = param(`${authPrefix}/user-pool-arn`);
      const smokeFn = new BrewlineFunction(this, 'SmokeTest', {
        envName,
        lambda: props.lambda,
        module: 'ordering',
        name: 'smoke-a1',
        entry: 'ordering/src/custom-resources/smoke-test.ts',
        description: 'Dev-only smoke test: throwaway users call the real API on every deploy',
        reservedConcurrency: props.lambda.reservedConcurrency.customResource,
        timeout: Duration.seconds(180),
        environment: { POWERTOOLS_SERVICE_NAME: 'ordering-smoke-a1' },
      });
      smokeFn.role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ManageThrowawayUsers',
          actions: [
            'cognito-idp:AdminCreateUser',
            'cognito-idp:AdminSetUserPassword',
            'cognito-idp:AdminAddUserToGroup',
            'cognito-idp:AdminInitiateAuth',
            'cognito-idp:AdminDeleteUser',
            'cognito-idp:ListUsers',
          ],
          resources: [userPoolArn],
        }),
      );
      // 測試夾具：重設 Dev 測試商品庫存、刪除固定測試租戶的項目（key 完全比對，不能碰其他資料）
      // Fixture: reset the Dev test product's stock and delete the fixed test tenants' items (exact keys only).
      smokeFn.role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ResetTestProductStock',
          actions: ['dynamodb:PutItem'],
          resources: [tableArn],
          conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [`PRODUCT#${SMOKE_ORDER_PRODUCT_ID}`] } },
        }),
      );
      smokeFn.role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'CleanTestTenants',
          actions: ['dynamodb:Query', 'dynamodb:DeleteItem'],
          resources: [tableArn],
          conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': SMOKE_TENANTS.map((t) => `TENANT#${t}`) } },
        }),
      );
      // A4e：確認排程建立／刪除，並清掉中斷留下的測試排程（只限補貨群組）
      // Check replenishment schedules and clean up leftovers (replenish group only).
      const smokeSchedules = `arn:aws:scheduler:${this.region}:${this.account}:schedule/${Replenishment.groupName(envName)}/*`;
      smokeFn.role.addToPolicy(
        new iam.PolicyStatement({ sid: 'CheckReplenishSchedules', actions: ['scheduler:GetSchedule', 'scheduler:DeleteSchedule'], resources: [smokeSchedules] }),
      );
      Validations.of(smokeFn.role).acknowledge({
        id: `AwsSolutions-IAM5[Resource::arn:aws:scheduler:${this.region}:${this.account}:schedule/${Replenishment.groupName(envName)}/*]`,
        reason: 'Smoke test checks and cleans up throwaway replenishment schedules in the replenish group only.',
      });
      // S2a：清掉 smoke 建立的烘焙批次（測試批次 L-9999-002 的邊 → ROAST#<id> 的項目；Dev 才有 smoke test）
      // Clean up smoke roast batches: edges of the test lot lead to the ROAST#<id> items (Dev only).
      smokeFn.role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'CleanSmokeRoasts',
          actions: ['dynamodb:Query', 'dynamodb:DeleteItem'],
          resources: [tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`LOT#${SMOKE_ORDER_LOT_ID}`, 'ROAST#*'] } },
        }),
      );
      // P2b-1：清掉 smoke 建立的貨運（測試批次的邊 → SHIP#<id> 的所有項目＋smoke 船的邊；船 ID 只限 SIMV-98／99）
      // Clean up smoke shipments: test-lot edges → SHIP#<id> items and the smoke vessels' edges (SIMV-98/99 only).
      smokeFn.role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'CleanSmokeShipments',
          actions: ['dynamodb:Query', 'dynamodb:DeleteItem'],
          resources: [tableArn],
          conditions: {
            'ForAllValues:StringLike': {
              'dynamodb:LeadingKeys': [`LOT#${SMOKE_ORDER_LOT_ID}`, 'SHIP#*', ...SMOKE_VESSELS.map((v) => `VESSEL#${v}`)],
            },
          },
        }),
      );
      smokeFn.role.addToPolicy(denyScan);
      smokeFn.role.addToPolicy(kmsViaDynamo(['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey']));
      const smoke = new CustomResource(this, 'SmokeTestRun', {
        serviceToken: this.provider('SmokeProvider', smokeFn).serviceToken,
        resourceType: 'Custom::BrewlineSmokeTest',
        properties: {
          ApiUrl: this.httpApi.apiEndpoint,
          UserPoolId: param(`${authPrefix}/user-pool-id`),
          ClientId: smokeClientId,
          SimulatorClientId: simulatorClientId,
          ProductId: SMOKE_PRODUCT_ID,
          OrderProductId: SMOKE_ORDER_PRODUCT_ID,
          OrderLotId: SMOKE_ORDER_LOT_ID,
          ScheduleGroup: Replenishment.groupName(envName),
          TableName: tableName,
          Commit: props.commitSha, // 每次部署都不同 → 每次都執行 / changes every deploy → always runs
        },
      });
      // 路由、stage、種子都就緒後才測 / Run only after routes, stage and seed exist.
      smoke.node.addDependency(stage, seed, ...routeConstructs, replenishment);
      new CfnOutput(this, 'SmokeTestSummary', { value: smoke.getAttString('Summary') });
    }

    // --- 6b) 未確認訂單的逾時取消（A3d，ADR-028）/ Unconfirmed-order timeout ---
    this.orderTimeout = new OrderTimeoutWorkflow(this, 'OrderTimeout', {
      envName,
      lambda: props.lambda,
      tableName,
      tableArn,
      keyArn,
      gsi1Name: DataStack.GSI1.indexName,
      busName: param(`${EventsStack.parameterPrefix(envName)}/bus-name`),
      timeoutSeconds: props.api.orderTimeoutSeconds,
    });
    // smoke test 下的單要能啟動工作流 → 先建好規則與狀態機 / Smoke-test orders must reach the workflow.
    this.node.tryFindChild('SmokeTestRun')?.node.addDependency(this.orderTimeout);
    // --- 6c) 可觀測性（P3b，P3 決定 4、PR3 決定 2／3＝A）/ Observability ---
    // 5xx：Dev、Prod 過去 14 天皆 0（2026-12-21 實測）→ 任何一次 5xx 都通知。只用 ApiId 維度（stage 指標預設送出，
    // 不開 detailed metrics）；夜間沒有請求時沒有資料點 → notBreaching。
    // 5xx was 0 for 14 days in both envs, so any 5xx notifies. ApiId only; no data at night → not breaching.
    new cloudwatch.Alarm(this, 'Api5xxAlarm', {
      alarmName: `brewline-${envName}-api-5xx`,
      alarmDescription: 'HTTP API returned 5xx (includes Lambda 503 busy and timeouts). Runbook RB-OPS-01.',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ApiGateway',
        metricName: '5xx',
        dimensionsMap: { ApiId: this.httpApi.apiId },
        statistic: 'Sum',
        period: Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    // 儀表板放在 api stack：需要 API ID；其他資源以固定名稱引用（ops stack 部署在 api 之前，拿不到 API ID）。
    // The dashboard lives here because it needs the API ID; everything else is referenced by name.
    new OverviewDashboard(this, 'Overview', { envName, apiId: this.httpApi.apiId });
    notifyAlarms(this, envName); // A4b：工作流告警接上維運主題 / workflow alarms → ops topic
    new CfnOutput(this, 'OrderLifecycleStateMachineArn', { value: this.orderTimeout.stateMachine.stateMachineArn });
    new CfnOutput(this, 'OrderTimeoutDlqUrl', { value: this.orderTimeout.dlq.queueUrl });
    new CfnOutput(this, 'ReplenishDlqUrl', { value: replenishment.dlq.queueUrl });
    new CfnOutput(this, 'ReplenishFunctionName', { value: replenishment.runFunction.function.functionName });

    // --- 7) Dev 訂單測試（手動觸發，A2b-2）/ Dev order tests (manual) ---
    if (props.api.orderTests) {
      if (!props.api.testProducts) throw new Error('api.orderTests requires api.testProducts');
      // 角色名稱符合 brewline-<env>-orders-* → 可以扮演租戶角色（真實憑證的 IAM 探測需要）
      // The role name matches brewline-<env>-orders-*, so it can assume the tenant role for the IAM probe.
      const testFn = new BrewlineFunction(this, 'OrderTests', {
        envName,
        lambda: props.lambda,
        module: 'ordering',
        name: 'order-tests',
        entry: 'ordering/src/order-tests/run.ts',
        description: 'Dev-only, manual: idempotency storm, stock race (no overselling), IAM probe with tenant credentials',
        reservedConcurrency: 1,
        memorySize: 512,
        timeout: Duration.minutes(2),
        roleName: `${TenantAccessRole.callerRolePrefix(envName)}tests`,
        environment: {
          TABLE_NAME: tableName,
          TENANT_ROLE_ARN: this.tenantAccess.role.roleArn,
          POWERTOOLS_SERVICE_NAME: 'ordering-order-tests',
          ORDER_TIMEOUT_SECONDS: String(props.api.orderTimeoutSeconds),
          // KMS 探測（A4c）只用租戶憑證；函數角色本身不能直接用金鑰 / KMS probes use tenant credentials only.
          KMS_KEY_ARN: keyArn,
          // A4e replenish-check：發布 ReplenishmentFailed 讓通知函數寄信 / Publishes ReplenishmentFailed for the e-mail test.
          BUS_NAME: param(`${EventsStack.parameterPrefix(envName)}/bus-name`),
        },
      });
      testFn.role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'PublishReplenishmentFailed',
          actions: ['events:PutEvents'],
          resources: [param(`${EventsStack.parameterPrefix(envName)}/bus-arn`)],
          conditions: { StringEquals: { 'events:source': 'brewline.ordering', 'events:detail-type': 'ReplenishmentFailed' } },
        }),
      );
      this.tenantAccess.grantAssume(testFn.role);
      // 夾具權限：只限測試商品 p-9001 與兩個固定測試租戶（完全比對）
      // Fixture permissions: the p-9001 test product and two fixed test tenants only (exact keys).
      testFn.role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ResetRaceProduct',
          actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem'],
          resources: [tableArn],
          conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [`PRODUCT#${ORDER_TEST_PRODUCT_ID}`] } },
        }),
      );
      testFn.role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'CleanTestTenants',
          // GetItem／UpdateItem：逾時測試以 staff 邏輯確認測試訂單（A3d）/ The timeout test confirms a test order.
          actions: ['dynamodb:Query', 'dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem'],
          resources: [tableArn],
          conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ORDER_TEST_TENANTS.map((t) => `TENANT#${t}`) } },
        }),
      );
      testFn.role.addToPolicy(denyScan);
      testFn.role.addToPolicy(kmsViaDynamo(['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey']));
      new CfnOutput(this, 'OrderTestsFunctionName', { value: testFn.function.functionName });
    }

    new CfnOutput(this, 'ApiUrl', { value: this.httpApi.apiEndpoint });
    // 模擬器以 SSM 取得 API 位址（ADR-030；不用 CloudFormation Export）/ The simulator reads the API URL from SSM.
    new ssm.StringParameter(this, 'ApiEndpointParam', {
      parameterName: `${ApiStack.parameterPrefix(envName)}/endpoint`,
      stringValue: this.httpApi.apiEndpoint,
      tier: ssm.ParameterTier.STANDARD,
      description: `BrewLine ${envName} ordering API endpoint`,
    });
    new CfnOutput(this, 'TenantAccessRoleArn', { value: this.tenantAccess.role.roleArn });
    new CfnOutput(this, 'ApiId', { value: this.httpApi.apiId });
    new CfnOutput(this, 'FunctionNames', {
      value: [listProducts, getProduct, getStock, createOrder, listOrders, getOrder, getContact, putContact,
        replenishment.createFn, replenishment.listFn, replenishment.deleteFn, adminList, adminGet, adminUpdate,
        createRoast, updateRoast, recallRoast, restock, trace, createShipment, getShipment, listShipments,
        procurementDashboard, landedCost]
        .map((f) => f.function.functionName)
        .join(','),
    });
  }

  /**
   * CDK Provider framework（處理 CloudFormation 回應、逾時與重試）。框架函數由 CDK 產生，
   * 我們提供自己的角色（日誌權限限定 log group，不用 AWS 託管政策）並明確豁免 Lambda 標準檢查。
   * CDK Provider framework (handles CloudFormation responses, timeouts and retries). We supply its role
   * (log permissions scoped to its log group, no AWS managed policy) and exempt it from the Lambda standard.
   */
  private provider(pid: string, onEvent: BrewlineFunction): cr.Provider {
    const logGroup = new logs.LogGroup(this, `${pid}Logs`, {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, `${pid}Role`, {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `CDK provider framework role for ${onEvent.function.node.path}`,
    });
    role.addToPolicy(
      new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn] }),
    );
    const provider = new cr.Provider(this, pid, {
      onEventHandler: onEvent.function,
      frameworkOnEventRole: role,
      logGroup,
    });
    // 框架函數的 runtime 由 CDK 決定 / CDK chooses the framework function's runtime.
    Validations.of(provider).acknowledge(LATEST_RUNTIME_ACK);
    LambdaGuardrailsChecker.exempt(
      provider,
      'CDK provider framework function: runtime/architecture are chosen by CDK; it runs only during deployments.',
    );
    Validations.of(role).acknowledge({
      id: `AwsSolutions-IAM5[Resource::<${Stack.of(this).getLogicalId(onEvent.function.node.defaultChild as never)}.Arn>:*]`,
      reason: 'grantInvoke adds "<function ARN>:*" so the framework can invoke any version/alias of its own handler only.',
    });
    return provider;
  }
}
