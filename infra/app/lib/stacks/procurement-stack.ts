import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Validations } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { ANALYTICS_DATABASE, CURATED_DATABASE, DATA_EVENT_SOURCE, PROCUREMENT_EVENT_SOURCE, RAW_DATABASE, SOURCE_IDS, SourceId } from '../../../../services/procurement/src/model';
import { SOURCES } from '../../../../services/procurement/src/sources';
import { BUCKET_MARKER, DQ_COLUMNS, DT_MARKER, curateSql } from '../../../../services/procurement/src/sql';
import { NORMALS_PREFIX, NORMALS_TABLE, SERVING_KEY } from '../../../../services/procurement/src/dashboard/model';
import { BASELINE_PREFIX, BASELINE_RAW_TABLE } from '../../../../services/procurement/src/sources/open-meteo-baseline';
import { OPEN_METEO_ATTRIBUTION, OPEN_METEO_BASE, OPEN_METEO_LICENSE, OPEN_METEO_SOURCE_ID } from '../../../../services/procurement/src/sources/open-meteo';
import { META_ATTRIBUTES } from '../../../../services/procurement/src/dashboard/aging-repo';
import { EDGE_ATTRIBUTES } from '../../../../services/shipment/src/edge-attributes';
import { EnvName, LambdaSettings, ProcurementSettings } from '../config';
import { BrewlineFunction } from '../constructs/brewline-function';
import { CurateWorkflow } from '../constructs/curate-workflow';
import { DataStack } from './data-stack';
import { EventsStack } from './events-stack';
import { LakeStack } from './lake-stack';
import { OpsStack, notifyAlarms } from './ops-stack';

export interface ProcurementStackProps extends StackProps {
  readonly envName: EnvName;
  readonly lambda: LambdaSettings;
  readonly procurement: ProcurementSettings;
}

/** raw／curated 表的 projection 起點（P2e 開始寫入的日期）/ Projection start: the day P2e started writing. */
export const PROCUREMENT_PROJECTION_START = '2026-12-14';
export const PROCUREMENT_SCHEDULE_TIMEZONE = 'Asia/Taipei';

/**
 * 每個來源的排程（規格 §4.1，Asia/Taipei；避開模擬器的 :05／:20／:50）。
 * Per-source schedules (Asia/Taipei; away from the simulator's minutes).
 */
export const SOURCE_SCHEDULES: Record<SourceId, string> = {
  // 央行 16:00–17:00 公布 / CBC publishes 16:00–17:00.
  'cbc-fx': 'cron(35 17 ? * MON-FRI *)',
  // ERA5 延遲 5–6 天，時間不重要（A2）/ ERA5 lags 5–6 days; the hour does not matter.
  'open-meteo': 'cron(35 10 * * ? *)',
  // 每月資料、每週一取一次，7 天內會取到 IMF 的更新（A3）/ Monthly data, fetched every Monday.
  'imf-pcps': 'cron(35 10 ? * MON *)',
};
export const FRESHNESS_SCHEDULE = 'cron(45 11 * * ? *)';
/**
 * 儀表板預先計算（P2f D1）：央行 17:35 擷取＋curate 約 2 分鐘 → 18:10 一定是當天的快照；避開模擬器的 :05／:20／:50。
 * Dashboard pre-computation: after the 17:35 CBC ingest and its curate run; away from the simulator's minutes.
 */
export const DASHBOARD_SCHEDULE = 'cron(10 18 * * ? *)';


/**
 * 採購分析（P2e，docs/05、ADR-032 D3／D4／D7／D8；規格 2026-12-13）：
 * Procurement analytics:
 *
 * | 資源 | 說明 |
 * |---|---|
 * | 擷取函數 `brewline-<env>-procurement-ingest`（角色名稱固定，在 bus 白名單） | `{source}` 取得來源 → raw JSONL；格式錯誤 → quarantine＋`DataQualityFailed`；`{check:"freshness"}` → `DataStale` |
 * | 排程群組 `brewline-<env>-procurement`：每個來源一個＋新鮮度 | 非同步失敗 → `procurement-dlq` |
 * | 規則（**預設 bus**）`brewline-<env>-procurement-raw` | `aws.s3` `Object Created`、lake、只比對採購來源的 raw 前綴 → curate 狀態機 |
 * | 狀態機 `brewline-<env>-procurement-curate`（`CurateWorkflow`） | SQL DQ → UNLOAD Parquet 快照；失敗 → quarantine＋`DataQualityFailed`；錯誤 → DLQ |
 * | 規則（brewline bus）`…-data-quality-failed`、`…-data-stale` | → `ops-alerts`（每次都通知，不受告警狀態影響）；DLQ＝`procurement-dlq` |
 * | `procurement-dlq`＋告警 | 每環境第 13 個告警（ADR-030 D9 修訂：當時每環境 ≤ 13；P3b 起 ≤ 14）|
 * | Glue 表（raw、curated）| partition projection，CDK 定義（D4）；table properties 記錄出處（docs/12 §5）|
 * | 預先計算函數 `brewline-<env>-procurement-analytics`＋每日 18:10 排程（P2f D1） | 最新快照 → `analytics/serving/procurement/dashboard.json`（staff API 只讀這個檔）；失敗 → DLQ |
 * | 生豆老化（P2f A3，D6／D7；analytics 角色在 bus 白名單） | 只讀 DynamoDB（兩種 Query，Select＋欄位白名單）→ 剛跨過門檻 → `GreenLotAging` → 規則 `…-green-lot-aging` → `ops-alerts` |
 * | 天氣異常（P2f A4，D5；只在啟用 open-meteo 的環境） | 擷取函數回補 `raw/open-meteo-baseline/`（手動）→ analytics `{build:"weather-normals"}` → `analytics/origin_precip_normals/`（Parquet）→ 每日 `dashboard.json` 的 `weather_anomaly` |
 */
