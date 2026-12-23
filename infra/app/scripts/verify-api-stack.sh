#!/usr/bin/env bash
# 部署後驗證訂貨 API（A1 商品＋A2 訂單）：查詢 AWS 實際狀態，並以 HTTP 做不需要登入的反向測試。
# Post-deploy verification of the ordering API (A1): real AWS state plus unauthenticated HTTP negative tests.
#
# 用法 Usage: scripts/verify-api-stack.sh <dev|prod> <outputs.json>
# 需要唯讀權限（CI 以 CDK lookup role 執行，它有 ReadOnlyAccess）。
# 需要登入的測試（cafe／staff／scope）由 Dev 的 smoke test custom resource 在部署時執行。
# Authenticated tests run during the Dev deploy as the smoke-test custom resource.
set -euo pipefail

env_name="${1:?usage: verify-api-stack.sh <dev|prod> <outputs.json>}"
outputs="${2:?usage: verify-api-stack.sh <dev|prod> <outputs.json>}"
region="${AWS_REGION:-ap-east-2}"
stack="brewline-${env_name}-api"

case "$env_name" in
  dev)  want_timeout=600;    want_rate=10; want_burst=20;  want_order_rate=2;  want_order_burst=5;  want_concurrency=5;  want_retention=7;  want_smoke=true;  want_termination_protection=false ;;
  prod) want_timeout=172800; want_rate=50; want_burst=100; want_order_rate=10; want_order_burst=20; want_concurrency=10; want_retention=30; want_smoke=false; want_termination_protection=true ;;
  *) echo "unknown env: $env_name" >&2; exit 2 ;;
esac

out() { jq -r --arg s "$stack" --arg k "$1" '.[$s][$k] // empty' "$outputs"; }
api_url=$(out ApiUrl)
api_id=$(out ApiId)
fail=0

check() { # check <label> <actual> <expected>
  if [[ "$2" == "$3" ]]; then
    echo "✅ $1 = $2"
  else
    echo "❌ $1 = $2 (expected $3)"
    fail=1
  fi
}

# 沒有回應（000）重試一次；401／404 等狀態碼不重試 / Retry once on no response (000), never on a status code.
HTTP_MAX_TIME=10
source "$(dirname "${BASH_SOURCE[0]}")/lib/http.sh"
http_status() { # http_status <method> <path> [authorization header value]
  local args=(-X "$1")
  [[ -n "${3:-}" ]] && args+=(-H "Authorization: $3")
  http_code "${args[@]}" "${api_url%/}$2"
}

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

aws sts get-caller-identity --query Arn --output text

# --- 路由與授權 / Routes and authorization ---
routes=$(aws apigatewayv2 get-routes --api-id "$api_id" --region "$region" --output json)
check "Routes" "$(jq -c '[.Items[].RouteKey] | sort' <<<"$routes")" \
  '["DELETE /replenishments/{id}","GET /admin/orders","GET /admin/procurement/dashboard","GET /admin/products/{id}/stock","GET /admin/shipments","GET /admin/shipments/{id}","GET /admin/tenants/{tenantId}/orders/{orderId}","GET /admin/trace","GET /orders","GET /orders/{id}","GET /products","GET /products/{id}","GET /replenishments","GET /tenant/contact","PATCH /admin/roasts/{id}","PATCH /admin/tenants/{tenantId}/orders/{orderId}","POST /admin/procurement/landed-cost","POST /admin/products/{id}/restock","POST /admin/roasts","POST /admin/roasts/{id}/recall","POST /admin/shipments","POST /orders","POST /replenishments","PUT /tenant/contact"]'
