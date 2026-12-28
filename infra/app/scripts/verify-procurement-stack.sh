#!/usr/bin/env bash
# 部署後驗證採購分析（P2e，ADR-032 D3／D8；規格 2026-12-13 §8.2）：擷取函數、排程、curate 狀態機、兩條事件規則、
# procurement-dlq＋告警、Glue 表（projection、出處屬性），以及兩個角色的政策模擬（正向＋反向）。
# Post-deploy verification of procurement analytics, including policy simulations for both roles.
#
# 以 lookup role（ReadOnlyAccess）執行：只讀，不寫任何東西 / Runs as the read-only lookup role.
# 用法 Usage: scripts/verify-procurement-stack.sh <dev|prod> <outputs.json>
set -euo pipefail

env_name="${1:?usage: verify-procurement-stack.sh <dev|prod> <outputs.json>}"
outputs="${2:?usage: verify-procurement-stack.sh <dev|prod> <outputs.json>}"
region=ap-east-2
stack="brewline-${env_name}-procurement"
# 啟用的來源＝config `procurement.sources`（Prod 自 2026-12-28 也啟用 IMF）/ Enabled sources per config.
case "$env_name" in
  dev)  want_termination_protection=false; want_hooks=true;  sources=(cbc-fx open-meteo imf-pcps) ;;
  prod) want_termination_protection=true;  want_hooks=false; sources=(cbc-fx open-meteo imf-pcps) ;;
  *) echo "unknown env: $env_name" >&2; exit 2 ;;
esac
declare -A curated_of=([cbc-fx]=fx_usd_twd_daily [open-meteo]=origin_weather_daily [imf-pcps]=coffee_price_monthly)
declare -A cron_of=([cbc-fx]='cron(35 17 ? * MON-FRI *)' [open-meteo]='cron(35 10 * * ? *)' [imf-pcps]='cron(35 10 ? * MON *)')
has_imf=false; [[ " ${sources[*]} " == *" imf-pcps "* ]] && has_imf=true
jlist() { printf '%s\n' "$@" | jq -R . | jq -sc .; }  # bash 陣列 → JSON 陣列 / bash array → JSON array

fail=0
check() { if [[ "$2" == "$3" ]]; then echo "✅ $1 = $2"; else echo "❌ $1 = $2 (expected $3)"; fail=1; fi; }
out() { jq -r --arg s "$stack" --arg k "$1" '.[$s][$k] // empty' "$outputs"; }
ssm() { aws ssm get-parameter --name "$1" --region "$region" --query Parameter.Value --output text; }

aws sts get-caller-identity --query Arn --output text
account=$(aws sts get-caller-identity --query Account --output text)
lake=$(ssm "/brewline/${env_name}/lake/bucket-name")
lake_arn="arn:aws:s3:::${lake}"
results=$(ssm "/brewline/${env_name}/lake/results-bucket-name")
workgroup=$(ssm "/brewline/${env_name}/lake/workgroup-name")
key_arn=$(ssm "/brewline/${env_name}/data/kms-key-arn")
table_arn=$(ssm "/brewline/${env_name}/data/table-arn")
bus="brewline-${env_name}"
bus_arn="arn:aws:events:${region}:${account}:event-bus/${bus}"
topic_arn=$(ssm "/brewline/${env_name}/ops/alerts-topic-arn")
dlq_arn="arn:aws:sqs:${region}:${account}:brewline-${env_name}-procurement-dlq"

# --- 1) Stack ---
check "Termination protection" "$(aws cloudformation describe-stacks --stack-name "$stack" --region "$region" \
  --query 'Stacks[0].EnableTerminationProtection' --output text | tr '[:upper:]' '[:lower:]')" "$want_termination_protection"

# --- 2) 擷取函數 / Ingest function ---
fn=$(out IngestFunctionName)
check "Ingest function name" "$fn" "brewline-${env_name}-procurement-ingest"
check "SSM ingest-function-name = output" "$(ssm "/brewline/${env_name}/procurement/ingest-function-name")" "$fn"
cfg=$(aws lambda get-function-configuration --function-name "$fn" --region "$region" --output json)
check "Ingest runtime"      "$(jq -r .Runtime <<<"$cfg")" "nodejs24.x"
check "Ingest architecture" "$(jq -c .Architectures <<<"$cfg")" '["arm64"]'
check "Ingest tracing"      "$(jq -r .TracingConfig.Mode <<<"$cfg")" "Active"
check "Ingest timeout (s)"  "$(jq -r .Timeout <<<"$cfg")" "120"
check "Ingest role name"    "$(jq -r '.Role | split("/") | last' <<<"$cfg")" "brewline-${env_name}-procurement-ingest"
# 唯讀角色看不到環境變數的值（§10.22 教訓）→ 看得到才判定 / Environment values may be hidden from this role.
hooks=$(jq -r '.Environment.Variables.ALLOW_TEST_HOOKS // empty' <<<"$cfg")
if [[ -n "$hooks" ]]; then check "Ingest ALLOW_TEST_HOOKS" "$hooks" "$want_hooks"
else echo "ℹ️  Ingest ALLOW_TEST_HOOKS: environment not visible to this role (covered by unit tests and the P3 Prod check)"; fi
check "Ingest reserved concurrency" "$(aws lambda get-function-concurrency --function-name "$fn" --region "$region" \
  --query ReservedConcurrentExecutions --output text)" "1"
