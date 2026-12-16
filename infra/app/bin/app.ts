#!/usr/bin/env node
import { App, Tags, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { applyStandardTags, RequiredTagsChecker } from '../lib/aspects/required-tags';
import { ApiGuardrailsChecker } from '../lib/aspects/api-guardrails';
import { DataProtectionChecker } from '../lib/aspects/data-protection';
import { LambdaGuardrailsChecker } from '../lib/aspects/lambda-guardrails';
import { EDGE_REGION, resolveEnv } from '../lib/config';
import { ApiStack } from '../lib/stacks/api-stack';
import { AuthStack } from '../lib/stacks/auth-stack';
import { DataStack } from '../lib/stacks/data-stack';
import { TraceStack } from '../lib/stacks/trace-stack';
import { EdgeStack } from '../lib/stacks/edge-stack';
import { EventsStack } from '../lib/stacks/events-stack';
import { LakeStack } from '../lib/stacks/lake-stack';
import { NotifyStack } from '../lib/stacks/notify-stack';
import { ShipmentStack } from '../lib/stacks/shipment-stack';
import { SimulatorStack } from '../lib/stacks/simulator-stack';
import { OpsStack } from '../lib/stacks/ops-stack';
import { PipelineCheckStack } from '../lib/stacks/pipeline-check-stack';
import { ProcurementStack } from '../lib/stacks/procurement-stack';

const app = new App();

// 一律明確指定環境：cdk synth -c env=dev|prod
// Environment must always be explicit.
const env = resolveEnv(app.node.tryGetContext('env'));
const commitSha: string = app.node.tryGetContext('commit') ?? 'local';

new PipelineCheckStack(app, `brewline-${env.name}-pipeline-check`, {
  envName: env.name,
  commitSha,
  env: { account: env.account, region: env.region },
  description: 'BrewLine pipeline check (P1 CI/CD skeleton)',
  terminationProtection: env.name === 'prod',
});

// 共用資料基礎：KMS CMK + DynamoDB 單表（ADR-018）/ Shared data foundation.
const dataStack = new DataStack(app, `brewline-${env.name}-data`, {
  envName: env.name,
  data: env.data,
  env: { account: env.account, region: env.region },
  description: 'BrewLine shared data layer: KMS CMK + DynamoDB single table',
  terminationProtection: env.name === 'prod',
});
Tags.of(dataStack).add('module', 'core', { priority: 200 });

// 身分層：Cognito（Essentials）＋ pre token V2（ADR-022）/ Identity layer.
// 有狀態（使用者帳號）→ Prod 終止保護 / Stateful (user accounts) → termination protection in Prod.
const authStack = new AuthStack(app, `brewline-${env.name}-auth`, {
  envName: env.name,
  auth: env.auth,
  lambda: env.lambda,
  env: { account: env.account, region: env.region },
  description: 'BrewLine identity layer: Cognito user pool (Essentials) + pre token generation V2',
  terminationProtection: env.name === 'prod',
});
Tags.of(authStack).add('module', 'identity', { priority: 200 });

// 維運通知（A4b，ADR-029）：CMK 加密的 SNS 主題；告警與 StockLow 由其他 stack 接上 / Ops alerts topic.
const opsStack = new OpsStack(app, `brewline-${env.name}-ops`, {
  envName: env.name,
  env: { account: env.account, region: env.region },
  description: 'BrewLine ops notifications: KMS-encrypted SNS topic for alarms and StockLow',
  terminationProtection: env.name === 'prod',
});
opsStack.addStackDependency(dataStack, 'reads /brewline/<env>/data/kms-key-arn from SSM');
Tags.of(opsStack).add('module', 'ops', { priority: 200 });

// 事件層（A3b，ADR-026）：bus、Streams → EventBridge、稽核 log、DLQ、告警 / Event layer.
const eventsStack = new EventsStack(app, `brewline-${env.name}-events`, {
  envName: env.name,
  lambda: env.lambda,
  allowTestPublisher: env.api.orderTests,
  env: { account: env.account, region: env.region },
  description: 'BrewLine event layer: EventBridge bus, Streams publisher, audit log, DLQs, alarms',
  terminationProtection: env.name === 'prod',
});
eventsStack.addStackDependency(dataStack, 'reads /brewline/<env>/data/* (stream ARN, key ARN) from SSM');
eventsStack.addStackDependency(opsStack, 'alarms and the StockLow rule publish to the ops topic (SSM)');
Tags.of(eventsStack).add('module', 'events', { priority: 200 });

// 訂貨 API（A1：商品唯讀）：HTTP API + JWT scope 授權（ADR-020、ADR-021）/ Ordering API.
// 無狀態 → 不開終止保護也可重建；仍在 Prod 開啟以防誤刪 / Stateless, but protected in Prod anyway.
// 依賴關係只用來排定部署順序（值經 SSM 傳遞，不產生 Export）/ Ordering only; values flow through SSM.
const apiStack = new ApiStack(app, `brewline-${env.name}-api`, {
  envName: env.name,
  api: env.api,
  lambda: env.lambda,
  commitSha,
  env: { account: env.account, region: env.region },
  description: 'BrewLine ordering API (A1): HTTP API, Cognito JWT scopes, read-only catalog',
  terminationProtection: env.name === 'prod',
});
apiStack.addStackDependency(dataStack, 'reads /brewline/<env>/data/* from SSM');
apiStack.addStackDependency(authStack, 'reads /brewline/<env>/auth/* from SSM');
// 先有事件層，Dev smoke test 下的單才會產生事件（驗證 OrderCreated 用）/ So smoke-test orders produce events.
apiStack.addStackDependency(opsStack, 'workflow alarms publish to the ops topic (SSM)');
apiStack.addStackDependency(eventsStack, 'smoke-test orders must flow through the stream publisher');
Tags.of(apiStack).add('module', 'ordering', { priority: 200 });

// 訂單通知信（A4d，ADR-029）：SES 網域身分（DKIM、MAIL FROM、DMARC）＋ 通知函數 / Order e-mail.
// 需要租戶角色（api stack）與 bus（events stack）→ 最後部署 / Needs the tenant role and the bus, so it goes last.
const notifyStack = new NotifyStack(app, `brewline-${env.name}-notify`, {
  envName: env.name,
  lambda: env.lambda,
  mail: env.mail,
  env: { account: env.account, region: env.region },
  description: 'BrewLine order e-mail: SES domain identity (DKIM, MAIL FROM, DMARC) and the notifier',
  terminationProtection: env.name === 'prod',
});
notifyStack.addStackDependency(dataStack, 'reads /brewline/<env>/data/* from SSM');
notifyStack.addStackDependency(opsStack, 'SES events and alarms publish to the ops topic');
notifyStack.addStackDependency(eventsStack, 'rules on the brewline-<env> bus');
notifyStack.addStackDependency(apiStack, 'the notifier assumes the tenant access role created by the api stack');
Tags.of(notifyStack).add('module', 'notifications', { priority: 200 });

// 模擬器（docs/07、ADR-030）：需要 auth（client、pool）與 api（endpoint）→ 在它們之後 / Simulator.
const simulatorStack = new SimulatorStack(app, `brewline-${env.name}-simulator`, {
  envName: env.name,
  lambda: env.lambda,
  simulator: env.simulator,
  commitSha,
  env: { account: env.account, region: env.region },
  description: 'BrewLine simulator (ADR-030): simulated cafe accounts, kill switch, hourly schedule',
  terminationProtection: env.name === 'prod',
});
simulatorStack.addStackDependency(dataStack, 'CMK for the credentials SecureString (SSM)');
simulatorStack.addStackDependency(authStack, 'user pool and simulator client (SSM)');
simulatorStack.addStackDependency(opsStack, 'alarms publish to the ops topic (SSM)');
simulatorStack.addStackDependency(apiStack, 'API endpoint (SSM)');
Tags.of(simulatorStack).add('module', 'simulator', { priority: 200 });

// 全 app 共用標籤；module 之後由各 stack 覆寫。
// App-wide tags; individual stacks override "module" later.
applyStandardTags(app, { env: env.name, module: 'platform' });
RequiredTagsChecker.attach(app);

// cdk-nag 的 DDB3 只檢查 CfnTable，不檢查 TableV2 產生的 CfnGlobalTable，由自訂檢查補上。
// cdk-nag DDB3 only inspects CfnTable, not the CfnGlobalTable that TableV2 emits; close the gap here.
DataProtectionChecker.attach(app, { requireDeletionProtection: env.name === 'prod' });

// Lambda 標準：Node 24、arm64、X-Ray、保留併發、log 保留期（ADR-023、COST-004、COST-007）。
// Lambda standard: Node 24, arm64, X-Ray, reserved concurrency, log retention.
LambdaGuardrailsChecker.attach(app);

// HTTP API：每條路由 JWT + scope；每個 stage access log + 限流（ADR-020、ADR-021）。
// HTTP API: JWT + scope on every route; access logs + throttling on every stage.
ApiGuardrailsChecker.attach(app);

// cdk-nag v3 以 CDK 原生 Policy Validation 外掛執行；違規會讓 synth 失敗（CI 因此擋下 PR）。
// cdk-nag v3 runs as a native CDK policy-validation plugin; violations fail synth and block the PR.
// 刻意例外請用 Validations.of(construct).acknowledge({ id, reason })，並在 PR 說明原因。
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));