check "Routes without JWT" "$(jq -r '[.Items[] | select(.AuthorizationType != "JWT")] | length' <<<"$routes")" "0"
check "Routes without a scope" "$(jq -r '[.Items[] | select((.AuthorizationScopes // []) | length == 0)] | length' <<<"$routes")" "0"
scope_of() { jq -c --arg k "$1" '.Items[] | select(.RouteKey == $k) | .AuthorizationScopes' <<<"$routes"; }
check "Stock route scope (staff or roastery)" "$(scope_of 'GET /admin/products/{id}/stock')" '["brewline/admin","brewline/roastery"]'
check "POST /orders scope" "$(scope_of 'POST /orders')" '["brewline/orders.write"]'
check "GET /orders scope" "$(scope_of 'GET /orders')" '["brewline/orders.read"]'
check "GET /orders/{id} scope" "$(scope_of 'GET /orders/{id}')" '["brewline/orders.read"]'
check "GET /admin/orders scope" "$(scope_of 'GET /admin/orders')" '["brewline/admin","brewline/roastery"]'
check "GET admin order scope"   "$(scope_of 'GET /admin/tenants/{tenantId}/orders/{orderId}')" '["brewline/admin","brewline/roastery"]'
check "PATCH admin order scope" "$(scope_of 'PATCH /admin/tenants/{tenantId}/orders/{orderId}')" '["brewline/admin","brewline/roastery"]'
# S2a（ADR-031 D6）：烘焙廠作業只要 roastery；召回只有 admin（模擬烘焙廠沒有 admin）
# Roastery operations need roastery; recall needs admin, which the simulated roastery never has.
check "POST /admin/roasts scope"         "$(scope_of 'POST /admin/roasts')" '["brewline/roastery"]'
check "PATCH /admin/roasts/{id} scope"   "$(scope_of 'PATCH /admin/roasts/{id}')" '["brewline/roastery"]'
check "POST restock scope"               "$(scope_of 'POST /admin/products/{id}/restock')" '["brewline/roastery"]'
check "POST recall scope (admin only)"   "$(scope_of 'POST /admin/roasts/{id}/recall')" '["brewline/admin"]'
check "GET /admin/trace scope"           "$(scope_of 'GET /admin/trace')" '["brewline/admin","brewline/roastery"]'
# P2b-1（ADR-032 補充 E3）：訂艙由烘焙廠建立；查詢 staff 或烘焙廠 / Bookings by the roastery; reads by staff or roastery.
check "POST /admin/shipments scope"      "$(scope_of 'POST /admin/shipments')" '["brewline/roastery"]'
check "GET /admin/shipments scope"       "$(scope_of 'GET /admin/shipments')" '["brewline/admin","brewline/roastery"]'
check "GET /admin/shipments/{id} scope"  "$(scope_of 'GET /admin/shipments/{id}')" '["brewline/admin","brewline/roastery"]'
check "GET /tenant/contact scope" "$(scope_of 'GET /tenant/contact')" '["brewline/profile.read"]'
check "PUT /tenant/contact scope" "$(scope_of 'PUT /tenant/contact')" '["brewline/profile.write"]'
check "POST /replenishments scope" "$(scope_of 'POST /replenishments')" '["brewline/orders.write"]'
check "GET /replenishments scope" "$(scope_of 'GET /replenishments')" '["brewline/orders.read"]'
check "DELETE /replenishments/{id} scope" "$(scope_of 'DELETE /replenishments/{id}')" '["brewline/orders.write"]'

authz=$(aws apigatewayv2 get-authorizers --api-id "$api_id" --region "$region" --output json)
issuer=$(aws ssm get-parameter --name "/brewline/${env_name}/auth/issuer" --region "$region" --query Parameter.Value --output text)
web_client=$(aws ssm get-parameter --name "/brewline/${env_name}/auth/web-client-id" --region "$region" --query Parameter.Value --output text)
check "Authorizer issuer = user pool" "$(jq -r '.Items[0].JwtConfiguration.Issuer' <<<"$authz")" "$issuer"
check "Authorizer audience has web client" "$(jq -r --arg c "$web_client" '.Items[0].JwtConfiguration.Audience | index($c) != null' <<<"$authz")" "true"
sim_client=$(aws ssm get-parameter --name "/brewline/${env_name}/auth/simulator-client-id" --region "$region" --query Parameter.Value --output text)
check "Authorizer audience has simulator client" "$(jq -r --arg c "$sim_client" '.Items[0].JwtConfiguration.Audience | index($c) != null' <<<"$authz")" "true"
check "SSM api/endpoint = API URL" "$(aws ssm get-parameter --name "/brewline/${env_name}/api/endpoint" --region "$region" \
  --query Parameter.Value --output text)" "$api_url"