eic=$(aws lambda get-function-event-invoke-config --function-name "$fn" --region "$region" --output json)
check "Ingest async retries" "$(jq -r .MaximumRetryAttempts <<<"$eic")" "2"
check "Ingest async on-failure → DLQ" "$(jq -r '.DestinationConfig.OnFailure.Destination // "none"' <<<"$eic")" "$dlq_arn"

# --- 3) 排程 / Schedules ---
group="brewline-${env_name}-procurement"
names=$(aws scheduler list-schedules --group-name "$group" --region "$region" --output json | jq -c '[.Schedules[].Name] | sort')
want_names=(); for s in "${sources[@]}" freshness dashboard; do want_names+=("brewline-${env_name}-procurement-${s}"); done
check "Schedules in group" "$names" "$(jlist "${want_names[@]}" | jq -c sort)"
afn="brewline-${env_name}-procurement-analytics"
for s in "${sources[@]}" freshness dashboard; do
  sc=$(aws scheduler get-schedule --group-name "$group" --name "brewline-${env_name}-procurement-${s}" --region "$region" --output json)
  # 儀表板排程 → analytics 函數（P2f D1）；其他 → 擷取函數 / dashboard → analytics; the rest → ingest.
  if [[ "$s" == dashboard ]]; then want_fn="$afn"; else want_fn="$fn"; fi
  check "Schedule ${s} state"    "$(jq -r .State <<<"$sc")" "ENABLED"
  check "Schedule ${s} timezone" "$(jq -r .ScheduleExpressionTimezone <<<"$sc")" "Asia/Taipei"
  check "Schedule ${s} window"   "$(jq -r .FlexibleTimeWindow.Mode <<<"$sc")" "OFF"
  check "Schedule ${s} target"   "$(jq -r '.Target.Arn | endswith(":function:'"$want_fn"'")' <<<"$sc")" "true"
  check "Schedule ${s} retries"  "$(jq -r .Target.RetryPolicy.MaximumRetryAttempts <<<"$sc")" "2"
  check "Schedule ${s} DLQ"      "$(jq -r '.Target.DeadLetterConfig.Arn // "none"' <<<"$sc")" "$dlq_arn"
done
# 時間與輸入（A2 補上 freshness，A1 漏驗）/ Expression and input per schedule (A2 adds freshness, missed in A1).
sched=(); for s in "${sources[@]}"; do sched+=("${s}|${cron_of[$s]}|{\"source\":\"${s}\"}"); done
for e in "${sched[@]}" 'freshness|cron(45 11 * * ? *)|{"check":"freshness"}' 'dashboard|cron(10 18 * * ? *)|{"build":"dashboard"}'; do
  IFS='|' read -r s want_expr want_input <<<"$e"
  sc=$(aws scheduler get-schedule --group-name "$group" --name "brewline-${env_name}-procurement-${s}" --region "$region" --output json)
  check "Schedule ${s} expression" "$(jq -r .ScheduleExpression <<<"$sc")" "$want_expr"
  check "Schedule ${s} input"      "$(jq -c '.Target.Input | fromjson' <<<"$sc")" "$want_input"
done
srole=$(aws iam get-role --role-name "brewline-${env_name}-procurement-scheduler" --output json)
check "Scheduler role trusts the schedule GROUP" "$(jq -r '[.Role.AssumeRolePolicyDocument.Statement[].Condition.StringEquals["aws:SourceArn"]] | flatten | first' <<<"$srole")" \
  "arn:aws:scheduler:${region}:${account}:schedule-group/${group}"

# --- 4) curate 狀態機 / Curate state machine ---
sm_arn=$(out CurateStateMachineArn)
check "SSM curate-state-machine-arn = output" "$(ssm "/brewline/${env_name}/procurement/curate-state-machine-arn")" "$sm_arn"
sm=$(aws stepfunctions describe-state-machine --state-machine-arn "$sm_arn" --region "$region" --output json)
check "State machine type" "$(jq -r .type <<<"$sm")" "STANDARD"
check "State machine tracing" "$(jq -r .tracingConfiguration.enabled <<<"$sm")" "true"
check "State machine log level" "$(jq -r .loggingConfiguration.level <<<"$sm")" "ALL"
check "State machine logs exclude data" "$(jq -r .loggingConfiguration.includeExecutionData <<<"$sm")" "false"
check "State machine role" "$(jq -r '.roleArn | split("/") | last' <<<"$sm")" "brewline-${env_name}-procurement-curate"
def=$(jq -r .definition <<<"$sm")
check "Definition: no Lambda task" "$(jq '[.. | objects | select(.Resource? and (.Resource | tostring | test("lambda")))] | length' <<<"$def")" "0"
check "Definition: input validated before SQL" "$(jq -r '.States.ValidateInput.Default' <<<"$def")" "InvalidInput"
check "Definition: cbc-fx UNLOAD into snapshot=<dt>/" "$(jq -r '.States["Config_cbc-fx"].Parameters["unload.$"] | contains("curated/fx_usd_twd_daily/snapshot={}/")' <<<"$def")" "true"
for s in "${sources[@]}"; do
  [[ "$s" == cbc-fx ]] && continue
  check "Definition: ${s} UNLOAD into snapshot=<dt>/" "$(jq -r --arg c "Config_${s}" --arg t "curated/${curated_of[$s]}/snapshot={}/" '.States[$c].Parameters["unload.$"] | contains($t)' <<<"$def")" "true"