// 溯源公開頁的 us-east-1 資源（S2b，ADR-031 D4）：ACM 憑證＋CLOUDFRONT web ACL。
// 不依賴其他 stack；ARN 由 config `trace.edge` 交給 S2c 的台北 stack（兩階段）。
// us-east-1 resources for the public trace page; ARNs reach the Taipei stack through config (two phases).
const edgeStack = new EdgeStack(app, `brewline-${env.name}-edge`, {
  envName: env.name,
  trace: env.trace,
  env: { account: env.account, region: EDGE_REGION },
  description: 'BrewLine edge (us-east-1): ACM certificate and CloudFront web ACL for the public trace page',
  terminationProtection: env.name === 'prod',
});
Tags.of(edgeStack).add('module', 'traceability', { priority: 200 });

// 公開溯源頁（S2c，ADR-031 D2–D4）：需要 edge 的 ARN（config `trace.edge`）、資料表與 bus → 在 events 之後。
// Public trace page: needs the edge ARNs from config, the table and the bus.
if (env.trace.edge) {
  const traceStack = new TraceStack(app, `brewline-${env.name}-trace`, {
    envName: env.name,
    lambda: env.lambda,
    trace: env.trace,
    env: { account: env.account, region: env.region },
    description: 'BrewLine public trace page (ADR-031): S3 projections, CloudFront Free plan, DNS',
    terminationProtection: env.name === 'prod',
  });
  traceStack.addStackDependency(dataStack, 'reads /brewline/<env>/data/* from SSM');
  traceStack.addStackDependency(opsStack, 'alarms publish to the ops topic');
  traceStack.addStackDependency(eventsStack, 'rule on the brewline-<env> bus; roast events from the stream publisher');
  traceStack.addStackDependency(edgeStack, 'certificate and web ACL (ARNs via config)');
  Tags.of(traceStack).add('module', 'traceability', { priority: 200 });
}

