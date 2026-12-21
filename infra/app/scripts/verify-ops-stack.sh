#!/usr/bin/env bash
# 部署後驗證維運通知（A4b，ADR-029）：SNS 主題（CMK、TLS、發布者）、所有告警都接上主題、StockLow 規則。
# Post-deploy verification of ops notifications: topic (CMK, TLS, publishers), alarm wiring, StockLow rule.
#
# 用法 Usage: scripts/verify-ops-stack.sh <dev|prod> <outputs.json>
set -euo pipefail

env_name="${1:?usage: verify-ops-stack.sh <dev|prod> <outputs.json>}"
outputs="${2:?usage: verify-ops-stack.sh <dev|prod> <outputs.json>}"
region="${AWS_REGION:-ap-east-2}"
stack="brewline-${env_name}-ops"
case "$env_name" in
  dev)  want_termination_protection=false ;;
  prod) want_termination_protection=true ;;
  *) echo "unknown env: $env_name" >&2; exit 2 ;;
esac

fail=0
check() { if [[ "$2" == "$3" ]]; then echo "✅ $1 = $2"; else echo "❌ $1 = $2 (expected $3)"; fail=1; fi; }

aws sts get-caller-identity --query Arn --output text
topic=$(jq -r --arg s "$stack" '.[$s].AlertsTopicArn // empty' "$outputs")
key_arn=$(aws ssm get-parameter --name "/brewline/${env_name}/data/kms-key-arn" --region "$region" --query Parameter.Value --output text)

attrs=$(aws sns get-topic-attributes --topic-arn "$topic" --region "$region" --query Attributes --output json)
check "SSM alerts-topic-arn" "$(aws ssm get-parameter --name "/brewline/${env_name}/ops/alerts-topic-arn" --region "$region" \
  --query Parameter.Value --output text)" "$topic"
check "Topic KMS key = account CMK" "$(jq -r .KmsMasterKeyId <<<"$attrs")" "$key_arn"
policy=$(jq -r .Policy <<<"$attrs")
check "Topic policy denies non-TLS" "$(jq '[.Statement[] | select(.Effect == "Deny" and .Condition.Bool["aws:SecureTransport"] == "false")] | length' <<<"$policy")" "1"
check "Topic publishers" "$(jq -c '[.Statement[] | select(.Sid == "AllowAlarmsAndRulesToPublish") | .Principal.Service] | flatten | sort' <<<"$policy")" \
  '["cloudwatch.amazonaws.com","events.amazonaws.com"]'
check "Topic publisher condition = this account" \
  "$(jq -r '.Statement[] | select(.Sid == "AllowAlarmsAndRulesToPublish") | .Condition.StringEquals["aws:SourceAccount"]' <<<"$policy")" \
  "$(cut -d: -f5 <<<"$topic")"
check "SES publisher (A4d)" "$(jq -c '.Statement[] | select(.Sid == "AllowSesEventsToPublish") | [.Principal.Service, .Condition.StringEquals["aws:SourceAccount"], .Condition.ArnLike["aws:SourceArn"]]' <<<"$policy")" \
  "$(jq -cn --arg a "$(cut -d: -f5 <<<"$topic")" --arg e "$env_name" --arg r "$region" '["ses.amazonaws.com", $a, "arn:aws:ses:\($r):\($a):configuration-set/brewline-\($e)-*"]')"
# 反向：沒有對任何人開放的 Allow / Negative: no Allow for Principal "*".
check "Public allow statements" "$(jq '[.Statement[] | select(.Effect == "Allow" and (.Principal == "*" or .Principal.AWS == "*"))] | length' <<<"$policy")" "0"

# 所有 brewline-<env>-* 告警都通知這個主題（ALARM 與 OK）/ Every alarm notifies the topic.
alarms=$(aws cloudwatch describe-alarms --alarm-name-prefix "brewline-${env_name}-" --region "$region" --output json)
total=$(jq '.MetricAlarms | length' <<<"$alarms")
wired=$(jq --arg t "$topic" '[.MetricAlarms[] | select((.AlarmActions | index($t)) and (.OKActions | index($t)))] | length' <<<"$alarms")
# 不寫死數量（每加一個告警就會失敗一次，S1b 踩到）；守住的是「全部接上主題」與「每環境 ≤ 14 個」。
# ADR-030 D9 修訂：免費 10 個是全組織共用 → 管控總數；P2 每模組 1 個 DLQ 告警（13），P3b 加 api-5xx（14）。
# No fixed count (it broke on every new alarm); the invariants are "all wired" and "≤ 14 per environment"
# (ADR-030 D9 revised: the 10 free alarms are shared org-wide; P3b adds api-5xx).
check "Alarms (brewline-${env_name}-*) within budget (1-14, ADR-030 D9 revised, P3b)" "$([[ "$total" -ge 1 && "$total" -le 14 ]] && echo "true ($total)" || echo "false ($total)")" "true ($total)"
check "Alarms notifying the topic (ALARM + OK)" "$wired" "$total"

