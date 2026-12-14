import { Duration, RemovalPolicy, Stack, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import { Construct } from 'constructs';
import { EnvName, LambdaSettings } from '../config';

/** 一個來源的 curate 設定（SQL 範本含 dt／bucket 佔位字串）/ One source: tables and SQL templates with markers. */
export interface CurateSource {
  /** raw 前綴的第 2 段（例 `cbc-fx`）/ Second key segment under raw/. */
  readonly source: string;
  readonly rawTable: string;
  readonly curatedTable: string;
  readonly dqSql: string;
  readonly unloadSql: string;
}

export interface CurateWorkflowProps {
  readonly envName: EnvName;
  readonly lambda: LambdaSettings;
  /** 模組名：狀態機與角色名稱 `brewline-<env>-<module>-curate` / Module name. */
  readonly module: string;
  readonly bucketName: string;
  readonly bucketArn: string;
  readonly resultsBucketName: string;
  readonly keyArn: string;
  readonly workgroupName: string;
  readonly rawDatabase: string;
  readonly curatedDatabase: string;
  readonly busArn: string;
  /** 事件 source（D6）/ Event source of DataQualityFailed. */
  readonly eventSource: string;
  /** 模組的 DLQ（ADR-032 D8）/ The module's DLQ. */
  readonly dlq: sqs.IQueue;
  readonly sources: readonly CurateSource[];
  /** 範本中的佔位字串 / Placeholders used in the templates. */
  readonly dtMarker: string;
  readonly bucketMarker: string;
  /** DQ 結果欄位（依序）與對應原因 / DQ result columns (in order) and reasons. */
  readonly dqColumns: ReadonlyArray<readonly [string, string]>;
}

/**
 * 共用的 curate 工作流（ADR-032 D3，P2e 規格 D3／D4／D5）：raw 物件 → SQL DQ → 通過則 UNLOAD 成 Parquet 快照，
 * 失敗則把觸發的 raw 物件搬到 quarantine/ 並發 `DataQualityFailed`。各模組各建一個（角色只涵蓋自己的前綴）。
 * Shared curate workflow: raw object → SQL DQ → UNLOAD a Parquet snapshot, or quarantine the object and publish
 * DataQualityFailed. Each module builds its own (its role covers only its prefixes).
 *
 * - 輸入只有 `{ "key": "raw/<source>/dt=YYYY-MM-DD/<file>" }`（規則的 input transformer）；source 與 dt 由 key 切出，
 *   先驗證（已知來源、日期形狀、不含引號或空白）才代入**寫死的** SQL 範本 → 不接受任何 SQL 輸入。
 * - **不用 Lambda**：S3、Athena、EventBridge、SQS 都用 Step Functions 整合；權限由明確的角色決定
 *   （不用 CDK 任務 construct 自動加的 `s3:*`／Glue 寫入權限）。
 * - 快照（D4）：先刪 `snapshot=<dt>/`（UNLOAD 要求目的地為空）→ UNLOAD（上一個快照 ∪ 當天 raw）→ 重跑結果相同。
 * - 任何非預期錯誤 → SQS sendMessage 到模組 DLQ（只帶執行 ID 與錯誤名稱）→ Fail。
 * Input is only the S3 key; SQL is fixed in the definition. No Lambda; an explicit role. Errors go to the DLQ.
 */
export class CurateWorkflow extends Construct {
  public readonly stateMachine: sfn.StateMachine;
  public readonly role: iam.Role;
  public readonly roleName: string;

  public static roleName(envName: EnvName, module: string): string {
    return `brewline-${envName}-${module}-curate`;
  }

  constructor(scope: Construct, id: string, props: CurateWorkflowProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const { envName, module } = props;
    const name = `brewline-${envName}-${module}-curate`;
    this.roleName = CurateWorkflow.roleName(envName, module);
    const stateMachineArn = `arn:${stack.partition}:states:${stack.region}:${stack.account}:stateMachine:${name}`;

    // --- 角色（規格 §5.2）/ Role ---
    this.role = new iam.Role(this, 'Role', {
      roleName: this.roleName,
      description: `Step Functions: ${name} (SQL DQ + Athena UNLOAD of ${module} sources only)`,
      assumedBy: new iam.ServicePrincipal('states.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': stack.account }, ArnLike: { 'aws:SourceArn': stateMachineArn } },
      }),
    });
    const lake = props.bucketArn;
    const results = `arn:aws:s3:::${props.resultsBucketName}`;
    const raw = props.sources.map((s) => `raw/${s.source}/`);
    const cur = props.sources.map((s) => `curated/${s.curatedTable}/`);
    const quar = props.sources.map((s) => `quarantine/${s.source}/`);
    const objs = (prefixes: string[]) => prefixes.map((p) => `${lake}/${p}*`);
    const wgArn = `arn:${stack.partition}:athena:${stack.region}:${stack.account}:workgroup/${props.workgroupName}`;
    const glueArn = (kind: string, rest: string) => `arn:${stack.partition}:glue:${stack.region}:${stack.account}:${kind}${rest}`;
    const statements = [
      new iam.PolicyStatement({
        sid: 'Athena',
        actions: [
          'athena:StartQueryExecution',
          'athena:StopQueryExecution',
          'athena:GetQueryExecution',
          'athena:GetQueryResults',
          'athena:GetWorkGroup',
          'athena:BatchGetQueryExecution',
        ],
        resources: [wgArn],
      }),
      new iam.PolicyStatement({ sid: 'AthenaCatalog', actions: ['athena:GetDataCatalog'], resources: [`arn:${stack.partition}:athena:${stack.region}:${stack.account}:datacatalog/AwsDataCatalog`] }),
      new iam.PolicyStatement({
        sid: 'GlueRead',
        actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetPartition', 'glue:GetPartitions', 'glue:BatchGetPartition'],
        resources: [
          glueArn('catalog', ''),
          glueArn('database/', props.rawDatabase),
          glueArn('database/', props.curatedDatabase),
          ...props.sources.map((s) => glueArn('table/', `${props.rawDatabase}/${s.rawTable}`)),
          ...props.sources.map((s) => glueArn('table/', `${props.curatedDatabase}/${s.curatedTable}`)),
        ],
      }),
      new iam.PolicyStatement({ sid: 'BucketLocation', actions: ['s3:GetBucketLocation'], resources: [lake, results] }),
      new iam.PolicyStatement({
        sid: 'ListLakePrefixes',
        actions: ['s3:ListBucket'],
        resources: [lake],
        conditions: { StringLike: { 's3:prefix': [...raw, ...cur].map((p) => `${p}*`) } },
      }),
      // 讀 raw（DQ、UNLOAD）、刪 raw（搬到 quarantine）/ Read raw; delete it when quarantining.
      new iam.PolicyStatement({ sid: 'ReadDeleteRaw', actions: ['s3:GetObject', 's3:DeleteObject'], resources: objs(raw) }),
      // UNLOAD 以呼叫者權限寫入（2026-12-14 Dev 實測）→ 這裡就是 UNLOAD 能寫的範圍 / UNLOAD writes with the caller's rights.
      new iam.PolicyStatement({
        sid: 'ReadWriteCurated',
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
        resources: objs(cur),
      }),
      new iam.PolicyStatement({ sid: 'WriteQuarantine', actions: ['s3:PutObject'], resources: objs(quar) }),
      new iam.PolicyStatement({ sid: 'ListResults', actions: ['s3:ListBucket', 's3:ListBucketMultipartUploads'], resources: [results] }),
      new iam.PolicyStatement({
        sid: 'ReadWriteResults',
        actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
        resources: [`${results}/athena/*`],
      }),
      // Bucket Key → 加密內容是 bucket ARN（P2a-2 教訓）/ With a Bucket Key the context is the bucket ARN.
      new iam.PolicyStatement({
        sid: 'KmsViaS3',
        actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
        resources: [props.keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `s3.${stack.region}.amazonaws.com`, 'kms:EncryptionContext:aws:s3:arn': [lake, results] } },
      }),
      new iam.PolicyStatement({
        sid: 'PublishDataEvents',
        actions: ['events:PutEvents'],
        resources: [props.busArn],
        conditions: { StringEquals: { 'events:source': props.eventSource } },
      }),
      new iam.PolicyStatement({ sid: 'SendToDlq', actions: ['sqs:SendMessage'], resources: [props.dlq.queueArn] }),
    ];
    for (const st of statements) this.role.addToPolicy(st);

    // --- 定義（ASL，JSONPath）/ Definition ---
    const definition = this.definition(props);
    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/aws/vendedlogs/states/${name}`,
      retention: props.lambda.logRetentionDays as logs.RetentionDays,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      stateMachineName: name,
      stateMachineType: sfn.StateMachineType.STANDARD,
      comment: `Curate ${module} raw objects: SQL data-quality checks, then Athena UNLOAD to a Parquet snapshot (ADR-032 D3)`,
      definitionBody: sfn.DefinitionBody.fromString(JSON.stringify(definition)),
      role: this.role,
      timeout: Duration.minutes(30),
      tracingEnabled: true,
      // ALL：每個轉換都記錄（cdk-nag SF1）；不含執行資料（SQL 與 key 不必進日誌）/ No execution data in logs.
      logs: { destination: logGroup, level: sfn.LogLevel.ALL, includeExecutionData: false },
    });
    Validations.of(this.role).acknowledge({
      id: 'AwsSolutions-IAM5[Resource::*]',
      reason: 'CDK-generated: CloudWatch Logs vended-log delivery APIs and X-Ray do not support resource-level permissions.',
    });
  }

  /** States.Format 字串字面值的跳脫（`'`、`{`、`}`、`\`），換行改成空白 / Escape an intrinsic string literal. */
  public static intrinsicLiteral(sql: string, dtMarker: string, bucketMarker: string, bucketName: string): string {
    const escaped = sql
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/{/g, '\\{')
      .replace(/}/g, '\\}');
    // bucket 名稱在跳脫之後才代入（CDK token 本身含大括號）/ Insert the bucket after escaping (tokens contain braces).
    return escaped.split(dtMarker).join('{}').split(bucketMarker).join(bucketName);
  }

  private definition(props: CurateWorkflowProps): Record<string, unknown> {
    const bucket = props.bucketName;
    const wg = props.workgroupName;
    const catchAll = [{ ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: 'SendToDlq' }];
    const format = (sql: string) => {
      const literal = CurateWorkflow.intrinsicLiteral(sql, props.dtMarker, props.bucketMarker, bucket);
      const n = sql.split(props.dtMarker).length - 1;
      return `States.Format('${literal}'${', $.dt'.repeat(n)})`;
    };
    const states: Record<string, unknown> = {
      Parse: {
        Type: 'Pass',
        Comment: 'raw/<source>/dt=<YYYY-MM-DD>/<file> → source, dt, file',
        Parameters: {
          'key.$': '$.key',
          'source.$': "States.ArrayGetItem(States.StringSplit($.key, '/'), 1)",
          'dtPart.$': "States.ArrayGetItem(States.StringSplit($.key, '/'), 2)",
          'file.$': "States.ArrayGetItem(States.StringSplit($.key, '/'), 3)",
          'segments.$': "States.ArrayLength(States.StringSplit($.key, '/'))",
        },
        Next: 'ParseDate',
      },
      ParseDate: {
        Type: 'Pass',
        Parameters: {
          'key.$': '$.key',
          'source.$': '$.source',
          'file.$': '$.file',
          'segments.$': '$.segments',
          'dt.$': "States.ArrayGetItem(States.StringSplit($.dtPart, '='), 1)",
          'dtParts.$': "States.ArrayLength(States.StringSplit(States.ArrayGetItem(States.StringSplit($.dtPart, '='), 1), '-'))",
        },
        Next: 'ValidateInput',
      },
      // 只接受固定形狀：4 段、dt=YYYY-MM-DD（3 段、以 20 開頭、長度剛好）、不含引號或空白 → 才代入 SQL。
      // Only the fixed shape gets into the SQL: 4 segments, a 10-character dt starting with 20, no quotes or spaces.
      ValidateInput: {
        Type: 'Choice',
        Choices: [
          {
            And: [
              { Variable: '$.segments', NumericEquals: 4 },
              { Variable: '$.dtParts', NumericEquals: 3 },
              { Variable: '$.dt', StringMatches: '20*' },
              { Variable: '$.dt', StringGreaterThanEquals: '2000-01-01' },
              { Variable: '$.dt', StringLessThanEquals: '2099-12-31' },
              { Not: { Variable: '$.dt', StringMatches: "*'*" } },
              { Not: { Variable: '$.dt', StringMatches: '* *' } },
              { Not: { Variable: '$.dt', StringMatches: '*;*' } },
            ],
            Next: 'SelectSource',
          },
        ],
        Default: 'InvalidInput',
      },
      SelectSource: {
        Type: 'Choice',
        Choices: props.sources.map((s) => ({ Variable: '$.source', StringEquals: s.source, Next: `Config_${s.source}` })),
        Default: 'InvalidInput',
      },
      InvalidInput: {
        Type: 'Pass',
        Result: { Error: 'InvalidInput', Cause: 'Key is not raw/<known source>/dt=<YYYY-MM-DD>/<file>' },
        ResultPath: '$.error',
        Next: 'SendToDlq',
      },
      DqQuery: {
        Type: 'Task',
        Comment: 'Data-quality counts over the day’s raw objects (one row)',
        Resource: 'arn:aws:states:::athena:startQueryExecution.sync',
        Parameters: { 'QueryString.$': '$.cfg.dq', WorkGroup: wg },
        ResultSelector: { 'id.$': '$.QueryExecution.QueryExecutionId' },
        ResultPath: '$.dqExec',
        Catch: catchAll,
        Next: 'DqResults',
      },
      DqResults: {
        Type: 'Task',
        Resource: 'arn:aws:states:::athena:getQueryResults',
        Parameters: { 'QueryExecutionId.$': '$.dqExec.id', MaxResults: 2 },
        ResultSelector: { 'row.$': '$.ResultSet.Rows[1].Data' },
        ResultPath: '$.dq',
        Catch: catchAll,
        Next: 'InjectedFlag',
      },
    };
    const col = (i: number) => `$.dq.row[${i}].VarCharValue`;
    const injectedIndex = props.dqColumns.findIndex(([, r]) => r === 'injected');
    states.InjectedFlag = {
      Type: 'Choice',
      Choices: [{ Variable: col(injectedIndex), StringEquals: '0', Next: 'NotInjected' }],
      Default: 'Injected',
    };
    states.NotInjected = { Type: 'Pass', Result: false, ResultPath: '$.injected', Next: 'Judge' };
    states.Injected = { Type: 'Pass', Result: true, ResultPath: '$.injected', Next: 'Judge' };
    // 依序判斷：第一個（筆數）是「= 0 才算失敗」，其餘是「≠ 0 才算失敗」/ First column fails when 0, the rest when non-zero.
    states.Judge = {
      Type: 'Choice',
      Choices: props.dqColumns.map(([, reason], i) => ({
        ...(i === 0 ? { Variable: col(i), StringEquals: '0' } : { Not: { Variable: col(i), StringEquals: '0' } }),
        Next: `Reason_${reason}`,
      })),
      Default: 'ListSnapshot',
    };
    for (const [, reason] of props.dqColumns) {
      states[`Reason_${reason}`] = { Type: 'Pass', Result: reason, ResultPath: '$.reason', Next: 'CopyToQuarantine' };
    }
    // 只搬觸發的那個 raw 物件（同一天先前通過的物件與它的快照不受影響）/ Move only the triggering object.
    states.CopyToQuarantine = {
      Type: 'Task',
      Resource: 'arn:aws:states:::aws-sdk:s3:copyObject',
      Parameters: {
        Bucket: bucket,
        'CopySource.$': `States.Format('${bucket}/{}', $.key)`,
        'Key.$': "States.Format('quarantine/{}/dt={}/{}', $.source, $.dt, $.file)",
      },
      ResultPath: null,
      Catch: catchAll,
      Next: 'DeleteRaw',
    };
    states.DeleteRaw = {
      Type: 'Task',
      Resource: 'arn:aws:states:::aws-sdk:s3:deleteObject',
      Parameters: { Bucket: bucket, 'Key.$': '$.key' },
      ResultPath: null,
      Catch: catchAll,
      Next: 'PublishDataQualityFailed',
    };
    states.PublishDataQualityFailed = {
      Type: 'Task',
      Resource: 'arn:aws:states:::events:putEvents',
      Parameters: {
        Entries: [
          {
            EventBusName: props.busArn,
            Source: props.eventSource,
            DetailType: 'DataQualityFailed',
            Detail: {
              'event_id.$': 'States.UUID()',
              'occurred_at.$': '$$.State.EnteredTime',
              'source.$': '$.source',
              stage: 'curate',
              'reason.$': '$.reason',
              'dt.$': '$.dt',
              'injected.$': '$.injected',
            },
          },
        ],
      },
      ResultPath: null,
      Catch: catchAll,
      Next: 'Quarantined',
    };
    states.Quarantined = { Type: 'Succeed', Comment: 'Expected failure: the object is in quarantine/ and ops were notified' };
    // --- 通過：清空 snapshot=<dt>/ → UNLOAD / Passed: empty the snapshot prefix, then UNLOAD ---
    states.ListSnapshot = {
      Type: 'Task',
      Resource: 'arn:aws:states:::aws-sdk:s3:listObjectsV2',
      Parameters: { Bucket: bucket, 'Prefix.$': "States.Format('curated/{}/snapshot={}/', $.cfg.table, $.dt)" },
      ResultSelector: { 'count.$': '$.KeyCount', 'all.$': '$' },
      ResultPath: '$.existing',
      Catch: catchAll,
      Next: 'SnapshotExists',
    };
    states.SnapshotExists = {
      Type: 'Choice',
      Choices: [{ Variable: '$.existing.all.Contents', IsPresent: true, Next: 'DeleteSnapshot' }],
      Default: 'Unload',
    };
    states.DeleteSnapshot = {
      Type: 'Map',
      Comment: 'Rerun of the same day: UNLOAD needs an empty destination (D4)',
      ItemsPath: '$.existing.all.Contents',
      ItemSelector: { 'key.$': '$$.Map.Item.Value.Key' },
      MaxConcurrency: 5,
      ItemProcessor: {
        ProcessorConfig: { Mode: 'INLINE' },
        StartAt: 'DeleteSnapshotObject',
        States: {
          DeleteSnapshotObject: {
            Type: 'Task',
            Resource: 'arn:aws:states:::aws-sdk:s3:deleteObject',
            Parameters: { Bucket: bucket, 'Key.$': '$.key' },
            End: true,
          },
        },
      },
      ResultPath: null,
      Catch: catchAll,
      Next: 'Unload',
    };
    states.Unload = {
      Type: 'Task',
      Comment: 'Previous snapshot ∪ the day’s raw → Parquet snapshot=<dt>/',
      Resource: 'arn:aws:states:::athena:startQueryExecution.sync',
      Parameters: { 'QueryString.$': '$.cfg.unload', WorkGroup: wg },
      ResultPath: null,
      Catch: catchAll,
      Next: 'SnapshotWritten',
    };
    states.SnapshotWritten = { Type: 'Succeed' };
    states.SendToDlq = {
      Type: 'Task',
      Resource: 'arn:aws:states:::sqs:sendMessage',
      Parameters: {
        QueueUrl: props.dlq.queueUrl,
        MessageBody: { 'execution.$': '$$.Execution.Id', 'input.$': '$$.Execution.Input', 'error.$': '$.error.Error' },
      },
      ResultPath: null,
      Next: 'CurateFailed',
    };
    states.CurateFailed = { Type: 'Fail', Error: 'CurateFailed', Cause: 'See the execution history; a message was sent to the module DLQ' };
    for (const s of props.sources) {
      states[`Config_${s.source}`] = {
        Type: 'Pass',
        Parameters: { table: s.curatedTable, 'dq.$': format(s.dqSql), 'unload.$': format(s.unloadSql) },
        ResultPath: '$.cfg',
        Next: 'DqQuery',
      };
    }
    return { Comment: `Curate raw objects (${props.module})`, StartAt: 'Parse', States: states };
  }
}