// 資料湖基礎（P2a，ADR-032）：lake／Athena 結果 bucket、Glue DB×3、workgroup、lake-dlq＋告警。沒有 Lambda。
// 不被既有 stack 依賴 → 部署清單最後 / Nothing depends on it, so it is deployed last.
// Data lake foundation (P2a): buckets, Glue databases, workgroup, DLQ + alarm. No Lambda.
const lakeStack = new LakeStack(app, `brewline-${env.name}-lake`, {
  envName: env.name,
  lake: env.lake,
  env: { account: env.account, region: env.region },
  description: 'BrewLine data lake foundation (P2a, ADR-032): S3 lake + Athena results, Glue databases, workgroup, DLQ',
  terminationProtection: env.name === 'prod',
});
lakeStack.addStackDependency(dataStack, 'CMK ARN for SSE-KMS (SSM)');
lakeStack.addStackDependency(opsStack, 'DLQ alarm publishes to the ops topic (SSM)');
lakeStack.addStackDependency(eventsStack, 'order-events rule on the brewline-<env> bus (SSM bus name, P2a-2)');
Tags.of(lakeStack).add('module', 'data-lake', { priority: 200 });
// P2f A2（規格 D3）：採購 staff API（api stack）讀 lake 的 dashboard.json → lake 先部署；lake 只依賴 data／ops／events，不會循環。
// The procurement staff API reads dashboard.json from the lake bucket, so the lake deploys first (no cycle).
apiStack.addStackDependency(lakeStack, 'procurement staff API reads analytics/serving/procurement/dashboard.json (SSM lake bucket, P2f)');
// P2b-2：模擬器把位置檔寫進 lake（SSM bucket 名稱／ARN）→ lake 要先部署 / The simulator writes position files to the lake.
simulatorStack.addStackDependency(lakeStack, 'writes raw/positions/source=sim/ to the lake bucket (SSM, P2b-2)');