stage=$(aws apigatewayv2 get-stage --api-id "$api_id" --stage-name '$default' --region "$region" --output json)
# ThrottlingRateLimit 是浮點數（API 回 10.0），先轉整數再比對 / The API returns the rate as a float (10.0).
check "Stage throttle rate"  "$(jq -r '.DefaultRouteSettings.ThrottlingRateLimit | floor' <<<"$stage")" "$want_rate"
check "Stage throttle burst" "$(jq -r '.DefaultRouteSettings.ThrottlingBurstLimit | floor' <<<"$stage")" "$want_burst"
check "POST /orders route throttle rate"  "$(jq -r '.RouteSettings["POST /orders"].ThrottlingRateLimit // 0 | floor' <<<"$stage")" "$want_order_rate"
check "POST /orders route throttle burst" "$(jq -r '.RouteSettings["POST /orders"].ThrottlingBurstLimit // 0 | floor' <<<"$stage")" "$want_order_burst"
check "Stage access logs"    "$(jq -r '.AccessLogSettings.DestinationArn // "none" | test("^arn:aws:logs:")' <<<"$stage")" "true"
# P2f A2：採購只有 staff / Procurement is staff-only.
check "GET procurement dashboard scope (admin only)"  "$(scope_of 'GET /admin/procurement/dashboard')" '["brewline/admin"]'
check "POST landed-cost scope (admin only)"           "$(scope_of 'POST /admin/procurement/landed-cost')" '["brewline/admin"]'
check "No CORS configured"   "$(aws apigatewayv2 get-api --api-id "$api_id" --region "$region" --query 'CorsConfiguration' --output text)" "None"

# --- Lambda ---
IFS=',' read -r -a fns <<<"$(out FunctionNames)"
check "API function count" "${#fns[@]}" "24"
for fn in "${fns[@]}"; do
  cfg=$(aws lambda get-function-configuration --function-name "$fn" --region "$region" --output json)
  short=${fn#brewline-${env_name}-ordering-}; short=${short#brewline-${env_name}-}
  check "$short runtime"      "$(jq -r '.Runtime' <<<"$cfg")" "nodejs24.x"
  check "$short architecture" "$(jq -c '.Architectures' <<<"$cfg")" '["arm64"]'
  check "$short tracing"      "$(jq -r '.TracingConfig.Mode' <<<"$cfg")" "Active"
  check "$short reserved concurrency" "$(aws lambda get-function-concurrency --function-name "$fn" --region "$region" \
    --query ReservedConcurrentExecutions --output text)" "$want_concurrency"
  check "$short log retention" "$(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/${fn}" --region "$region" \
    --query 'logGroups[0].retentionInDays' --output text)" "$want_retention"
done

# --- 種子與 smoke test / Seed and smoke test ---
seeded=$(out SeededProducts)
check "Seeded products ≥ 8" "$([[ "${seeded:-0}" -ge 8 ]] && echo true || echo false)" "true"
lots=$(out SeededLots)
check "Seeded lots ≥ 8" "$([[ "${lots:-0}" -ge 8 ]] && echo true || echo false)" "true"
smoke=$(out SmokeTestSummary)
if [[ "$want_smoke" == true ]]; then
  smoke_result="${smoke:-missing}"
  if [[ "$smoke" =~ ^([0-9]+)/([0-9]+)\ passed ]] && [[ "${BASH_REMATCH[1]}" == "${BASH_REMATCH[2]}" ]]; then
    smoke_result=passed
  fi
  check "Smoke test (deploy-time)" "$smoke_result" "passed"
  echo "   ↳ $smoke"
else
  check "No smoke test in $env_name" "${smoke:-none}" "none"
fi

# --- 逾時取消工作流（A3d，ADR-028）/ Order timeout workflow ---
sm_arn=$(out OrderLifecycleStateMachineArn)
sm=$(aws stepfunctions describe-state-machine --state-machine-arn "$sm_arn" --region "$region" --output json)
check "Workflow type"            "$(jq -r .type <<<"$sm")" "STANDARD"
check "Workflow wait (seconds)"  "$(jq -r '.definition | fromjson | .States.WaitForConfirmation.Seconds' <<<"$sm")" "$want_timeout"
check "Workflow retries RetryableError" "$(jq -r '.definition | fromjson | [.States.CancelIfStillCreated.Retry[].ErrorEquals[]] | index("RetryableError") != null' <<<"$sm")" "true"
check "Workflow logging"         "$(jq -r '.loggingConfiguration.level' <<<"$sm")" "ALL"
check "Workflow tracing"         "$(jq -r '.tracingConfiguration.enabled' <<<"$sm")" "true"
rule=$(aws events describe-rule --name "brewline-${env_name}-order-timeout" --event-bus-name "brewline-${env_name}" --region "$region" --output json)
check "OrderCreated rule state"   "$(jq -r .State <<<"$rule")" "ENABLED"
check "OrderCreated rule pattern" "$(jq -r .EventPattern <<<"$rule" | jq -c '{s: .source, d: ."detail-type"}')" '{"s":["brewline.ordering"],"d":["OrderCreated"]}'
check "Timeout DLQ messages" "$(aws sqs get-queue-attributes --queue-url "$(out OrderTimeoutDlqUrl)" --region "$region" \
  --attribute-names ApproximateNumberOfMessages --query Attributes.ApproximateNumberOfMessages --output text)" "0"