# --- P3b：5xx 告警與總覽儀表板 / 5xx alarm and overview dashboard ---
# Threshold 是浮點數（API 回 1.0；jq 1.7 保留原始寫法）→ 是整數值才轉成整數（§10.7 同一類，`ThrottlingRateLimit`）；
# 不直接 floor：1.5 會被當成 1 而誤判通過。
# Threshold comes back as 1.0 (jq 1.7 keeps the literal) → normalise only whole numbers (plain floor would pass 1.5).
a5=$(jq -c --arg n "brewline-${env_name}-api-5xx" '[.MetricAlarms[] | select(.AlarmName == $n)
  | [.Namespace, .MetricName, ([.Dimensions[].Name] | sort), .Statistic, .Period, (.Threshold | if . == floor then floor else . end), .EvaluationPeriods, .DatapointsToAlarm, .ComparisonOperator, .TreatMissingData]]' <<<"$alarms")
check "api-5xx alarm definition" "$a5" '[["AWS/ApiGateway","5xx",["ApiId"],"Sum",300,1,1,1,"GreaterThanOrEqualToThreshold","notBreaching"]]'
api_id=$(aws ssm get-parameter --name "/brewline/${env_name}/api/endpoint" --region "$region" --query Parameter.Value --output text | sed -E 's#https://([^.]+)\..*#\1#')
check "api-5xx alarm ApiId = this API" "$(jq -r --arg n "brewline-${env_name}-api-5xx" '.MetricAlarms[] | select(.AlarmName == $n) | .Dimensions[0].Value' <<<"$alarms")" "$api_id"

dash="brewline-${env_name}-overview"
# 儀表板是帳號層級：這個環境的帳號只能有這一個（免費額度全組織共用 3 個）/ Dashboards are account-level.
check "Dashboards in this account" "$(aws cloudwatch list-dashboards --region "$region" --output json | jq -c '[.DashboardEntries[].DashboardName]')" "[\"$dash\"]"
body=$(aws cloudwatch get-dashboard --dashboard-name "$dash" --region "$region" --query DashboardBody --output text)
metric_lines=$(jq '[.widgets[] | .properties.metrics // [] | .[]] | length' <<<"$body")
alarm_entries=$(jq '[.widgets[] | select(.type == "alarm") | .properties.alarms[]] | length' <<<"$body")
used=$((metric_lines + alarm_entries))
check "Dashboard metrics + alarms ≤ 40 (free tier ≤ 50)" "$([[ "$used" -le 40 ]] && echo "true ($used)" || echo "false ($used)")" "true ($used)"
# 儀表板列出的告警＝實際所有 brewline-<env>-* 告警（新增告警忘了加到儀表板就失敗）
# The dashboard's alarms must equal the account's brewline-<env>-* alarms (catches a new alarm left off).
check "Dashboard alarms = account alarms" \
  "$(jq -c '[.widgets[] | select(.type == "alarm") | .properties.alarms[] | split(":alarm:")[1]] | sort' <<<"$body")" \
  "$(jq -c '[.MetricAlarms[].AlarmName] | sort' <<<"$alarms")"
# 儀表板列出的 DLQ＝實際所有 brewline-<env>-*-dlq 佇列 / The dashboard's DLQs must equal the account's *-dlq queues.
check "Dashboard DLQs = account DLQs" \
  "$(jq -c '[.widgets[] | .properties.metrics // [] | .[] | select(.[0] == "AWS/SQS") | .[3]] | sort' <<<"$body")" \
  "$(aws sqs list-queues --queue-name-prefix "brewline-${env_name}-" --region "$region" --output json \
      | jq -c '[(.QueueUrls // [])[] | split("/")[-1] | select(endswith("-dlq"))] | sort')"

rule=$(aws events describe-rule --name "brewline-${env_name}-stock-low" --event-bus-name "brewline-${env_name}" --region "$region" --output json)
check "StockLow rule state" "$(jq -r .State <<<"$rule")" "ENABLED"
check "StockLow rule target = topic" "$(aws events list-targets-by-rule --rule "brewline-${env_name}-stock-low" \
  --event-bus-name "brewline-${env_name}" --region "$region" --query 'Targets[0].Arn' --output text)" "$topic"

check "Stack termination protection" "$(aws cloudformation describe-stacks --stack-name "$stack" --region "$region" \
  --query 'Stacks[0].EnableTerminationProtection' --output text | tr '[:upper:]' '[:lower:]')" "$want_termination_protection"

# 訂閱是手動的（Email 不進 repo）→ 只顯示，不判定 / Subscriptions are manual: informational only.
confirmed=$(aws sns list-subscriptions-by-topic --topic-arn "$topic" --region "$region" --output json \
  | jq '[.Subscriptions[] | select(.SubscriptionArn | startswith("arn:"))] | length')
echo "ℹ️  Confirmed subscriptions: ${confirmed}（手動訂閱，見 PR 說明 / manual, see the PR）"

exit "$fail"