done
routes=(); for s in "${sources[@]}"; do routes+=("Config_${s}"); done
check "Definition: sources routed" "$(jq -c '[.States.SelectSource.Choices[].Next]' <<<"$def")" "$(jlist "${routes[@]}")"
check "Definition: every task catches → SendToDlq" "$(jq '[.States | to_entries[] | select(.value.Type == "Task" and .key != "SendToDlq" and ((.value.Catch // []) | map(.Next) | index("SendToDlq") | not))] | length' <<<"$def")" "0"
# 最近 24 小時（只顯示）；部署後才判定失敗數 / Last 24 h for information; failures judged only after this deploy.
failed=$(aws stepfunctions list-executions --state-machine-arn "$sm_arn" --status-filter FAILED --max-results 50 --region "$region" --output json | jq '.executions | length')
echo "ℹ️  Curate executions FAILED (latest 50) = ${failed}"

# --- 5) 規則 / Rules ---
rule=$(aws events describe-rule --name "brewline-${env_name}-procurement-raw" --region "$region" --output json)
check "Raw rule on the default bus" "$(jq -r .EventBusName <<<"$rule")" "default"
pat=$(jq -r .EventPattern <<<"$rule")
check "Raw rule bucket = lake" "$(jq -c .detail.bucket.name <<<"$pat")" "[\"${lake}\"]"
check "Raw rule key prefixes" "$(jq -c .detail.object.key <<<"$pat")" "$(jlist "${sources[@]}" | jq -c 'map({prefix: "raw/\(.)/dt="})')"
tgt=$(aws events list-targets-by-rule --rule "brewline-${env_name}-procurement-raw" --region "$region" --output json)
check "Raw rule target = state machine" "$(jq -r '.Targets[0].Arn' <<<"$tgt")" "$sm_arn"
check "Raw rule target input" "$(jq -r '.Targets[0].InputTransformer.InputTemplate' <<<"$tgt")" '{"key":<detail-object-key>}'
check "Raw rule DLQ" "$(jq -r '.Targets[0].DeadLetterConfig.Arn // "none"' <<<"$tgt")" "$dlq_arn"
# P2f A3：green-lot-aging（source brewline.procurement）/ A3 adds green-lot-aging.
declare -A rule_source=([data-quality-failed]=brewline.data [data-stale]=brewline.data [green-lot-aging]=brewline.procurement)
for r in data-quality-failed data-stale green-lot-aging; do
  rr=$(aws events describe-rule --name "brewline-${env_name}-${r}" --event-bus-name "$bus" --region "$region" --output json)
  check "Rule ${r} source" "$(jq -r '.EventPattern | fromjson | .source[0]' <<<"$rr")" "${rule_source[$r]}"
  rt=$(aws events list-targets-by-rule --rule "brewline-${env_name}-${r}" --event-bus-name "$bus" --region "$region" --output json)
  check "Rule ${r} → ops topic" "$(jq -r '.Targets[0].Arn' <<<"$rt")" "$topic_arn"
  check "Rule ${r} DLQ" "$(jq -r '.Targets[0].DeadLetterConfig.Arn // "none"' <<<"$rt")" "$dlq_arn"
done

# --- 6) DLQ＋告警 / DLQ and alarm ---
dlq=$(aws sqs get-queue-attributes --queue-url "$(out DlqUrl)" --region "$region" \
  --attribute-names SqsManagedSseEnabled ApproximateNumberOfMessages Policy --output json)
check "DLQ SSE-SQS" "$(jq -r .Attributes.SqsManagedSseEnabled <<<"$dlq")" "true"
check "DLQ empty"   "$(jq -r .Attributes.ApproximateNumberOfMessages <<<"$dlq")" "0"
check "DLQ TLS only" "$(jq -r '.Attributes.Policy | fromjson | [.Statement[] | select(.Effect == "Deny" and .Condition.Bool["aws:SecureTransport"] == "false")] | length > 0' <<<"$dlq")" "true"
alarm=$(aws cloudwatch describe-alarms --alarm-names "brewline-${env_name}-procurement-dlq-not-empty" --region "$region" --output json)
check "DLQ alarm exists" "$(jq '.MetricAlarms | length' <<<"$alarm")" "1"
check "DLQ alarm → ops topic" "$(jq -r '.MetricAlarms[0].AlarmActions[0] // "none"' <<<"$alarm")" "$topic_arn"
check "DLQ alarm OK → ops topic" "$(jq -r '.MetricAlarms[0].OKActions[0] // "none"' <<<"$alarm")" "$topic_arn"