export class ProcurementStack extends Stack {
  public static parameterPrefix(envName: EnvName): string {
    return `/brewline/${envName}/procurement`;
  }

  /** 擷取函數的角色名稱（bus 白名單用，events stack 先部署）/ Ingest role name (bus allow-list). */
  public static ingestRoleName(envName: EnvName): string {
    return `brewline-${envName}-procurement-ingest`;
  }

  /** 儀表板預先計算函數的角色名稱（A3 加進 bus 白名單）/ Analytics role name (bus allow-list in A3). */
  public static analyticsRoleName(envName: EnvName): string {
    return `brewline-${envName}-procurement-analytics`;
  }

  public static curateRoleName(envName: EnvName): string {
    return CurateWorkflow.roleName(envName, 'procurement');
  }

  constructor(scope: Construct, id: string, props: ProcurementStackProps) {
    super(scope, id, props);
    const { envName } = props;
    const param = (name: string) => ssm.StringParameter.valueForStringParameter(this, name);
    const lakePrefix = LakeStack.parameterPrefix(envName);
    const keyArn = param(`${DataStack.parameterPrefix(envName)}/kms-key-arn`);
    const bucketName = param(`${lakePrefix}/bucket-name`);
    const bucketArn = param(`${lakePrefix}/bucket-arn`);
    const resultsBucketName = param(`${lakePrefix}/results-bucket-name`);
    const workgroupName = param(`${lakePrefix}/workgroup-name`);
    const busArn = param(`${EventsStack.parameterPrefix(envName)}/bus-arn`);
    const busName = param(`${EventsStack.parameterPrefix(envName)}/bus-name`);
    const tableName = param(`${DataStack.parameterPrefix(envName)}/table-name`);
    const tableArn = param(`${DataStack.parameterPrefix(envName)}/table-arn`);
    const resultsArn = `arn:aws:s3:::${resultsBucketName}`;
    // config 決定啟用哪些來源；未啟用的來源在這個環境完全沒有資源（排程、權限、規則、表）。
    // Config decides the enabled sources; disabled ones get no resources at all here.
    const enabled = props.procurement.sources;
    if (enabled.length === 0 || new Set(enabled).size !== enabled.length || enabled.some((s) => !SOURCE_IDS.includes(s))) {
      throw new Error(`procurement.sources must be a non-empty list of distinct known sources: ${enabled.join(',')}`);
    }
    const sources = enabled.map((s) => SOURCES[s]);

    // --- 1) DLQ（ADR-032 D8：每模組一個）---
    const dlq = new sqs.Queue(this, 'Dlq', {
      queueName: `brewline-${envName}-procurement-dlq`,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy: RemovalPolicy.DESTROY,
    });
    Validations.of(dlq).acknowledge({ id: 'AwsSolutions-SQS3', reason: 'This queue is itself the dead-letter queue of the procurement module (ADR-032 D8).' });

    // --- 2) 擷取函數 / Ingest function ---
    const ingest = new BrewlineFunction(this, 'Ingest', {
      envName,
      lambda: props.lambda,
      module: 'procurement',
      name: 'ingest',
      entry: 'procurement/src/handlers/ingest.ts',
      description: 'Procurement sources → raw JSONL (format errors → quarantine + DataQualityFailed); daily freshness check → DataStale',
      reservedConcurrency: props.lambda.reservedConcurrency.procurementIngest,
      timeout: Duration.seconds(120),
      roleName: ProcurementStack.ingestRoleName(envName),
      environment: {
        LAKE_BUCKET: bucketName,
        EVENT_BUS_NAME: busName,
        WORKGROUP: workgroupName,
        // Dev 才接受 inject 與 now（D8、M7）/ Dev-only test hooks.
        ALLOW_TEST_HOOKS: props.procurement.allowTestHooks ? 'true' : 'false',
        ENABLED_SOURCES: enabled.join(','),
        POWERTOOLS_SERVICE_NAME: 'procurement-ingest',
      },
    });
    const rawObjs = sources.map((s) => `${bucketArn}/raw/${s.id}/*`);
    const quarObjs = sources.map((s) => `${bucketArn}/quarantine/${s.id}/*`);
    const curObjs = sources.map((s) => `${bucketArn}/curated/${s.curatedTable}/*`);
    const glueArn = (kind: string, rest: string) => `arn:${this.partition}:glue:${this.region}:${this.account}:${kind}${rest}`;
    // A4：天氣基準只在啟用 open-meteo 的環境（目前兩個環境都有）/ Weather baseline only where open-meteo is enabled.
    const weatherOn = enabled.includes('open-meteo');
    const baselineObjs = `${bucketArn}/${BASELINE_PREFIX}*`;
    const normalsObjs = `${bucketArn}/${NORMALS_PREFIX}*`;
    // UNLOAD 寫入前，Athena 會檢查「不帶結尾斜線」的目的地鍵（analytics/origin_precip_normals）是否存在；
    // curate 的目的地 snapshot=<dt>/ 在 curated/<表>/* 之下所以不受影響，基準表是表格根目錄才需要這一個鍵（2026-12-17 Dev M6 403）。
    // Athena checks the destination key without its trailing slash before UNLOAD; the normals table writes to its root.
    const normalsRoot = NORMALS_PREFIX.replace(/\/$/, '');
    const ingestStatements = [
      new iam.PolicyStatement({ sid: 'WriteRaw', actions: ['s3:PutObject'], resources: rawObjs }),
      // A4：回補只能寫這個前綴（不在 curate 規則的 raw/open-meteo/dt= 內）/ Backfill writes only here (outside the curate rule).
      ...(weatherOn ? [new iam.PolicyStatement({ sid: 'WriteBaseline', actions: ['s3:PutObject'], resources: [baselineObjs] })] : []),
      new iam.PolicyStatement({ sid: 'WriteQuarantine', actions: ['s3:PutObject'], resources: quarObjs }),
      new iam.PolicyStatement({
        sid: 'KmsViaS3',
        actions: ['kms:GenerateDataKey', 'kms:Decrypt'],
        resources: [keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `s3.${this.region}.amazonaws.com`, 'kms:EncryptionContext:aws:s3:arn': [bucketArn, resultsArn] } },
      }),
      new iam.PolicyStatement({
        sid: 'FreshnessQuery',
        actions: ['athena:StartQueryExecution', 'athena:GetQueryExecution', 'athena:GetQueryResults'],
        resources: [`arn:${this.partition}:athena:${this.region}:${this.account}:workgroup/${workgroupName}`],
      }),
      new iam.PolicyStatement({
        sid: 'FreshnessCatalog',
        actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetPartition', 'glue:GetPartitions'],
        resources: [glueArn('catalog', ''), glueArn('database/', CURATED_DATABASE), ...sources.map((s) => glueArn('table/', `${CURATED_DATABASE}/${s.curatedTable}`))],
      }),
      new iam.PolicyStatement({
        sid: 'FreshnessListSnapshots',
        actions: ['s3:ListBucket'],
        resources: [bucketArn],
        conditions: { StringLike: { 's3:prefix': sources.map((s) => `curated/${s.curatedTable}/*`) } },
      }),
      new iam.PolicyStatement({ sid: 'FreshnessReadCurated', actions: ['s3:GetObject'], resources: curObjs }),
      new iam.PolicyStatement({ sid: 'BucketLocation', actions: ['s3:GetBucketLocation'], resources: [bucketArn, resultsArn] }),
      new iam.PolicyStatement({ sid: 'ListResults', actions: ['s3:ListBucket', 's3:ListBucketMultipartUploads'], resources: [resultsArn] }),
      new iam.PolicyStatement({
        sid: 'ReadWriteResults',
        actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
        resources: [`${resultsArn}/athena/*`],
      }),
      new iam.PolicyStatement({
        sid: 'PublishDataEvents',
        actions: ['events:PutEvents'],
        resources: [busArn],
        conditions: { StringEquals: { 'events:source': DATA_EVENT_SOURCE } },
      }),
    ];
    for (const st of ingestStatements) ingest.role.addToPolicy(st);
    ingest.function.configureAsyncInvoke({ retryAttempts: 2, maxEventAge: Duration.hours(6), onFailure: new destinations.SqsDestination(dlq) });

