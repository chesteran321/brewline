import { Duration, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { Construct } from 'constructs';
import { EnvName } from '../config';

/**
 * 每環境一個總覽儀表板（P3b，P3 決定 4、PR3 決定 1／3＝A）。
 * One overview dashboard per environment (P3b).
 *
 * - 儀表板免費額度是**全組織共用 3 個、每個 ≤ 50 個指標**（Price List `Global-DashboardsUsageHour-Basic`，2026-12-21）。
 *   超過 50 個指標的儀表板整個變成付費 → 這裡自訂上限 40（`OVERVIEW_METRIC_BUDGET`），單元測試斷言。
 * - 告警狀態 widget 的每個告警**保守地當成 1 個指標**計算（官方沒有說明是否計入）。
 * - 資源一律以**名稱**引用（不產生跨 stack 依賴）：DLQ、告警、狀態機在其他 stack，名稱都是固定的。
 * - The free tier is 3 dashboards org-wide with ≤ 50 metrics each; we cap at 40 and count each alarm in the
 *   alarm-status widget as one metric (conservative). Resources are referenced by their fixed names.
 */
export const OVERVIEW_METRIC_BUDGET = 40;

/** 每環境的告警（名稱去掉 `brewline-<env>-`）。新增告警時要加在這裡，`verify-ops-stack.sh` 會比對實際清單。 */
export const OVERVIEW_ALARMS = [
  'api-5xx',
  'events-stream-iterator-age',
  'events-stream-dlq-not-empty',
  'events-rule-dlq-not-empty',
  'order-lifecycle-failed',
  'order-timeout-dlq-not-empty',
  'replenish-dlq-not-empty',
  'notify-dlq-not-empty',
  'simulator-run-errors',
  'simulator-dlq-not-empty',
  'trace-projector-dlq-not-empty',
  'lake-dlq-not-empty',
  'shipment-dlq-not-empty',
  'procurement-dlq-not-empty',
] as const;

/** 每環境的 DLQ（名稱去掉 `brewline-<env>-`）。`verify-ops-stack.sh` 會比對實際的 `*-dlq` 佇列。 */
export const OVERVIEW_DLQS = [
  'events-stream-dlq',
  'events-rule-dlq',
  'order-timeout-dlq',
  'replenish-dlq',
  'notify-dlq',
  'simulator-dlq',
  'trace-projector-dlq',
  'lake-dlq',
  'shipment-dlq',
  'procurement-dlq',
] as const;

/** Step Functions 狀態機（名稱去掉 `brewline-<env>-`）。 */
export const OVERVIEW_STATE_MACHINES = ['order-lifecycle', 'procurement-curate'] as const;

export interface OverviewDashboardProps {
  readonly envName: EnvName;
  readonly apiId: string;
}

export class OverviewDashboard extends Construct {
  public readonly dashboard: cloudwatch.Dashboard;
  /** 這個儀表板引用的指標數（告警各算 1 個）/ Metrics referenced, counting each alarm as one. */
  public readonly metricCount: number;

  public static dashboardName(envName: EnvName): string {
    return `brewline-${envName}-overview`;
  }

  constructor(scope: Construct, id: string, props: OverviewDashboardProps) {
    super(scope, id);
    const { envName, apiId } = props;
    const { region, account } = Stack.of(this);
    const p = `brewline-${envName}`;
    const period = Duration.minutes(5);

    const alarms = OVERVIEW_ALARMS.map((n) =>
      cloudwatch.Alarm.fromAlarmArn(this, `Alarm-${n}`, `arn:aws:cloudwatch:${region}:${account}:alarm:${p}-${n}`),
    );

    const api = (metricName: string, statistic: string, label: string) =>
      new cloudwatch.Metric({ namespace: 'AWS/ApiGateway', metricName, dimensionsMap: { ApiId: apiId }, statistic, period, label });
    // 沒有維度 = 整個帳號、這個區域所有函數的合計（之後新增的函數自動涵蓋）/ No dimensions = account-wide.
    const lambdaAll = (metricName: string, statistic: string) =>
      new cloudwatch.Metric({ namespace: 'AWS/Lambda', metricName, statistic, period, label: `All functions ${metricName}` });
    const dlqs = OVERVIEW_DLQS.map(
      (q) =>
        new cloudwatch.Metric({
          namespace: 'AWS/SQS',
          metricName: 'ApproximateNumberOfMessagesVisible',
          dimensionsMap: { QueueName: `${p}-${q}` },
          statistic: 'Maximum',
          period,
          label: q,
        }),
    );
    const sfnFailed = OVERVIEW_STATE_MACHINES.map(
      (s) =>
        new cloudwatch.Metric({
          namespace: 'AWS/States',
          metricName: 'ExecutionsFailed',
          dimensionsMap: { StateMachineArn: `arn:aws:states:${region}:${account}:stateMachine:${p}-${s}` },
          statistic: 'Sum',
          period,
          label: s,
        }),
    );
    const ddb = (metricName: string) =>
      new cloudwatch.Metric({ namespace: 'AWS/DynamoDB', metricName, dimensionsMap: { TableName: `${p}-core` }, statistic: 'Sum', period, label: metricName });
    const iteratorAge = new cloudwatch.Metric({
      namespace: 'AWS/Lambda',
      metricName: 'IteratorAge',
      dimensionsMap: { FunctionName: `${p}-events-stream-publisher` },
      statistic: 'Maximum',
      period,
      label: 'stream publisher IteratorAge (ms)',
    });

    const apiRequests = [api('Count', 'Sum', 'requests'), api('4xx', 'Sum', '4xx'), api('5xx', 'Sum', '5xx')];
    const apiLatency = [api('Latency', 'p90', 'Latency p90 (ms)')];
    const lambda = [lambdaAll('Invocations', 'Sum'), lambdaAll('Errors', 'Sum'), lambdaAll('Throttles', 'Sum')];
    const concurrency = [lambdaAll('ConcurrentExecutions', 'Maximum')];
    const throttles = [ddb('ReadThrottleEvents'), ddb('WriteThrottleEvents')];

    this.dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: OverviewDashboard.dashboardName(envName),
      defaultInterval: Duration.days(1),
      widgets: [
        [
          new cloudwatch.TextWidget({
            markdown:
              `## BrewLine ${envName} overview\n` +
              '告警狀態是「有沒有出事」的唯一判斷（與 ops-alerts 信件相同）；以下是找原因用的圖。' +
              '單一函數的錯誤請到 Lambda 主控台或 Logs Insights 查。 / Alarms decide; the graphs help find the cause.',
            width: 24,
            height: 2,
          }),
        ],
        [new cloudwatch.AlarmStatusWidget({ title: `Alarms (${alarms.length})`, alarms, width: 24, height: 4 })],
        [
          new cloudwatch.GraphWidget({ title: 'API requests / 4xx / 5xx', left: apiRequests, width: 12 }),
          new cloudwatch.GraphWidget({ title: 'API latency p90', left: apiLatency, width: 12 }),
        ],
        [
          new cloudwatch.GraphWidget({ title: 'Lambda (all functions)', left: lambda, width: 12 }),
          new cloudwatch.GraphWidget({ title: 'Lambda concurrent executions', left: concurrency, width: 12 }),
        ],
        [new cloudwatch.GraphWidget({ title: 'DLQ messages visible', left: dlqs, width: 24 })],
        [
          new cloudwatch.GraphWidget({ title: 'Step Functions executions failed', left: sfnFailed, width: 8 }),
          new cloudwatch.GraphWidget({ title: 'DynamoDB throttle events (core table)', left: throttles, width: 8 }),
          new cloudwatch.GraphWidget({ title: 'Streams iterator age', left: [iteratorAge], width: 8 }),
        ],
      ],
    });

    this.metricCount =
      alarms.length +
      apiRequests.length +
      apiLatency.length +
      lambda.length +
      concurrency.length +
      dlqs.length +
      sfnFailed.length +
      throttles.length +
      1;
    if (this.metricCount > OVERVIEW_METRIC_BUDGET) {
      throw new Error(`overview dashboard references ${this.metricCount} metrics (budget ${OVERVIEW_METRIC_BUDGET}, free tier ≤ 50)`);
    }
  }
}