// 海運追蹤（P2b-2，ADR-032）：偵測函數、預設 bus 規則、shipment-dlq＋告警、Glue 表 positions。
// Shipment tracking: detector, default-bus rule, DLQ + alarm, the positions Glue table.
const shipmentStack = new ShipmentStack(app, `brewline-${env.name}-shipment`, {
  envName: env.name,
  lambda: env.lambda,
  env: { account: env.account, region: env.region },
  description: 'BrewLine shipment tracking (P2b/P2d, ADR-032): voyage detector, IFTSTA parser, rules, shipment DLQ, positions table',
  terminationProtection: env.name === 'prod',
});
shipmentStack.addStackDependency(dataStack, 'table and CMK (SSM)');
shipmentStack.addStackDependency(opsStack, 'DLQ alarm publishes to the ops topic (SSM)');
shipmentStack.addStackDependency(lakeStack, 'lake bucket with EventBridge notifications and the brewline_raw database (SSM)');
shipmentStack.addStackDependency(eventsStack, 'EdiParseFailed rule on the brewline-<env> bus (SSM bus ARN, P2d)');
Tags.of(shipmentStack).add('module', 'shipment', { priority: 200 });

// 採購分析（P2e，ADR-032 D3／D8）：擷取函數、排程、curate 狀態機（SQL DQ＋UNLOAD）、procurement-dlq＋告警、Glue 表。
// 需要 lake（bucket、workgroup、Glue DB）與 events（bus；白名單已含本 stack 的兩個角色）→ 部署清單最後。
// Procurement analytics: ingest, schedules, curate state machine, DLQ + alarm, Glue tables. Deployed last.
const procurementStack = new ProcurementStack(app, `brewline-${env.name}-procurement`, {
  envName: env.name,
  lambda: env.lambda,
  procurement: env.procurement,
  env: { account: env.account, region: env.region },
  description: 'BrewLine procurement analytics (P2e, ADR-032): ingestion, curate workflow (SQL DQ + Athena UNLOAD), DLQ, Glue tables',
  terminationProtection: env.name === 'prod',
});
procurementStack.addStackDependency(dataStack, 'CMK ARN (SSM)');
procurementStack.addStackDependency(opsStack, 'DLQ alarm and data-quality rules publish to the ops topic (SSM)');
procurementStack.addStackDependency(eventsStack, 'bus ARN/name (SSM); the bus allow-list must already include the procurement roles');
procurementStack.addStackDependency(lakeStack, 'lake bucket with EventBridge notifications, workgroup, Glue databases (SSM)');
Tags.of(procurementStack).add('module', 'procurement', { priority: 200 });