    // --- 3) curate 狀態機（D3）/ Curate state machine ---
    const curate = new CurateWorkflow(this, 'Curate', {
      envName,
      lambda: props.lambda,
      module: 'procurement',
      bucketName,
      bucketArn,
      resultsBucketName,
      keyArn,
      workgroupName,
      rawDatabase: RAW_DATABASE,
      curatedDatabase: CURATED_DATABASE,
      busArn,
      eventSource: DATA_EVENT_SOURCE,
      dlq,
      dtMarker: DT_MARKER,
      bucketMarker: BUCKET_MARKER,
      dqColumns: DQ_COLUMNS,
      sources: sources.map((s) => {
        const sql = curateSql(s.id);
        return { source: s.id, rawTable: s.rawTable, curatedTable: s.curatedTable, dqSql: sql.dq, unloadSql: sql.unload };
      }),
    });

    // --- 3b) 儀表板預先計算（P2f D1）/ Dashboard pre-computation ---
    // 角色名稱固定（規格 §2）：A3 發 GreenLotAging 時加進 bus 白名單；現在就固定，避免 A3 改名造成角色重建。
    // Fixed role name: A3 adds it to the bus allow-list; fixing it now avoids a role replacement in A3.
    const analytics = new BrewlineFunction(this, 'Analytics', {
      envName,
      lambda: props.lambda,
      module: 'procurement',
      name: 'analytics',
      entry: 'procurement/src/handlers/analytics.ts',
      description: 'Latest curated snapshots → analytics/serving/procurement/dashboard.json (P2f; the staff API reads only this file)',
      reservedConcurrency: props.lambda.reservedConcurrency.procurementAnalytics,
      timeout: Duration.seconds(120),
      roleName: ProcurementStack.analyticsRoleName(envName),
      environment: {
        LAKE_BUCKET: bucketName,
        WORKGROUP: workgroupName,
        ENV_NAME: envName,
        ENABLED_SOURCES: enabled.join(','),
        // A3（D6／D7）：老化 / Green-lot aging.
        TABLE_NAME: tableName,
        EVENT_BUS_NAME: busName,
        AGING_THRESHOLD_MONTHS: String(props.procurement.agingThresholdMonths),
        // Dev 才接受 `now`（M5）/ Dev-only `now` test hook.
        ALLOW_TEST_HOOKS: props.procurement.allowTestHooks ? 'true' : 'false',
        POWERTOOLS_SERVICE_NAME: 'procurement-analytics',
      },
    });
    const analyticsStatements = [
      new iam.PolicyStatement({
        sid: 'Athena',
        actions: ['athena:StartQueryExecution', 'athena:GetQueryExecution', 'athena:GetQueryResults'],
        resources: [`arn:${this.partition}:athena:${this.region}:${this.account}:workgroup/${workgroupName}`],
      }),
      new iam.PolicyStatement({
        sid: 'Catalog',
        actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetPartition', 'glue:GetPartitions'],
        resources: [glueArn('catalog', ''), glueArn('database/', CURATED_DATABASE), ...sources.map((s) => glueArn('table/', `${CURATED_DATABASE}/${s.curatedTable}`))],
      }),
      new iam.PolicyStatement({
        sid: 'ListSnapshots',
        actions: ['s3:ListBucket'],
        resources: [bucketArn],
        conditions: { StringLike: { 's3:prefix': sources.map((s) => `curated/${s.curatedTable}/*`) } },
      }),
      new iam.PolicyStatement({ sid: 'ReadCurated', actions: ['s3:GetObject'], resources: curObjs }),
      // 只有這一個鍵（D1）；A3 寫入前先讀前一份比對（D7）/ This one key only; A3 reads the previous file first.
      new iam.PolicyStatement({ sid: 'ServingReadWrite', actions: ['s3:GetObject', 's3:PutObject'], resources: [`${bucketArn}/${SERVING_KEY}`] }),
      // 前一份不存在時要回 404（不是 403），才能分辨「第一次」與權限錯誤（同 A2 的 API 函數）
      // Lets a missing previous file come back as 404 rather than 403 (as for the A2 API functions).
      new iam.PolicyStatement({
        sid: 'ListServingKey',
        actions: ['s3:ListBucket'],
        resources: [bucketArn],
        conditions: { StringEquals: { 's3:prefix': SERVING_KEY } },
      }),
      // A3：批次 → 貨運邊（同 P2c F8）。LeadingKeys 只限制分割鍵 → 另外要求 Select＋欄位白名單；
      // `ForAllValues` 對空集合為 true → Select 條件不可省略。
      // Lot → shipment edges; Select is mandatory because ForAllValues is true for an empty set.
      new iam.PolicyStatement({
        sid: 'QueryLotEdges',
        actions: ['dynamodb:Query'],
        resources: [tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['LOT#*'] },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...EDGE_ATTRIBUTES] },
        },
      }),
      // A3：貨運 META 只讀 ata／status／synthetic → 讀不到訂艙號、貨櫃號。用 Query 而不是 GetItem（GetItem 沒有 Select 參數）。
      // Shipment META: ata/status/synthetic only, so booking references and container numbers stay unreadable.
      new iam.PolicyStatement({
        sid: 'QueryShipmentMeta',
        actions: ['dynamodb:Query'],
        resources: [tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SHIP#*'] },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...META_ATTRIBUTES] },
        },
      }),
      new iam.PolicyStatement({ sid: 'DenyScan', effect: iam.Effect.DENY, actions: ['dynamodb:Scan'], resources: [tableArn, `${tableArn}/index/*`] }),
      // A4：基準表（讀 raw baseline → UNLOAD 到 analytics/origin_precip_normals/；先刪再寫）＋每日讀基準表
      // A4: build the normals table from the raw baseline (delete, then UNLOAD) and read it daily.
      ...(weatherOn
        ? [
            new iam.PolicyStatement({
              sid: 'WeatherCatalog',
              actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetPartition', 'glue:GetPartitions'],
              resources: [
                glueArn('database/', RAW_DATABASE),
                glueArn('table/', `${RAW_DATABASE}/${BASELINE_RAW_TABLE}`),
                glueArn('database/', ANALYTICS_DATABASE),
                glueArn('table/', `${ANALYTICS_DATABASE}/${NORMALS_TABLE}`),
              ],
            }),
            new iam.PolicyStatement({
              sid: 'ListWeather',
              actions: ['s3:ListBucket'],
              resources: [bucketArn],
              conditions: { StringLike: { 's3:prefix': [`${BASELINE_PREFIX}*`, `${NORMALS_PREFIX}*`, normalsRoot] } },
            }),
            new iam.PolicyStatement({ sid: 'ReadBaseline', actions: ['s3:GetObject'], resources: [baselineObjs] }),
            new iam.PolicyStatement({
              sid: 'Normals',
              actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
              resources: [normalsObjs],
            }),
            // 只讀（判斷目的地是否存在）；不能寫或刪這個鍵 / Read only, to let Athena check the destination.
            new iam.PolicyStatement({ sid: 'NormalsRootCheck', actions: ['s3:GetObject'], resources: [`${bucketArn}/${normalsRoot}`] }),
          ]
        : []),
      new iam.PolicyStatement({
        sid: 'KmsViaDynamoDb',
        actions: ['kms:Decrypt'],
        resources: [keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `dynamodb.${this.region}.amazonaws.com` } },
      }),
      new iam.PolicyStatement({
        sid: 'PublishAging',
        actions: ['events:PutEvents'],
        resources: [busArn],
        conditions: { StringEquals: { 'events:source': PROCUREMENT_EVENT_SOURCE } },
      }),
      new iam.PolicyStatement({ sid: 'BucketLocation', actions: ['s3:GetBucketLocation'], resources: [bucketArn, resultsArn] }),
      new iam.PolicyStatement({ sid: 'ListResults', actions: ['s3:ListBucket', 's3:ListBucketMultipartUploads'], resources: [resultsArn] }),
      new iam.PolicyStatement({
        sid: 'ReadWriteResults',
        actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
        resources: [`${resultsArn}/athena/*`],
      }),
      new iam.PolicyStatement({
        sid: 'KmsViaS3',
        actions: ['kms:GenerateDataKey', 'kms:Decrypt'],
        resources: [keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `s3.${this.region}.amazonaws.com`, 'kms:EncryptionContext:aws:s3:arn': [bucketArn, resultsArn] } },
      }),
    ];
    for (const st of analyticsStatements) analytics.role.addToPolicy(st);
    analytics.function.configureAsyncInvoke({ retryAttempts: 2, maxEventAge: Duration.hours(6), onFailure: new destinations.SqsDestination(dlq) });
    for (const p of sources.map((s) => `curated/${s.curatedTable}/*`)) {
      Validations.of(analytics.role).acknowledge({
        id: `AwsSolutions-IAM5[Resource::<SsmParameterValuebrewline${envName}lakebucketarnC96584B6F00A464EAD1953AFF4B05118Parameter>/${p}]`,
        reason: 'Curated snapshots are Athena-named Parquet files under snapshot=<dt>/; the prefix cannot be narrower (P2f).',
      });
    }
    Validations.of(analytics.role).acknowledge({
      id: `AwsSolutions-IAM5[Resource::arn:aws:s3:::<SsmParameterValuebrewline${envName}lakeresultsbucketnameC96584B6F00A464EAD1953AFF4B05118Parameter>/athena/*]`,
      reason: 'Athena writes query results under the workgroup-enforced athena/ prefix with generated names.',
    });
    if (weatherOn) {
      Validations.of(analytics.role).acknowledge({
        id: `AwsSolutions-IAM5[Resource::<SsmParameterValuebrewline${envName}lakebucketarnC96584B6F00A464EAD1953AFF4B05118Parameter>/${BASELINE_PREFIX}*]`,
        reason: 'The 1991–2020 baseline is one object per point per backfill day (dt=<date>/<lot>-<hash>); the prefix cannot be narrower (P2f A4).',
      });
      Validations.of(analytics.role).acknowledge({
        id: `AwsSolutions-IAM5[Resource::<SsmParameterValuebrewline${envName}lakebucketarnC96584B6F00A464EAD1953AFF4B05118Parameter>/${NORMALS_PREFIX}*]`,
        reason: 'Athena UNLOAD writes the normals table as generated Parquet file names under this one prefix (P2f A4).',
      });
    }

    // 前綴萬用字元的 cdk-nag 例外（每天每來源一個物件，鍵含日期）/ Prefix wildcards: one object per source per day.
    const bucketToken = `<SsmParameterValuebrewline${envName}lakebucketarnC96584B6F00A464EAD1953AFF4B05118Parameter>`;
    const resultsToken = `arn:aws:s3:::<SsmParameterValuebrewline${envName}lakeresultsbucketnameC96584B6F00A464EAD1953AFF4B05118Parameter>`;
    for (const role of [ingest.role, curate.role]) {
      const prefixes = [
        ...sources.flatMap((s) => [`raw/${s.id}/*`, `quarantine/${s.id}/*`, `curated/${s.curatedTable}/*`]),
      ];
      for (const p of prefixes) {
        Validations.of(role).acknowledge({
          id: `AwsSolutions-IAM5[Resource::${bucketToken}/${p}]`,
          reason: 'Procurement objects are dated (one per source per run, or Athena-named Parquet files); the prefix cannot be narrower (P2e).',
        });
      }
      Validations.of(role).acknowledge({
        id: `AwsSolutions-IAM5[Resource::${resultsToken}/athena/*]`,
        reason: 'Athena writes query results under the workgroup-enforced athena/ prefix with generated names.',
      });
    }

    if (weatherOn) {
      Validations.of(ingest.role).acknowledge({
        id: `AwsSolutions-IAM5[Resource::${bucketToken}/${BASELINE_PREFIX}*]`,
        reason: 'The 1991–2020 baseline backfill writes one object per point (dt=<date>/<lot>-<hash>); the prefix cannot be narrower (P2f A4).',
      });
    }

    // --- 4) 規則（預設 bus，D9）：raw 物件 → curate / Rule on the default bus ---
    const rawRule = new events.Rule(this, 'RawRule', {
      ruleName: `brewline-${envName}-procurement-raw`,
      description: 'New raw/<procurement source>/ objects in the lake bucket → procurement curate state machine (P2e)',
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: { bucket: { name: [bucketName] }, object: { key: sources.map((s) => ({ prefix: `raw/${s.id}/dt=` })) } },
      },
      targets: [
        new targets.SfnStateMachine(curate.stateMachine, {
          // 只傳 key；source 與 dt 由狀態機切出並驗證 / Only the key; the state machine derives and validates the rest.
          input: events.RuleTargetInput.fromObject({ key: events.EventField.fromPath('$.detail.object.key') }),
          deadLetterQueue: dlq,
          retryAttempts: 3,
          maxEventAge: Duration.hours(2),
        }),
      ],
    });

    // --- 5) 排程（每來源一個＋新鮮度）/ Schedules ---
    const groupName = `brewline-${envName}-procurement`;
    const group = new scheduler.CfnScheduleGroup(this, 'ScheduleGroup', { name: groupName });
    const groupArn = `arn:${this.partition}:scheduler:${this.region}:${this.account}:schedule-group/${groupName}`;
    const schedulerRole = new iam.Role(this, 'SchedulerRole', {
      roleName: `brewline-${envName}-procurement-scheduler`,
      description: 'EventBridge Scheduler: invoke the procurement ingest function only',
      // aws:SourceArn 必須是排程群組 ARN（status §10.15 教訓）/ Must be the schedule GROUP ARN.
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account, 'aws:SourceArn': groupArn } },
      }),
    });
    schedulerRole.addToPolicy(new iam.PolicyStatement({ sid: 'InvokeIngest', actions: ['lambda:InvokeFunction'], resources: [ingest.function.functionArn] }));
    schedulerRole.addToPolicy(new iam.PolicyStatement({ sid: 'InvokeAnalytics', actions: ['lambda:InvokeFunction'], resources: [analytics.function.functionArn] }));
    dlq.grantSendMessages(schedulerRole);
    const schedule = (cid: string, name: string, expression: string, input: object, description: string, targetArn = ingest.function.functionArn) => {
      const s = new scheduler.CfnSchedule(this, cid, {
        name,
        groupName,
        description,
        scheduleExpression: expression,
        scheduleExpressionTimezone: PROCUREMENT_SCHEDULE_TIMEZONE,
        flexibleTimeWindow: { mode: 'OFF' },
        state: 'ENABLED',
        target: {
          arn: targetArn,
          roleArn: schedulerRole.roleArn,
          input: JSON.stringify(input),
          retryPolicy: { maximumRetryAttempts: 2 },
          deadLetterConfig: { arn: dlq.queueArn },
        },
      });
      s.addResourceDependency(group);
      return s;
    };
    for (const s of sources) {
      schedule(`Schedule_${s.id}`, `brewline-${envName}-procurement-${s.id}`, SOURCE_SCHEDULES[s.id], { source: s.id }, `Ingest ${s.id} (${s.dataSourceId}) into raw/${s.id}/`);
    }
    schedule('FreshnessSchedule', `brewline-${envName}-procurement-freshness`, FRESHNESS_SCHEDULE, { check: 'freshness' }, 'Daily freshness check of procurement curated tables → DataStale');
    schedule(
      'DashboardSchedule',
      `brewline-${envName}-procurement-dashboard`,
      DASHBOARD_SCHEDULE,
      { build: 'dashboard' },
      'Daily dashboard pre-computation → analytics/serving/procurement/dashboard.json (P2f)',
      analytics.function.functionArn,
    );

    // --- 6) DataQualityFailed／DataStale → 維運主題 / Data-quality events → ops topic ---
    const bus = events.EventBus.fromEventBusArn(this, 'Bus', busArn);
    const opsTopic = sns.Topic.fromTopicArn(this, 'OpsTopic', param(`${OpsStack.parameterPrefix(envName)}/alerts-topic-arn`));
    const field = (p: string) => events.EventField.fromPath(p);
    const notify = (cid: string, name: string, detailType: string, text: string, source = DATA_EVENT_SOURCE, phase = 'P2e') => {
      const rule = new events.Rule(this, cid, {
        eventBus: bus,
        ruleName: name,
        // P2e 兩條規則的說明保持原文（不產生無關的 diff）/ Keep the P2e rule descriptions unchanged.
        description: source === DATA_EVENT_SOURCE ? `${detailType} (procurement data) → ops alerts topic (P2e)` : `${detailType} (${source}) → ops alerts topic (${phase})`,
        eventPattern: { source: [source], detailType: [detailType] },
        targets: [new targets.SnsTopic(opsTopic, { message: events.RuleTargetInput.fromText(text), deadLetterQueue: dlq, retryAttempts: 3, maxEventAge: Duration.hours(2) })],
      });
      // 主題 ARN 來自 SSM（token）→ CDK 無法比對環境；同帳號同區域（ops stack 的主題）/ Same account and region (SSM token).
      Validations.of(rule).acknowledge({
        id: 'Annotation::@aws-cdk/aws-events:ruleUnresolvedEnvironment',
        reason: 'The ops topic ARN comes from SSM in the same account and region; this is not a cross-environment rule.',
      });
      return rule;
    };
    notify(
      'DataQualityFailedRule',
      `brewline-${envName}-data-quality-failed`,
      'DataQualityFailed',
      `[BrewLine ${envName}] Data quality failed (${field('$.detail.reason')}) at ${field('$.detail.stage')}, source ${field('$.detail.source')}, ` +
        `dt ${field('$.detail.dt')}, injected=${field('$.detail.injected')} at ${field('$.detail.occurred_at')}`,
    );
    notify(
      'DataStaleRule',
      `brewline-${envName}-data-stale`,
      'DataStale',
      `[BrewLine ${envName}] Data stale: ${field('$.detail.table')} (source ${field('$.detail.source')}) last observation ` +
        `${field('$.detail.last_observation')}, threshold ${field('$.detail.threshold')} at ${field('$.detail.occurred_at')}`,
    );

    // A3（D7）：剛跨過老化門檻的批次，每批一封（正常運作時不會發生：每 28 天一櫃）
    // A3: one message per lot on the day it crosses the aging threshold (not expected while boxes arrive every 28 days).
    notify(
      'GreenLotAgingRule',
      `brewline-${envName}-green-lot-aging`,
      'GreenLotAging',
      `[BrewLine ${envName}] Green lot aging (estimated from the latest arrival): ${field('$.detail.lot_id')} last arrival ` +
        `${field('$.detail.last_arrival_date')}, ${field('$.detail.months_in_stock')} months > threshold ${field('$.detail.threshold_months')}, ` +
        `synthetic=${field('$.detail.synthetic')} at ${field('$.detail.occurred_at')}`,
      PROCUREMENT_EVENT_SOURCE,
      'P2f',
    );

    // --- 7) 告警（每環境第 13 個）/ Alarm (13th per environment) ---
    new cloudwatch.Alarm(this, 'DlqAlarm', {
      alarmName: `brewline-${envName}-procurement-dlq-not-empty`,
      alarmDescription: 'Procurement ingest/freshness failed unexpectedly, a curate execution failed, or a rule delivery failed (ADR-032 D8).',
      metric: dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5), statistic: 'Maximum' }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    notifyAlarms(this, envName);

    // --- 8) Glue 表（D4：CDK 定義、partition projection）/ Glue tables ---
    const uri = (p: string) => `s3://${bucketName}/${p}`;
    const projection = (key: string, prefix: string) => ({
      'projection.enabled': 'true',
      [`projection.${key}.type`]: 'date',
      [`projection.${key}.format`]: 'yyyy-MM-dd',
      [`projection.${key}.range`]: `${PROCUREMENT_PROJECTION_START},NOW`,
      [`projection.${key}.interval`]: '1',
      [`projection.${key}.interval.unit`]: 'DAYS',
      'storage.location.template': `${uri(prefix)}${key}=\${${key}}/`,
    });
    const lineage = (s: (typeof sources)[number]) => ({
      source_id: s.dataSourceId,
      source_url: s.lineageUrl,
      license: s.license,
      attribution_text: s.attribution,
      ingested_by: `brewline-${envName}-procurement-ingest`,
      synthetic: 'false',
    });
    for (const s of sources) {
      const rawColumns = [...RAW_COLUMNS[s.id], 'ingest_source', 'retrieved_at', 'source_url', 'backfill', 'injected'];
      new glue.CfnTable(this, `RawTable_${s.id}`, {
        catalogId: this.account,
        databaseName: RAW_DATABASE,
        tableInput: {
          name: s.rawTable,
          description: `${s.id} (${s.dataSourceId}) as received: JSON Lines (gzip), all values strings (P2e D2)`,
          tableType: 'EXTERNAL_TABLE',
          partitionKeys: [{ name: 'dt', type: 'string' }],
          parameters: { classification: 'json', ...projection('dt', `raw/${s.id}/`), ...lineage(s) },
          storageDescriptor: {
            location: uri(`raw/${s.id}/`),
            columns: rawColumns.map((name) => ({ name, type: 'string' })),
            inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
            outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
            serdeInfo: { serializationLibrary: 'org.openx.data.jsonserde.JsonSerDe', parameters: { 'ignore.malformed.json': 'false' } },
          },
        },
      });
      new glue.CfnTable(this, `CuratedTable_${s.id}`, {
        catalogId: this.account,
        databaseName: CURATED_DATABASE,
        tableInput: {
          name: s.curatedTable,
          description: `${s.id} (${s.dataSourceId}) curated Parquet snapshots: snapshot=<dt> = previous snapshot ∪ that day's raw (P2e D4). Read the latest snapshot.`,
          tableType: 'EXTERNAL_TABLE',
          partitionKeys: [{ name: 'snapshot', type: 'string' }],
          parameters: { classification: 'parquet', ...projection('snapshot', `curated/${s.curatedTable}/`), ...lineage(s) },
          storageDescriptor: {
            location: uri(`curated/${s.curatedTable}/`),
            columns: CURATED_COLUMNS[s.id],
            inputFormat: 'org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat',
            outputFormat: 'org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat',
            serdeInfo: { serializationLibrary: 'org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe' },
          },
        },
      });
    }

    // A4：天氣基準的 raw 表（JSON、全部 string、dt projection）與基準表（Parquet、無分區）
    // A4: the raw baseline table and the 1991–2020 normals table.
    if (weatherOn) {
      const weatherLineage = {
        source_id: OPEN_METEO_SOURCE_ID,
        source_url: OPEN_METEO_BASE,
        license: OPEN_METEO_LICENSE,
        attribution_text: OPEN_METEO_ATTRIBUTION,
        synthetic: 'false',
      };
      new glue.CfnTable(this, 'RawTable_open_meteo_baseline', {
        catalogId: this.account,
        databaseName: RAW_DATABASE,
        tableInput: {
          name: BASELINE_RAW_TABLE,
          description: 'Open-Meteo ERA5 daily precipitation 1990-12-02..2020-12-31 per origin point, one-off backfill (P2f A4); JSON Lines (gzip), all strings',
          tableType: 'EXTERNAL_TABLE',
          partitionKeys: [{ name: 'dt', type: 'string' }],
          parameters: {
            classification: 'json',
            ...projection('dt', BASELINE_PREFIX),
            ...weatherLineage,
            ingested_by: `brewline-${envName}-procurement-ingest`,
          },
          storageDescriptor: {
            location: uri(BASELINE_PREFIX),
            columns: ['lot_id', 'geonameid', 'date', 'precipitation_sum', 'model', 'units', 'retrieved_at', 'source_url'].map((name) => ({ name, type: 'string' })),
            inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
            outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
            serdeInfo: { serializationLibrary: 'org.openx.data.jsonserde.JsonSerDe', parameters: { 'ignore.malformed.json': 'false' } },
          },
        },
      });
      new glue.CfnTable(this, 'NormalsTable', {
        catalogId: this.account,
        databaseName: ANALYTICS_DATABASE,
        tableInput: {
          name: NORMALS_TABLE,
          description:
            '1991-2020 mean of the 30-day precipitation total ending on each month_day, per origin point (02-29 is never an end day); ' +
            'rebuilt by {build:"weather-normals"} (P2f A4). Expires with analytics/ after 730 days: rebuild before 2028-11.',
          tableType: 'EXTERNAL_TABLE',
          parameters: { classification: 'parquet', ...weatherLineage, ingested_by: `brewline-${envName}-procurement-analytics`, baseline_period: '1991-2020' },
          storageDescriptor: {
            location: uri(NORMALS_PREFIX),
            columns: [
              { name: 'lot_id', type: 'string' },
              { name: 'month_day', type: 'string' },
              { name: 'normal_30d_mm', type: 'decimal(12,4)' },
              { name: 'years', type: 'int' },
            ],
            inputFormat: 'org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat',
            outputFormat: 'org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat',
            serdeInfo: { serializationLibrary: 'org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe' },
          },
        },
      });
    }

    // --- 9) SSM 參數與輸出 / Parameters and outputs ---
    const prefix = ProcurementStack.parameterPrefix(envName);
    const outputs: Array<[string, string, string, string]> = [
      ['dlq-arn', 'DlqArn', dlq.queueArn, 'Procurement module DLQ ARN (ADR-032 D8)'],
      ['dlq-url', 'DlqUrl', dlq.queueUrl, 'Procurement module DLQ URL'],
      ['ingest-function-name', 'IngestFunctionName', ingest.function.functionName, 'Procurement ingest function name'],
      ['analytics-function-name', 'AnalyticsFunctionName', analytics.function.functionName, 'Procurement dashboard pre-computation function name (P2f)'],
      ['curate-state-machine-arn', 'CurateStateMachineArn', curate.stateMachine.stateMachineArn, 'Procurement curate state machine ARN'],
    ];
    for (const [name, outputId, value, description] of outputs) {
      new ssm.StringParameter(this, `Param${outputId}`, { parameterName: `${prefix}/${name}`, stringValue: value, tier: ssm.ParameterTier.STANDARD, description });
      new CfnOutput(this, outputId, { value });
    }
    new CfnOutput(this, 'RawRuleName', { value: rawRule.ruleName });
    new CfnOutput(this, 'ScheduleGroupName', { value: groupName });
  }
}