# --- 7) Glue 表 / Glue tables ---
tables=(); for s in "${sources[@]}"; do
  tables+=("brewline_raw procurement_${s//-/_} dt raw/${s}/" "brewline_curated ${curated_of[$s]} snapshot curated/${curated_of[$s]}/")
done
for t in "${tables[@]}"; do
  read -r db tb key prefix <<<"$t"
  gt=$(aws glue get-table --database-name "$db" --name "$tb" --region "$region" --query Table --output json)
  check "${db}.${tb} projection" "$(jq -r '.Parameters."projection.enabled"' <<<"$gt")" "true"
  check "${db}.${tb} location template" "$(jq -r '.Parameters."storage.location.template"' <<<"$gt")" "s3://${lake}/${prefix}${key}=\${${key}}/"
  for p in source_id source_url license attribution_text ingested_by; do
    check "${db}.${tb} lineage ${p} present" "$(jq -r --arg p "$p" '(.Parameters[$p] // "") | length > 0' <<<"$gt")" "true"
  done
  check "${db}.${tb} synthetic" "$(jq -r .Parameters.synthetic <<<"$gt")" "false"
done
check "raw table: malformed JSON fails" "$(aws glue get-table --database-name brewline_raw --name procurement_cbc_fx --region "$region" \
  --query 'Table.StorageDescriptor.SerdeInfo.Parameters."ignore.malformed.json"' --output text)" "false"

# P2f A4：天氣基準（open-meteo 啟用的環境）/ Weather baseline tables where open-meteo is enabled.
weather_on=false; for s in "${sources[@]}"; do [[ "$s" == open-meteo ]] && weather_on=true; done
if $weather_on; then
  gt=$(aws glue get-table --database-name brewline_raw --name procurement_open_meteo_baseline --region "$region" --query Table --output json)
  check "baseline raw table location template" "$(jq -r '.Parameters."storage.location.template"' <<<"$gt")" "s3://${lake}/raw/open-meteo-baseline/dt=\${dt}/"
  check "baseline raw table source_id" "$(jq -r .Parameters.source_id <<<"$gt")" "DS-03"
  gt=$(aws glue get-table --database-name brewline_analytics --name origin_precip_normals --region "$region" --query Table --output json)
  check "normals table location" "$(jq -r .StorageDescriptor.Location <<<"$gt")" "s3://${lake}/analytics/origin_precip_normals/"
  check "normals table columns" "$(jq -c '[.StorageDescriptor.Columns[] | "\(.Name):\(.Type)"]' <<<"$gt")" '["lot_id:string","month_day:string","normal_30d_mm:decimal(12,4)","years:int"]'
  check "normals table partitions" "$(jq -r '(.PartitionKeys // []) | length' <<<"$gt")" "0"
  # curate 規則不會比對到 baseline 前綴 / The curate rule never matches the baseline prefix.
  # 先把每個前綴存成 $p：在 `"…" | startswith(.)` 裡 `.` 已經變成左邊的字串本身（2026-12-17 Dev 部署驗證誤判 3 筆）。
  # Bind each prefix to $p first: inside `"…" | startswith(.)` the dot is the string itself (false positives on 2026-12-17).
  check "curate rule excludes raw/open-meteo-baseline/" "$(aws events describe-rule --name "brewline-${env_name}-procurement-raw" --region "$region" \
    --query EventPattern --output text | jq -r '[.detail.object.key[].prefix | . as $p | select("raw/open-meteo-baseline/dt=x" | startswith($p))] | length')" "0"
fi

# --- 8) 擷取角色：政策模擬 / Ingest role: policy simulation ---
sim() {  # sim <role-arn> <action> <resource> [context-entries...]
  local role=$1 a=$2 res=$3; shift 3
  aws iam simulate-principal-policy --policy-source-arn "$role" --action-names "$a" --resource-arns "$res" "$@" \
    --query 'EvaluationResults[0].EvalDecision' --output text
}
irole=$(jq -r .Role <<<"$cfg")
src_ctx="ContextKeyName=events:source,ContextKeyValues=brewline.data,ContextKeyType=string"
check "Ingest PutObject raw/cbc-fx/"            "$(sim "$irole" s3:PutObject "${lake_arn}/raw/cbc-fx/dt=2026-12-14/0935-abc.jsonl.gz")" "allowed"
check "Ingest PutObject quarantine/cbc-fx/"     "$(sim "$irole" s3:PutObject "${lake_arn}/quarantine/cbc-fx/dt=2026-12-14/0935-abc.json")" "allowed"
check "Ingest PutObject raw/open-meteo/"        "$(sim "$irole" s3:PutObject "${lake_arn}/raw/open-meteo/dt=2026-12-14/1035-abc.jsonl.gz")" "allowed"
check "Ingest Athena in workgroup"              "$(sim "$irole" athena:StartQueryExecution "arn:aws:athena:${region}:${account}:workgroup/${workgroup}")" "allowed"
check "Ingest PutEvents brewline.data"          "$(sim "$irole" events:PutEvents "$bus_arn" --context-entries "$src_ctx")" "allowed"
check "Ingest GetObject raw/ (neg)"             "$(sim "$irole" s3:GetObject "${lake_arn}/raw/cbc-fx/dt=2026-12-14/x")" "implicitDeny"
check "Ingest DeleteObject raw/ (neg)"          "$(sim "$irole" s3:DeleteObject "${lake_arn}/raw/cbc-fx/dt=2026-12-14/x")" "implicitDeny"
check "Ingest PutObject curated/ (neg)"         "$(sim "$irole" s3:PutObject "${lake_arn}/curated/fx_usd_twd_daily/snapshot=2026-12-14/x")" "implicitDeny"
if $weather_on; then  # A4
  check "Ingest PutObject raw/open-meteo-baseline/ (A4)" "$(sim "$irole" s3:PutObject "${lake_arn}/raw/open-meteo-baseline/dt=2026-12-17/L-2026-001-abc.jsonl.gz")" "allowed"
  check "Ingest PutObject analytics/ normals (neg)"      "$(sim "$irole" s3:PutObject "${lake_arn}/analytics/origin_precip_normals/x.parquet")" "implicitDeny"
