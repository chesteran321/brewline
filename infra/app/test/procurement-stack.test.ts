import { App, Tags, Validations } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { DQ_COLUMNS } from '../../../services/procurement/src/sql';
import { LambdaGuardrailsChecker } from '../lib/aspects/lambda-guardrails';
import { applyStandardTags, RequiredTagsChecker } from '../lib/aspects/required-tags';
import { ENVIRONMENTS, EnvName } from '../lib/config';
import { CurateWorkflow } from '../lib/constructs/curate-workflow';
import { EventsStack } from '../lib/stacks/events-stack';
import { SERVING_KEY } from '../../../services/procurement/src/dashboard/model';
import { DASHBOARD_SCHEDULE, FRESHNESS_SCHEDULE, ProcurementStack, SOURCE_SCHEDULES } from '../lib/stacks/procurement-stack';

function build(envName: EnvName) {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const env = ENVIRONMENTS[envName];
  const stack = new ProcurementStack(app, `brewline-${envName}-procurement`, {
    envName, lambda: env.lambda, procurement: env.procurement, env: { account: env.account, region: env.region },
  });
  Tags.of(stack).add('module', 'procurement', { priority: 200 });
  applyStandardTags(app, { env: envName, module: 'platform' });
  RequiredTagsChecker.attach(app);
  LambdaGuardrailsChecker.attach(app);
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return { app, stack, t: Template.fromStack(stack) };
}
type Stmt = { Sid?: string; Effect: string; Action: string | string[]; Resource: unknown; Condition?: Record<string, Record<string, unknown>> };
const statements = (t: Template, role: string): Stmt[] =>
  Object.entries(t.findResources('AWS::IAM::Policy'))
    .filter(([id]) => id.startsWith(role))
    .flatMap(([, p]) => p.Properties.PolicyDocument.Statement as Stmt[]);
const acts = (t: Template, role: string) => statements(t, role).flatMap((s) => ([] as string[]).concat(s.Action));
const res = (t: Template, role: string) => JSON.stringify(statements(t, role).map((s) => s.Resource));
const ruleNamed = (t: Template, name: string) => Object.values(t.findResources('AWS::Events::Rule')).find((r) => r.Properties.Name === name)!.Properties;
/** 狀態機定義（Fn::Join 的 token 換成固定字串）/ State machine definition with tokens replaced. */
function definition(t: Template): { States: Record<string, Record<string, unknown>>; StartAt: string } {
  const sm = Object.values(t.findResources('AWS::StepFunctions::StateMachine'))[0]!;
  const d = sm.Properties.DefinitionString;
  const s = typeof d === 'string' ? d : (d['Fn::Join'][1] as unknown[]).map((x) => (typeof x === 'string' ? x : 'TOKEN')).join('');
  return JSON.parse(s);
}