/** raw 表的來源欄位（共同欄位另加）/ Source-specific raw columns (common columns are appended). */
const RAW_COLUMNS: Record<SourceId, string[]> = {
  'cbc-fx': ['date', 'ntd_usd'],
  'open-meteo': ['lot_id', 'geonameid', 'date', 'precipitation_sum', 'temperature_2m_max', 'temperature_2m_min', 'model', 'units'],
  'imf-pcps': ['series', 'period', 'value', 'unit'],
};

/** curated 表欄位（與 UNLOAD 的 SELECT 同名）/ Curated columns (named as in the UNLOAD SELECT). */
const CURATED_COLUMNS: Record<SourceId, glue.CfnTable.ColumnProperty[]> = {
  'cbc-fx': [
    { name: 'obs_date', type: 'date' },
    { name: 'ntd_per_usd', type: 'decimal(10,4)' },
    { name: 'retrieved_at', type: 'timestamp' },
  ],
  'open-meteo': [
    { name: 'lot_id', type: 'string' },
    { name: 'geonameid', type: 'int' },
    { name: 'obs_date', type: 'date' },
    { name: 'precip_mm', type: 'double' },
    { name: 'tmax_c', type: 'double' },
    { name: 'tmin_c', type: 'double' },
    { name: 'retrieved_at', type: 'timestamp' },
  ],
  'imf-pcps': [
    { name: 'series', type: 'string' },
    { name: 'month', type: 'date' },
    { name: 'usc_per_lb', type: 'double' },
    { name: 'retrieved_at', type: 'timestamp' },
  ],
};