fi
check "Ingest PutObject raw/events/ (neg)"      "$(sim "$irole" s3:PutObject "${lake_arn}/raw/events/dt=2026-12-14/x")" "implicitDeny"
check "Ingest Athena primary (neg)"             "$(sim "$irole" athena:StartQueryExecution "arn:aws:athena:${region}:${account}:workgroup/primary")" "implicitDeny"
check "Ingest PutEvents other source (neg)"     "$(sim "$irole" events:PutEvents "$bus_arn" --context-entries "ContextKeyName=events:source,ContextKeyValues=brewline.ordering,ContextKeyType=string")" "implicitDeny"
check "Ingest DynamoDB GetItem (neg)"           "$(sim "$irole" dynamodb:GetItem "$table_arn")" "implicitDeny"
check "Ingest KMS direct (neg)"                 "$(sim "$irole" kms:Decrypt "$key_arn")" "implicitDeny"

# --- 9) curate 角色：政策模擬 / Curate role: policy simulation ---
crole="arn:aws:iam::${account}:role/brewline-${env_name}-procurement-curate"
check "Curate GetObject raw/cbc-fx/"            "$(sim "$crole" s3:GetObject "${lake_arn}/raw/cbc-fx/dt=2026-12-14/x")" "allowed"
check "Curate DeleteObject raw/cbc-fx/ (move)"  "$(sim "$crole" s3:DeleteObject "${lake_arn}/raw/cbc-fx/dt=2026-12-14/x")" "allowed"
check "Curate PutObject curated table"          "$(sim "$crole" s3:PutObject "${lake_arn}/curated/fx_usd_twd_daily/snapshot=2026-12-14/x")" "allowed"
check "Curate PutObject quarantine/cbc-fx/"     "$(sim "$crole" s3:PutObject "${lake_arn}/quarantine/cbc-fx/dt=2026-12-14/x")" "allowed"
check "Curate DeleteObject raw/open-meteo/"     "$(sim "$crole" s3:DeleteObject "${lake_arn}/raw/open-meteo/dt=2026-12-14/x")" "allowed"
check "Curate PutObject weather table"          "$(sim "$crole" s3:PutObject "${lake_arn}/curated/origin_weather_daily/snapshot=2026-12-14/x")" "allowed"
# IMF：啟用的環境有權限；未啟用時沒有任何 IMF 權限、排程、表（P4）/ IMF: allowed where enabled; nothing at all otherwise (P4).
if $has_imf; then want_imf=allowed; else want_imf=implicitDeny; fi
check "Ingest PutObject raw/imf-pcps/ (${want_imf})"   "$(sim "$irole" s3:PutObject "${lake_arn}/raw/imf-pcps/dt=2026-12-14/x")" "$want_imf"
check "Curate PutObject coffee table (${want_imf})"   "$(sim "$crole" s3:PutObject "${lake_arn}/curated/coffee_price_monthly/snapshot=2026-12-14/x")" "$want_imf"
if ! $has_imf; then
  # 不存在要看到 EntityNotFoundException（AccessDenied 不算「不存在」）/ Must be EntityNotFound, not AccessDenied.
  gerr=$(aws glue get-table --database-name brewline_raw --name procurement_imf_pcps --region "$region" 2>&1 >/dev/null || true)
  check "No IMF Glue table (P4)" "$(grep -o EntityNotFoundException <<<"$gerr" | head -1)" "EntityNotFoundException"