# 判定範圍：這次部署（stack 最後更新）之後才結束的失敗；24 小時內的總數只顯示。部署之間的失敗由告警
# brewline-<env>-order-lifecycle-failed 通知（ops-alerts）。
# Fail on executions that failed after this deploy; the 24h total is informational. Failures between deploys are
# covered by the order-lifecycle-failed alarm.
since=$(aws cloudformation describe-stacks --stack-name "$stack" --region "$region" \
  --query 'Stacks[0].[LastUpdatedTime, CreationTime] | [?@] | [0]' --output text)
since_utc=$(date -u -d "$since" +%Y-%m-%dT%H:%M:%S 2>/dev/null || echo "$since")
day_ago=$(date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%S 2>/dev/null || date -u -v-24H +%Y-%m-%dT%H:%M:%S)
executions=$(aws stepfunctions list-executions --state-machine-arn "$sm_arn" --status-filter FAILED --max-items 100 --region "$region" --output json)
to_utc() { jq -r '.executions[] | .stopDate' <<<"$executions" | while read -r d; do date -u -d "$d" +%Y-%m-%dT%H:%M:%S 2>/dev/null || echo "$d"; done; }
failed_since=$(to_utc | awk -v t="$since_utc" '$0 >= t' | wc -l | tr -d ' ')
failed_day=$(to_utc | awk -v t="$day_ago" '$0 >= t' | wc -l | tr -d ' ')
check "Workflow executions FAILED since this deploy" "$failed_since" "0"
if [[ "$failed_day" != "0" ]]; then echo "⚠️  Workflow executions FAILED (24h, informational) = $failed_day"; fi
if [[ "$want_smoke" == true ]]; then
  # smoke test 剛下的單應該已啟動等待中的執行 / Smoke-test orders should have started executions.
  hour_ago=$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%S 2>/dev/null || date -u -v-1H +%Y-%m-%dT%H:%M:%S)
  started=$(aws stepfunctions list-executions --state-machine-arn "$sm_arn" --max-items 100 --region "$region" --output json \
    | jq --arg t "$hour_ago" '[.executions[] | select(.startDate[0:19] >= $t)] | length')
  check "Workflow executions started by smoke orders (1h) ≥ 1" "$([[ "$started" -ge 1 ]] && echo true || echo "false ($started)")" "true"
fi

# --- 定期補貨（A4e）/ Replenishment ---
group="brewline-${env_name}-replenish"
check "Schedule group state" "$(aws scheduler get-schedule-group --name "$group" --region "$region" --query State --output text)" "ACTIVE"
srole=$(aws iam get-role --role-name "brewline-${env_name}-replenish-scheduler" --query Role.AssumeRolePolicyDocument --output json)
check "Scheduler role trust" "$(jq -c '[.Statement[0].Principal.Service, (.Statement[0].Condition.StringEquals["aws:SourceArn"] | split(":") | last)]' <<<"$srole")" \
  "[\"scheduler.amazonaws.com\",\"schedule-group/${group}\"]"
rfn=$(out ReplenishFunctionName)
check "Replenish role" "$(aws lambda get-function-configuration --function-name "$rfn" --region "$region" --query Role --output text | awk -F/ '{print $NF}')" "brewline-${env_name}-orders-replenish"
check "Replenish async on-failure → DLQ" "$(aws lambda get-function-event-invoke-config --function-name "$rfn" --region "$region" \
  --query 'DestinationConfig.OnFailure.Destination' --output text | awk -F: '{print $NF}')" "brewline-${env_name}-replenish-dlq"
check "Replenish DLQ messages" "$(aws sqs get-queue-attributes --queue-url "$(out ReplenishDlqUrl)" --region "$region" \
  --attribute-names ApproximateNumberOfMessages --query Attributes.ApproximateNumberOfMessages --output text)" "0"
# 正式排程只會是 <tenant_id>-r_<ULID>（smoke 會清掉自己的）/ Only tenant schedules may exist.
bad=$(aws scheduler list-schedules --group-name "$group" --region "$region" --query 'Schedules[].Name' --output json \
  | jq '[.[] | select(test("^t_[0-9A-HJKMNP-TV-Z]{26}-r_[0-9A-HJKMNP-TV-Z]{26}$") | not)] | length')