describe.each(['dev', 'prod'] as const)('ProcurementStack (%s)', (envName) => {
  const { app, stack, t } = build(envName);
  const cfg = ENVIRONMENTS[envName];
  // Dev 三個來源；Prod 在 IMF 書面確認前只有兩個（規格 H1）/ Dev has 3 sources; Prod 2 until IMF confirms.
  const enabled = cfg.procurement.sources;
  const curatedOf = (x: string) => ({ 'cbc-fx': 'fx_usd_twd_daily', 'open-meteo': 'origin_weather_daily', 'imf-pcps': 'coffee_price_monthly' })[x]!;
  const rawOf = (x: string) => `procurement_${x.replace('-', '_')}`;

  test('enabled sources: Dev = all three, Prod = without IMF until written confirmation; ENABLED_SOURCES matches', () => {
    expect(enabled).toEqual(envName === 'dev' ? ['cbc-fx', 'open-meteo', 'imf-pcps'] : ['cbc-fx', 'open-meteo']);
    t.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `brewline-${envName}-procurement-ingest`,
      Environment: { Variables: Match.objectLike({ ENABLED_SOURCES: enabled.join(',') }) },
    });
    if (envName === 'prod') {
      const all = JSON.stringify(t.toJSON());
      expect(all).not.toContain('imf-pcps');
      expect(all).not.toContain('coffee_price_monthly');
    }
  });

  test('ingest: standard function with a fixed role name, concurrency 1, async retries 2 → procurement-dlq; test hooks only in Dev', () => {
    t.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `brewline-${envName}-procurement-ingest`,
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      ReservedConcurrentExecutions: 1,
      Timeout: 120,
      Environment: { Variables: Match.objectLike({ ALLOW_TEST_HOOKS: envName === 'dev' ? 'true' : 'false', LAKE_BUCKET: Match.anyValue(), WORKGROUP: Match.anyValue(), EVENT_BUS_NAME: Match.anyValue() }) },
    });
    t.hasResourceProperties('AWS::IAM::Role', { RoleName: `brewline-${envName}-procurement-ingest` });
    t.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      MaximumRetryAttempts: 2,
      DestinationConfig: { OnFailure: { Destination: { 'Fn::GetAtt': [Match.stringLikeRegexp('^Dlq'), 'Arn'] } } },
    });
  });

  test('ingest IAM: write raw/cbc-fx and quarantine/cbc-fx only; Athena in the workgroup; PutEvents only with source brewline.data', () => {
    const a = acts(t, 'IngestRole');
    const r = res(t, 'IngestRole');
    expect(r).toContain('/raw/cbc-fx/*');
    expect(r).toContain('/quarantine/cbc-fx/*');
    expect(r).toContain('/raw/open-meteo/*');
    expect(r).toContain('/quarantine/open-meteo/*');
    expect(r).toContain(':workgroup/');
    const put = statements(t, 'IngestRole').find((s) => s.Sid === 'PublishDataEvents')!;
    expect(put.Condition).toEqual({ StringEquals: { 'events:source': 'brewline.data' } });
    // 反向：不能讀或刪 raw、不能寫 curated、沒有 DynamoDB、沒有萬用 s3:* / Negative.
    const rawStmts = statements(t, 'IngestRole').filter((s) => JSON.stringify(s.Resource).includes('/raw/'));
    expect(rawStmts.flatMap((s) => ([] as string[]).concat(s.Action))).toEqual(['s3:PutObject']);
    const curStmts = statements(t, 'IngestRole').filter((s) => JSON.stringify(s.Resource).includes('/curated/'));
    expect(curStmts.flatMap((s) => ([] as string[]).concat(s.Action))).toEqual(['s3:GetObject']);
    expect(a.some((x) => x.startsWith('dynamodb:'))).toBe(false);
    expect(a).not.toContain('s3:*');
    expect(a).not.toContain('s3:DeleteObject');
    expect(a).not.toContain('states:StartExecution');
  });

  test('curate state machine: Standard, logs ALL without data, X-Ray, fixed role trusted only by this state machine', () => {
    t.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      StateMachineName: `brewline-${envName}-procurement-curate`,
      StateMachineType: 'STANDARD',
      TracingConfiguration: { Enabled: true },
      LoggingConfiguration: Match.objectLike({ Level: 'ALL', IncludeExecutionData: false }),
    });
    const role = Object.values(t.findResources('AWS::IAM::Role')).find((r) => r.Properties.RoleName === `brewline-${envName}-procurement-curate`)!;
    const trust = role.Properties.AssumeRolePolicyDocument.Statement[0];
    expect(trust.Principal).toEqual({ Service: 'states.amazonaws.com' });
    expect(JSON.stringify(trust.Condition.ArnLike)).toContain(`stateMachine:brewline-${envName}-procurement-curate`);
    // 沒有 Lambda 任務 / No Lambda task in the workflow.
    expect(JSON.stringify(definition(t))).not.toContain('lambda:invoke');
  });

  test('curate IAM: explicit and narrow (no CDK task wildcards): UNLOAD can only write its own curated table', () => {
    const a = acts(t, 'CurateRole');
    const r = res(t, 'CurateRole');
    expect(a).not.toContain('s3:*');
    expect(a.filter((x) => /^glue:(Create|Update|Delete|BatchCreate|BatchDelete)/.test(x))).toEqual([]);
    expect(a).not.toContain('lambda:InvokeFunction');
    expect(r).not.toContain('arn:aws:s3:::*');
    const write = statements(t, 'CurateRole').filter((s) => ([] as string[]).concat(s.Action).includes('s3:PutObject'));
    const targets = JSON.stringify(write.map((s) => s.Resource));
    expect(targets).toContain('/curated/fx_usd_twd_daily/*');
    for (const x of enabled) expect(targets).toContain(`/curated/${curatedOf(x)}/*`);
    expect(targets).toContain('/quarantine/cbc-fx/*');
    expect(targets).toContain('/athena/*');
    expect(targets).not.toContain('/raw/');
    expect(targets).not.toContain('/curated/*');
    const del = statements(t, 'CurateRole').filter((s) => ([] as string[]).concat(s.Action).includes('s3:DeleteObject'));
    expect(JSON.stringify(del.map((s) => s.Resource))).not.toContain('/quarantine/');
  });

  test('definition: input is only the key, validated before any SQL; unknown source or bad date → DLQ', () => {
    const d = definition(t);
    expect(d.StartAt).toBe('Parse');
    const v = JSON.stringify(d.States.ValidateInput);
    expect(v).toContain('"NumericEquals":4');
    expect(v).toContain("*'*");
    expect(d.States.ValidateInput!.Default).toBe('InvalidInput');
    expect(d.States.SelectSource!.Default).toBe('InvalidInput');
    expect(d.States.InvalidInput!.Next).toBe('SendToDlq');
    // SQL 只在 Config 狀態，dt 只從 $.dt 代入 / SQL lives only in the Config state; dt comes from $.dt.
    const cfgState = JSON.stringify(d.States['Config_cbc-fx']);
    expect(cfgState).toContain("States.Format('UNLOAD (");
    expect(cfgState).toMatch(/, \$\.dt, \$\.dt, \$\.dt\)/);
    expect(cfgState).toContain('snapshot={}/');
    const weather = JSON.stringify(d.States['Config_open-meteo']);
    expect(weather).toContain('curated/origin_weather_daily/snapshot={}/');
    expect(weather).toMatch(/, \$\.dt, \$\.dt, \$\.dt\)/);
    expect((d.States.SelectSource as { Choices: Array<{ Next: string }> }).Choices.map((c) => c.Next)).toEqual(enabled.map((x) => `Config_${x}`));
    if (enabled.includes('imf-pcps')) {
      const imf = JSON.stringify(d.States['Config_imf-pcps']);
      expect(imf).toContain('curated/coffee_price_monthly/snapshot={}/');
      expect(imf).toMatch(/, \$\.dt, \$\.dt, \$\.dt\)/);
    }
  });

  test('definition: DQ order matches the service, failures move only the triggering object and publish DataQualityFailed', () => {
    const d = definition(t);
    const judge = d.States.Judge as { Choices: Array<{ Next: string }>; Default: string };
    expect(judge.Choices.map((c) => c.Next)).toEqual(DQ_COLUMNS.map(([, r]) => `Reason_${r}`));
    expect(judge.Default).toBe('ListSnapshot');
    expect(d.States.CopyToQuarantine!.Next).toBe('DeleteRaw');
    expect(JSON.stringify(d.States.DeleteRaw)).toContain('"Key.$":"$.key"');
    const pub = JSON.stringify(d.States.PublishDataQualityFailed);
    expect(pub).toContain('"Source":"brewline.data"');
    expect(pub).toContain('"DetailType":"DataQualityFailed"');
    expect(d.States.Quarantined!.Type).toBe('Succeed');
    // 通過：先清空快照前綴再 UNLOAD（D4）/ Passed: empty the snapshot prefix, then UNLOAD.
    expect(d.States.SnapshotExists!.Default).toBe('Unload');
    expect((d.States.DeleteSnapshot as { Next: string }).Next).toBe('Unload');
    // 每個 Task 都有 Catch → SendToDlq / Every task catches into the DLQ path.
    for (const [name, st] of Object.entries(d.States)) {
      if (st.Type === 'Task' && name !== 'SendToDlq') expect(JSON.stringify(st.Catch)).toContain('SendToDlq');
    }
  });

  test('intrinsic escaping: quotes and braces in SQL are escaped, the bucket is inserted after escaping', () => {
    expect(CurateWorkflow.intrinsicLiteral("a = '@@DT@@' {x}\nb", '@@DT@@', '@@B@@', 'bkt')).toBe("a = \\'{}\\' \\{x\\} b");
    expect(CurateWorkflow.intrinsicLiteral("TO 's3://@@B@@/x'", '@@DT@@', '@@B@@', '${Token[1]}')).toBe("TO \\'s3://${Token[1]}/x\\'");
  });

  test('raw rule on the DEFAULT bus: Object Created in the lake under the enabled raw/<source>/dt= only → state machine with {key}; retries 3, DLQ', () => {
    const r = ruleNamed(t, `brewline-${envName}-procurement-raw`);
    expect(r.EventBusName).toBeUndefined();
    expect(r.EventPattern.source).toEqual(['aws.s3']);
    expect(r.EventPattern['detail-type']).toEqual(['Object Created']);
    expect(r.EventPattern.detail.object.key).toEqual(enabled.map((x) => ({ prefix: `raw/${x}/dt=` })));
    expect(r.Targets[0].RetryPolicy.MaximumRetryAttempts).toBe(3);
    expect(r.Targets[0].DeadLetterConfig.Arn['Fn::GetAtt'][0]).toMatch(/^Dlq/);
    expect(r.Targets[0].InputTransformer.InputTemplate).toBe('{"key":<detail-object-key>}');
  });

  test('schedules: one per source + freshness + dashboard (P2f), Asia/Taipei, OFF, retries 2 + DLQ; role trusts the schedule GROUP', () => {
    const schedules = Object.values(t.findResources('AWS::Scheduler::Schedule')).map((s) => s.Properties);
    expect(schedules.map((s) => s.Name).sort()).toEqual([...enabled, 'freshness', 'dashboard'].map((x) => `brewline-${envName}-procurement-${x}`).sort());
    for (const s of schedules) {
      expect(s).toMatchObject({ GroupName: `brewline-${envName}-procurement`, ScheduleExpressionTimezone: 'Asia/Taipei', FlexibleTimeWindow: { Mode: 'OFF' } });
      expect(s.Target.RetryPolicy.MaximumRetryAttempts).toBe(2);
      expect(s.Target.DeadLetterConfig).toBeDefined();
    }
    expect(schedules.find((s) => s.Name.endsWith('cbc-fx'))!).toMatchObject({ ScheduleExpression: SOURCE_SCHEDULES['cbc-fx'], Target: { Input: '{"source":"cbc-fx"}' } });
    expect(schedules.find((s) => s.Name.endsWith('open-meteo'))!).toMatchObject({ ScheduleExpression: SOURCE_SCHEDULES['open-meteo'], Target: { Input: '{"source":"open-meteo"}' } });
    if (enabled.includes('imf-pcps')) {
      expect(schedules.find((s) => s.Name.endsWith('imf-pcps'))!).toMatchObject({ ScheduleExpression: 'cron(35 10 ? * MON *)', Target: { Input: '{"source":"imf-pcps"}' } });
    }
    expect(schedules.find((s) => s.Name.endsWith('freshness'))!).toMatchObject({ ScheduleExpression: FRESHNESS_SCHEDULE, Target: { Input: '{"check":"freshness"}' } });
    // P2f D1：每日 18:10 → analytics 函數；其他排程都 → 擷取函數 / 18:10 → analytics; all others → ingest.
    const dash = schedules.find((s) => s.Name.endsWith('dashboard'))!;
    expect(dash).toMatchObject({ ScheduleExpression: 'cron(10 18 * * ? *)', Target: { Input: '{"build":"dashboard"}' } });
    expect(DASHBOARD_SCHEDULE).toBe('cron(10 18 * * ? *)');
    expect(JSON.stringify(dash.Target.Arn)).toContain('AnalyticsFunction');
    for (const s of schedules.filter((x) => !x.Name.endsWith('dashboard'))) expect(JSON.stringify(s.Target.Arn)).toContain('IngestFunction');
    const role = Object.values(t.findResources('AWS::IAM::Role')).find((r) => r.Properties.RoleName === `brewline-${envName}-procurement-scheduler`)!;
    expect(JSON.stringify(role.Properties.AssumeRolePolicyDocument)).toContain(`schedule-group/brewline-${envName}-procurement`);
  });

  test('analytics (P2f D1): standard function, concurrency 1, 120 s, async retries 2 → procurement-dlq, same ENABLED_SOURCES', () => {
    t.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `brewline-${envName}-procurement-analytics`,
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      ReservedConcurrentExecutions: 1,
      Timeout: 120,
      Environment: { Variables: Match.objectLike({ ENABLED_SOURCES: enabled.join(','), ENV_NAME: envName, LAKE_BUCKET: Match.anyValue(), WORKGROUP: Match.anyValue() }) },
    });
    const invoke = Object.values(t.findResources('AWS::Lambda::EventInvokeConfig')).map((x) => x.Properties);
    expect(invoke).toHaveLength(2); // ingest＋analytics，都進 DLQ / both go to the DLQ
    for (const c of invoke) {
      expect(c.MaximumRetryAttempts).toBe(2);
      expect(c.DestinationConfig.OnFailure.Destination['Fn::GetAtt']).toEqual([expect.stringMatching(/^Dlq/), 'Arn']);
    }
    // 角色名稱固定（A3 進 bus 白名單）；A1 還不發事件 → 還不在白名單 / Fixed name; not allow-listed until A3.
    t.hasResourceProperties('AWS::IAM::Role', { RoleName: `brewline-${envName}-procurement-analytics` });
    expect(EventsStack.publisherRoleNames(envName, cfg.api.orderTests)).not.toContain(ProcurementStack.analyticsRoleName(envName));
  });

  test('analytics IAM: write only the dashboard key; read only enabled curated tables; Athena in the workgroup; nothing else', () => {
    const st = statements(t, 'AnalyticsRole');
    const a = acts(t, 'AnalyticsRole');
    const r = res(t, 'AnalyticsRole');
    const write = st.find((x) => x.Sid === 'WriteServing')!;
    expect(write.Action).toBe('s3:PutObject');
    expect(JSON.stringify(write.Resource)).toContain(`/${SERVING_KEY}`);
    expect(JSON.stringify(write.Resource)).not.toContain('*');
    // PutObject 只出現在 serving 鍵與 Athena 結果 / PutObject only on the serving key and Athena results.
    const puts = st.filter((x) => ([] as string[]).concat(x.Action).includes('s3:PutObject')).map((x) => x.Sid).sort();
    expect(puts).toEqual(['ReadWriteResults', 'WriteServing']);
    for (const x of enabled) expect(r).toContain(`/curated/${curatedOf(x)}/*`);
    expect(r).not.toContain('/raw/');
    expect(r).not.toContain('/quarantine/');
    for (const forbidden of ['s3:DeleteObject', 'events:PutEvents', 'states:StartExecution', 'lambda:InvokeFunction', 's3:*', 'glue:CreateTable', 'glue:UpdateTable']) {
      expect(a).not.toContain(forbidden);
    }
    expect(a.some((x) => x.startsWith('dynamodb:'))).toBe(false); // A3 才加 / added in A3
    const athena = st.find((x) => x.Sid === 'Athena')!;
    expect(JSON.stringify(athena.Resource)).toContain('workgroup/');
    const kms = st.find((x) => x.Sid === 'KmsViaS3')!;
    expect(kms.Condition!.StringEquals!['kms:ViaService']).toBe('s3.ap-east-2.amazonaws.com');
    if (!enabled.includes('imf-pcps')) expect(r).not.toContain('coffee_price_monthly');
  });

  test('scheduler role may invoke exactly the ingest and analytics functions', () => {
    const st = statements(t, 'SchedulerRole').filter((x) => ([] as string[]).concat(x.Action).includes('lambda:InvokeFunction'));
    expect(st.map((x) => x.Sid).sort()).toEqual(['InvokeAnalytics', 'InvokeIngest']);
  });

  test('data-quality rules on the brewline bus → ops topic with DLQ; one alarm (13th per env) wired to the topic', () => {
    for (const [name, type] of [[`brewline-${envName}-data-quality-failed`, 'DataQualityFailed'], [`brewline-${envName}-data-stale`, 'DataStale']] as const) {
      const r = ruleNamed(t, name);
      expect(r.EventBusName).toBeDefined();
      expect(r.EventPattern).toEqual({ source: ['brewline.data'], 'detail-type': [type] });
      expect(r.Targets[0].DeadLetterConfig).toBeDefined();
    }
    const alarms = Object.values(t.findResources('AWS::CloudWatch::Alarm')).map((a) => a.Properties);
    expect(alarms.map((a) => a.AlarmName)).toEqual([`brewline-${envName}-procurement-dlq-not-empty`]);
    expect(alarms[0].AlarmActions).toHaveLength(1);
    expect(alarms[0].OKActions).toHaveLength(1);
  });

  test('Glue tables: raw JSON (strings, malformed fails) and curated Parquet, projections, lineage properties (docs/12 §5)', () => {
    const tables = Object.values(t.findResources('AWS::Glue::Table')).map((x) => x.Properties);
    expect(tables.map((x) => `${x.DatabaseName}.${x.TableInput.Name}`).sort()).toEqual(
      enabled.flatMap((x) => [`brewline_curated.${curatedOf(x)}`, `brewline_raw.${rawOf(x)}`]).sort(),
    );
    for (const x of tables) {
      for (const k of ['source_id', 'source_url', 'license', 'attribution_text', 'ingested_by', 'synthetic']) expect(x.TableInput.Parameters[k]).toBeTruthy();
      expect(x.TableInput.Parameters.synthetic).toBe('false');
      expect(x.TableInput.Parameters['projection.enabled']).toBe('true');
    }
    const raw = tables.find((x) => x.TableInput.Name === 'procurement_open_meteo')!;
    expect(raw.TableInput.StorageDescriptor.SerdeInfo.Parameters['ignore.malformed.json']).toBe('false');
    expect(raw.TableInput.StorageDescriptor.Columns.every((c: { Type: string }) => c.Type === 'string')).toBe(true);
    const cur = tables.find((x) => x.TableInput.Name === 'origin_weather_daily')!;
    expect(cur.TableInput.PartitionKeys).toEqual([{ Name: 'snapshot', Type: 'string' }]);
    expect(cur.TableInput.StorageDescriptor.SerdeInfo.SerializationLibrary).toContain('ParquetHiveSerDe');
    const coffee = tables.find((x) => x.TableInput.Name === 'coffee_price_monthly');
    if (enabled.includes('imf-pcps')) {
      expect(coffee!.TableInput.StorageDescriptor.Columns.map((c: { Name: string; Type: string }) => `${c.Name}:${c.Type}`)).toEqual(['series:string', 'month:date', 'usc_per_lb:double', 'retrieved_at:timestamp']);
      expect(coffee!.TableInput.Parameters.source_id).toBe('DS-02');
      expect(coffee!.TableInput.Parameters.license).toContain('pending IMF written confirmation');
    } else expect(coffee).toBeUndefined();
  });

  test('bus allow-list (events stack) includes exactly the two procurement role names', () => {
    const names = EventsStack.publisherRoleNames(envName, cfg.api.orderTests);
    expect(names).toContain(ProcurementStack.ingestRoleName(envName));
    expect(names).toContain(ProcurementStack.curateRoleName(envName));
    expect(names.filter((n) => n.includes('procurement'))).toHaveLength(2);
  });

  test('cdk-nag and guardrails: no errors', () => {
    app.synth();
    expect(Annotations.fromStack(stack).findError('*', Match.anyValue())).toEqual([]);
  });
});