fi
check "Curate PutObject results athena/"        "$(sim "$crole" s3:PutObject "arn:aws:s3:::${results}/athena/x")" "allowed"
check "Curate PutEvents brewline.data"          "$(sim "$crole" events:PutEvents "$bus_arn" --context-entries "$src_ctx")" "allowed"
check "Curate SendMessage DLQ"                  "$(sim "$crole" sqs:SendMessage "$dlq_arn")" "allowed"
check "Curate DeleteObject raw/events/ (neg)"   "$(sim "$crole" s3:DeleteObject "${lake_arn}/raw/events/dt=2026-12-14/x")" "implicitDeny"
check "Curate PutObject other curated (neg)"    "$(sim "$crole" s3:PutObject "${lake_arn}/curated/order_events/x")" "implicitDeny"
check "Curate PutObject raw/ (neg)"             "$(sim "$crole" s3:PutObject "${lake_arn}/raw/cbc-fx/dt=2026-12-14/x")" "implicitDeny"
check "Curate DeleteObject quarantine/ (neg)"   "$(sim "$crole" s3:DeleteObject "${lake_arn}/quarantine/cbc-fx/x")" "implicitDeny"
check "Curate Glue CreateTable (neg)"           "$(sim "$crole" glue:CreateTable "arn:aws:glue:${region}:${account}:table/brewline_curated/x")" "implicitDeny"
check "Curate lambda:InvokeFunction (neg)"      "$(sim "$crole" lambda:InvokeFunction "arn:aws:lambda:${region}:${account}:function:x")" "implicitDeny"
check "Curate Athena primary (neg)"             "$(sim "$crole" athena:StartQueryExecution "arn:aws:athena:${region}:${account}:workgroup/primary")" "implicitDeny"

# --- 9b) 儀表板預先計算（P2f A1）/ Dashboard pre-computation ---
check "Analytics function name" "$(out AnalyticsFunctionName)" "$afn"
check "SSM analytics-function-name = output" "$(ssm "/brewline/${env_name}/procurement/analytics-function-name")" "$afn"
acfg=$(aws lambda get-function-configuration --function-name "$afn" --region "$region" --output json)
check "Analytics runtime"      "$(jq -r .Runtime <<<"$acfg")" "nodejs24.x"
check "Analytics architecture" "$(jq -c .Architectures <<<"$acfg")" '["arm64"]'
check "Analytics tracing"      "$(jq -r .TracingConfig.Mode <<<"$acfg")" "Active"
check "Analytics timeout (s)"  "$(jq -r .Timeout <<<"$acfg")" "120"
check "Analytics role name"    "$(jq -r '.Role | split("/") | last' <<<"$acfg")" "$afn"
check "Analytics reserved concurrency" "$(aws lambda get-function-concurrency --function-name "$afn" --region "$region" \
  --query ReservedConcurrentExecutions --output text)" "1"
aeic=$(aws lambda get-function-event-invoke-config --function-name "$afn" --region "$region" --output json)
check "Analytics async retries" "$(jq -r .MaximumRetryAttempts <<<"$aeic")" "2"
check "Analytics async on-failure → DLQ" "$(jq -r '.DestinationConfig.OnFailure.Destination // "none"' <<<"$aeic")" "$dlq_arn"
arole=$(jq -r .Role <<<"$acfg")
serving="${lake_arn}/analytics/serving/procurement/dashboard.json"
check "Analytics PutObject dashboard.json"             "$(sim "$arole" s3:PutObject "$serving")" "allowed"
check "Analytics GetObject dashboard.json (A3)"        "$(sim "$arole" s3:GetObject "$serving")" "allowed"
check "Analytics GetObject curated fx"                 "$(sim "$arole" s3:GetObject "${lake_arn}/curated/fx_usd_twd_daily/snapshot=2026-12-15/x")" "allowed"
check "Analytics Athena in workgroup"                  "$(sim "$arole" athena:StartQueryExecution "arn:aws:athena:${region}:${account}:workgroup/${workgroup}")" "allowed"
check "Analytics PutObject other serving key (neg)"    "$(sim "$arole" s3:PutObject "${lake_arn}/analytics/serving/procurement/other.json")" "implicitDeny"
check "Analytics PutObject curated/ (neg)"             "$(sim "$arole" s3:PutObject "${lake_arn}/curated/fx_usd_twd_daily/snapshot=2026-12-15/x")" "implicitDeny"
check "Analytics GetObject raw/ (neg)"                 "$(sim "$arole" s3:GetObject "${lake_arn}/raw/cbc-fx/dt=2026-12-15/x")" "implicitDeny"
check "Analytics DeleteObject dashboard.json (neg)"    "$(sim "$arole" s3:DeleteObject "$serving")" "implicitDeny"
check "Analytics Athena primary (neg)"                 "$(sim "$arole" athena:StartQueryExecution "arn:aws:athena:${region}:${account}:workgroup/primary")" "implicitDeny"
check "Analytics GetObject other serving key (neg)"    "$(sim "$arole" s3:GetObject "${lake_arn}/analytics/serving/procurement/other.json")" "implicitDeny"
check "Analytics KMS direct (neg)"                     "$(sim "$arole" kms:Decrypt "$key_arn")" "implicitDeny"
check "Analytics GetObject coffee (${want_imf})"       "$(sim "$arole" s3:GetObject "${lake_arn}/curated/coffee_price_monthly/snapshot=2026-12-15/x")" "$want_imf"