check "Schedules with unexpected names" "$bad" "0"

check "Stack termination protection" "$(aws cloudformation describe-stacks --stack-name "$stack" --region "$region" \
  --query 'Stacks[0].EnableTerminationProtection' --output text | tr '[:upper:]' '[:lower:]')" "$want_termination_protection"

# --- 反向：HTTP，不帶有效 token / Negative: HTTP without a valid token ---
now=$(date +%s)
forged_header=$(printf '{"alg":"RS256","kid":"not-a-real-key","typ":"JWT"}' | b64url)
forged_payload=$(printf '{"iss":"%s","client_id":"%s","token_use":"access","scope":"brewline/admin brewline/catalog.read","exp":%d,"iat":%d,"sub":"forged"}' \
  "$issuer" "$web_client" $((now + 3600)) "$now" | b64url)
forged="${forged_header}.${forged_payload}.$(printf 'forged-signature' | b64url)"

check "GET /products without token"           "$(http_status GET /products)" "401"
check "GET /admin/... without token"          "$(http_status GET /admin/products/p-0001/stock)" "401"
check "GET /products with garbage token"      "$(http_status GET /products 'Bearer not-a-jwt')" "401"
check "GET /admin/... with forged admin JWT"  "$(http_status GET /admin/products/p-0001/stock "Bearer ${forged}")" "401"
check "Unknown route"                         "$(http_status GET /no-such-route)" "404"
check "POST /products (no such method)"       "$(http_status POST /products)" "404"
check "POST /orders without token"            "$(http_status POST /orders)" "401"
check "GET /orders without token"             "$(http_status GET /orders)" "401"
check "POST /orders with forged JWT"          "$(http_status POST /orders "Bearer ${forged}")" "401"
check "GET /admin/orders without token"       "$(http_status GET /admin/orders)" "401"
check "PATCH admin order with forged admin JWT" \
  "$(http_status PATCH /admin/tenants/t_01AAAAAAAAAAAAAAAAAAAAAAAA/orders/o_01AAAAAAAAAAAAAAAAAAAAAAAA "Bearer ${forged}")" "401"
check "POST /admin/roasts without token"       "$(http_status POST /admin/roasts)" "401"
check "POST recall with forged admin JWT" \
  "$(http_status POST /admin/roasts/r_01AAAAAAAAAAAAAAAAAAAAAAAA/recall "Bearer ${forged}")" "401"
check "GET /admin/trace without token"        "$(http_status GET '/admin/trace?lot=L-2026-001')" "401"
check "POST /admin/shipments without token"    "$(http_status POST /admin/shipments)" "401"
check "POST /admin/shipments with forged JWT"  "$(http_status POST /admin/shipments "Bearer ${forged}")" "401"
check "GET /admin/shipments without token"     "$(http_status GET '/admin/shipments?lot=L-2026-001')" "401"