# --- 9c) 生豆老化（P2f A3）：只讀 DynamoDB（兩種 Query，Select＋欄位白名單）、只發 brewline.procurement ---
# Green-lot aging: two Queries with Select and attribute allow-lists; publishes brewline.procurement only.
# 欄位清單＝services/shipment/src/edge-attributes.ts、services/procurement/src/dashboard/aging-repo.ts META_ATTRIBUTES。
lk() { echo "ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=$1,ContextKeyType=stringList"; }
sel() { echo "ContextKeyName=dynamodb:Select,ContextKeyValues=$1,ContextKeyType=string"; }
attrs() { echo "ContextKeyName=dynamodb:Attributes,ContextKeyValues=$1,ContextKeyType=stringList"; }
edge_attrs='pk,sk,entity,shipment_id,planned_departure,pol,pod,status,synthetic'
meta_attrs='pk,sk,ata,status,synthetic'
proc_ctx="ContextKeyName=events:source,ContextKeyValues=brewline.procurement,ContextKeyType=string"
q() { sim "$arole" dynamodb:Query "$table_arn" --context-entries "$@"; }
check "Analytics Query LOT# edge attributes"           "$(q "$(lk 'LOT#L-2026-004')" "$(sel SPECIFIC_ATTRIBUTES)" "$(attrs "$edge_attrs")")" "allowed"
check "Analytics Query SHIP# META attributes"          "$(q "$(lk 'SHIP#sh_x')" "$(sel SPECIFIC_ATTRIBUTES)" "$(attrs "$meta_attrs")")" "allowed"
check "Analytics PutEvents brewline.procurement"       "$(sim "$arole" events:PutEvents "$bus_arn" --context-entries "$proc_ctx")" "allowed"
check "Analytics Query LOT# without Select (neg)"      "$(q "$(lk 'LOT#L-2026-004')" "$(attrs "$edge_attrs")")" "implicitDeny"
check "Analytics Query LOT# ALL_ATTRIBUTES (neg)"      "$(q "$(lk 'LOT#L-2026-004')" "$(sel ALL_ATTRIBUTES)")" "implicitDeny"
check "Analytics Query SHIP# booking ref (neg)"        "$(q "$(lk 'SHIP#sh_x')" "$(sel SPECIFIC_ATTRIBUTES)" "$(attrs "pk,sk,ata,carrier_booking_reference")")" "implicitDeny"
check "Analytics Query SHIP# edge attributes (neg)"    "$(q "$(lk 'SHIP#sh_x')" "$(sel SPECIFIC_ATTRIBUTES)" "$(attrs "pk,sk,shipment_id")")" "implicitDeny"
check "Analytics Query TENANT# (neg)"                  "$(q "$(lk 'TENANT#t_x')" "$(sel SPECIFIC_ATTRIBUTES)" "$(attrs "pk,sk,status")")" "implicitDeny"
check "Analytics Query an index (neg)"                 "$(sim "$arole" dynamodb:Query "${table_arn}/index/gsi1" --context-entries "$(lk 'LOT#L-2026-004')" "$(sel SPECIFIC_ATTRIBUTES)" "$(attrs "$edge_attrs")")" "implicitDeny"
check "Analytics GetItem SHIP# (neg, Query only)"      "$(sim "$arole" dynamodb:GetItem "$table_arn" --context-entries "$(lk 'SHIP#sh_x')" "$(attrs "$meta_attrs")")" "implicitDeny"
check "Analytics PutItem (neg)"                        "$(sim "$arole" dynamodb:PutItem "$table_arn" --context-entries "$(lk 'LOT#L-2026-004')")" "implicitDeny"
check "Analytics Scan (neg)"                           "$(sim "$arole" dynamodb:Scan "$table_arn")" "explicitDeny"
check "Analytics PutEvents brewline.data (neg)"        "$(sim "$arole" events:PutEvents "$bus_arn" --context-entries "$src_ctx")" "implicitDeny"