# --- 訂艙函數的 IAM（政策模擬，只算身分政策）/ Booking function IAM (policy simulation, identity policies only) ---
# 邊只能寫邊的欄位 → 寫不了 LOT#…/META；沒有 Delete／Update；Scan 明確拒絕。
# Edges are pinned to edge attributes (a lot's META is safe); no Delete/Update; Scan explicitly denied.
table_arn=$(aws ssm get-parameter --name "/brewline/${env_name}/data/table-arn" --region "$region" --query Parameter.Value --output text)
ship_role=$(aws lambda get-function-configuration --function-name "brewline-${env_name}-ordering-create-shipment" --region "$region" --query Role --output text)
ship_sim() { # ship_sim <label> <expected> <action> <leading key> [attributes,comma,separated]
  local label=$1 want=$2 action=$3 key=$4 attrs=${5:-}
  local ctx=("ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=${key},ContextKeyType=stringList")
  [[ -n "$attrs" ]] && ctx+=("ContextKeyName=dynamodb:Attributes,ContextKeyValues=${attrs},ContextKeyType=stringList")
  local res
  if ! res=$(aws iam simulate-principal-policy --policy-source-arn "$ship_role" --action-names "$action" \
        --resource-arns "$table_arn" --context-entries "${ctx[@]}" \
        --query 'EvaluationResults[0].EvalDecision' --output json 2>&1); then
    if grep -q 'AccessDenied' <<<"$res"; then echo "⚠️  $label: cannot call iam:SimulatePrincipalPolicy (skipped)"; return; fi
    echo "❌ $label: ${res:0:120}"; fail=1; return
  fi
  check "$label" "$(jq -r '.' <<<"$res")" "$want"
}
edge_attrs="pk,sk,entity,shipment_id,planned_departure,pol,pod,status,synthetic"
lot_meta_attrs="pk,sk,entity,lot_id,producer_display_name,origin_country,region,altitude_m,variety,process,cup_score,harvest"
ship_sim "create-shipment Put SHIP# META"          allowed      dynamodb:PutItem    "SHIP#sh_x"
ship_sim "create-shipment Put lot edge"            allowed      dynamodb:PutItem    "LOT#L-2026-001"  "$edge_attrs"
ship_sim "create-shipment Put vessel edge"         allowed      dynamodb:PutItem    "VESSEL#SIMV-01"  "$edge_attrs"
ship_sim "create-shipment overwrite LOT# META"     implicitDeny dynamodb:PutItem    "LOT#L-2026-001"  "$lot_meta_attrs"
ship_sim "create-shipment Put PRODUCT#"            implicitDeny dynamodb:PutItem    "PRODUCT#p-0001"
ship_sim "create-shipment Put TENANT#"             implicitDeny dynamodb:PutItem    "TENANT#t_01AAAAAAAAAAAAAAAAAAAAAAAA"
ship_sim "create-shipment Delete SHIP#"            implicitDeny dynamodb:DeleteItem "SHIP#sh_x"
ship_sim "create-shipment Update SHIP#"            implicitDeny dynamodb:UpdateItem "SHIP#sh_x"
ship_sim "create-shipment Scan"                    explicitDeny dynamodb:Scan       "SHIP#sh_x"

# --- 採購 staff API 的 IAM（P2f A2）/ Procurement staff API IAM ---
check "GET procurement dashboard without token"     "$(http_status GET /admin/procurement/dashboard)" "401"
check "GET procurement dashboard with forged admin JWT" "$(http_status GET /admin/procurement/dashboard "Bearer ${forged}")" "401"
check "POST landed-cost without token"              "$(http_status POST /admin/procurement/landed-cost)" "401"
lake_arn=$(aws ssm get-parameter --name "/brewline/${env_name}/lake/bucket-arn" --region "$region" --query Parameter.Value --output text)
serving="${lake_arn}/analytics/serving/procurement/dashboard.json"
for pfn in dashboard landed-cost; do
  prole=$(aws lambda get-function-configuration --function-name "brewline-${env_name}-procurement-${pfn}" --region "$region" --query Role --output text)
  psim() { aws iam simulate-principal-policy --policy-source-arn "$prole" --action-names "$1" --resource-arns "$2" \
             --query 'EvaluationResults[0].EvalDecision' --output text 2>&1 | head -c 120; }
  check "procurement-${pfn} GetObject dashboard.json"        "$(psim s3:GetObject "$serving")" "allowed"
  check "procurement-${pfn} GetObject curated/ (neg)"        "$(psim s3:GetObject "${lake_arn}/curated/fx_usd_twd_daily/snapshot=2026-12-15/x")" "implicitDeny"
  check "procurement-${pfn} GetObject other serving (neg)"   "$(psim s3:GetObject "${lake_arn}/analytics/serving/procurement/other.json")" "implicitDeny"
  check "procurement-${pfn} PutObject dashboard.json (neg)"  "$(psim s3:PutObject "$serving")" "implicitDeny"
  check "procurement-${pfn} DynamoDB GetItem (neg)"          "$(psim dynamodb:GetItem "$table_arn")" "implicitDeny"
done

# --- 反向：唯讀角色讀不到資料內容（表層 CMK）/ Negative: read-only role cannot read item contents (CMK) ---
table=$(aws ssm get-parameter --name "/brewline/${env_name}/data/table-name" --region "$region" --query Parameter.Value --output text)
if err=$(aws dynamodb get-item --table-name "$table" --region "$region" \
      --key '{"pk":{"S":"PRODUCT#p-0001"},"sk":{"S":"META"}}' --output json 2>&1); then
  check "Read-only role reads item contents" "allowed" "denied"
else
  check "Read-only role reads item contents" "$(grep -qi 'AccessDenied\|kms' <<<"$err" && echo denied || echo "error: ${err:0:80}")" "denied"
fi

http_retry_report
exit "$fail"