# --- 9d) 天氣基準（P2f A4）：讀 raw baseline、基準表前綴可刪可寫，其他前綴都不行 ---
# Weather normals: read the raw baseline; delete/write only under the normals prefix.
if $weather_on; then
  nobj="${lake_arn}/analytics/origin_precip_normals/20261217_x.parquet"
  lsp() { echo "ContextKeyName=s3:prefix,ContextKeyValues=$1,ContextKeyType=string"; }
  check "Analytics GetObject raw baseline"               "$(sim "$arole" s3:GetObject "${lake_arn}/raw/open-meteo-baseline/dt=2026-12-17/L-2026-001-abc.jsonl.gz")" "allowed"
  check "Analytics PutObject normals"                    "$(sim "$arole" s3:PutObject "$nobj")" "allowed"
  check "Analytics DeleteObject normals"                 "$(sim "$arole" s3:DeleteObject "$nobj")" "allowed"
  check "Analytics ListBucket normals prefix"            "$(sim "$arole" s3:ListBucket "$lake_arn" --context-entries "$(lsp analytics/origin_precip_normals/)")" "allowed"
  check "Analytics ListBucket baseline prefix"           "$(sim "$arole" s3:ListBucket "$lake_arn" --context-entries "$(lsp raw/open-meteo-baseline/dt=2026-12-17/)")" "allowed"
  # Athena UNLOAD 寫入前檢查不帶斜線的目的地鍵 / Athena checks the destination key without its trailing slash.
  check "Analytics GetObject normals root key"           "$(sim "$arole" s3:GetObject "${lake_arn}/analytics/origin_precip_normals")" "allowed"
  check "Analytics ListBucket normals root prefix"       "$(sim "$arole" s3:ListBucket "$lake_arn" --context-entries "$(lsp analytics/origin_precip_normals)")" "allowed"
  check "Analytics PutObject normals root key (neg)"     "$(sim "$arole" s3:PutObject "${lake_arn}/analytics/origin_precip_normals")" "implicitDeny"
  check "Analytics DeleteObject normals root key (neg)"  "$(sim "$arole" s3:DeleteObject "${lake_arn}/analytics/origin_precip_normals")" "implicitDeny"
  check "Analytics GetObject analytics/origin_precip_normals_x (neg)" "$(sim "$arole" s3:GetObject "${lake_arn}/analytics/origin_precip_normals_x")" "implicitDeny"
  check "Analytics Glue GetTable normals"                "$(sim "$arole" glue:GetTable "arn:aws:glue:${region}:${account}:table/brewline_analytics/origin_precip_normals")" "allowed"
  check "Analytics GetObject daily raw/open-meteo (neg)" "$(sim "$arole" s3:GetObject "${lake_arn}/raw/open-meteo/dt=2026-12-17/x")" "implicitDeny"
  check "Analytics DeleteObject dashboard.json (neg)"    "$(sim "$arole" s3:DeleteObject "$serving")" "implicitDeny"
  check "Analytics DeleteObject curated (neg)"           "$(sim "$arole" s3:DeleteObject "${lake_arn}/curated/origin_weather_daily/snapshot=2026-12-17/x")" "implicitDeny"
  check "Analytics DeleteObject raw baseline (neg)"      "$(sim "$arole" s3:DeleteObject "${lake_arn}/raw/open-meteo-baseline/dt=2026-12-17/x")" "implicitDeny"
  check "Analytics PutObject other analytics/ (neg)"     "$(sim "$arole" s3:PutObject "${lake_arn}/analytics/other/x.parquet")" "implicitDeny"
  check "Analytics ListBucket raw/ (neg)"                "$(sim "$arole" s3:ListBucket "$lake_arn" --context-entries "$(lsp raw/open-meteo/)")" "implicitDeny"
  check "Analytics Glue GetTable other analytics (neg)"  "$(sim "$arole" glue:GetTable "arn:aws:glue:${region}:${account}:table/brewline_analytics/other")" "implicitDeny"
fi
# 內容要 kms:Decrypt，唯讀角色沒有（verify-lake-stack.sh #19）→ 只看物件中繼資料；內容由單元測試與手動 M1 檢查。
# Reading the content needs kms:Decrypt, which this role lacks: check metadata only (content: unit tests + manual M1).
herr=$(aws s3api head-object --bucket "$lake" --key analytics/serving/procurement/dashboard.json --region "$region" --output json 2>&1) && hrc=0 || hrc=$?
if [[ $hrc -eq 0 ]]; then
  check "dashboard.json SSE" "$(jq -r .ServerSideEncryption <<<"$herr")" "aws:kms"
  check "dashboard.json KMS key = data CMK" "$(jq -r .SSEKMSKeyId <<<"$herr")" "$key_arn"
  check "dashboard.json content type" "$(jq -r .ContentType <<<"$herr")" "application/json; charset=utf-8"
  check "dashboard.json size < 1 MB" "$(jq -r '.ContentLength < 1048576' <<<"$herr")" "true"
  echo "ℹ️  dashboard.json last modified: $(jq -r .LastModified <<<"$herr")"
elif grep -q '(404)' <<<"$herr"; then
  echo "⏭  No dashboard.json yet (first build: 18:10 Asia/Taipei or a manual invoke, spec M1)"
elif grep -q '(403)' <<<"$herr"; then
  # 「看不到」不等於「不存在」：這個角色不是使用者，判定交給手動 M1 / Forbidden is not "absent": leave it to M1.
  echo "ℹ️  dashboard.json metadata not visible to this role (403); checked manually in M1"
else check "dashboard.json head-object" "error: ${herr:0:80}" "200, 403 or 404"; fi

# --- 10) 有快照時：最新快照存在（沒有就略過）/ Latest snapshot, when there is one ---
for s in "${sources[@]}"; do
  tb=${curated_of[$s]}
  snap=$(aws s3api list-objects-v2 --bucket "$lake" --prefix "curated/${tb}/" --delimiter / --region "$region" --output json \
    | jq -r '[(.CommonPrefixes // [])[].Prefix | capture("snapshot=(?<d>[0-9-]{10})/").d] | sort | last // empty')
  if [[ -n "$snap" ]]; then
    check "Latest ${tb} snapshot has objects" "$(aws s3api list-objects-v2 --bucket "$lake" --prefix "curated/${tb}/snapshot=${snap}/" \
      --region "$region" --output json | jq '(.Contents // []) | length > 0')" "true"
  else echo "⏭  No ${tb} snapshot yet (first backfill is a manual step)"; fi
done

exit "$fail"
