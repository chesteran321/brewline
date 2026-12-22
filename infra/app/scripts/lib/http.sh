# shellcheck shell=bash
# 驗證腳本共用的 HTTP 函數（由 verify-api-stack.sh、verify-trace-stack.sh 以 source 載入）。
# Shared HTTP helpers, sourced by verify-api-stack.sh and verify-trace-stack.sh.
#
# 規則 / Rules
# - 只有「沒有收到完整回應」（curl 失敗：逾時、連不上、中途斷線）才重試一次；收到任何 HTTP 狀態碼都不重試，
#   否則會蓋掉真正的問題（例如間歇性 5xx）。
#   Retry once only when no complete response arrived; never retry on an HTTP status, which would hide real faults.
# - 函數一律 return 0：在 `set -e` 下單次逾時不能讓整支腳本中止，失敗要由 check 顯示成 ❌。
#   Always return 0: under `set -e` one timeout must surface as a failed check, not abort the script.
# - 只用在可以安全重送的請求（GET，或沒有有效 token、預期被拒的寫入）。
#   Only for requests that are safe to resend.

HTTP_MAX_TIME="${HTTP_MAX_TIME:-15}"
HTTP_RETRY_DELAY="${HTTP_RETRY_DELAY:-3}"
# 函數在 $( ) 子 shell 內執行，變數帶不出來 → 用檔案記錄重試 / Runs in subshells, so retries are logged to a file.
HTTP_RETRY_LOG=$(mktemp)
trap 'rm -f "$HTTP_RETRY_LOG"' EXIT

# Job Summary 是公開的：只記路徑，並遮住溯源 token（token 就是公開頁的網址）。
# The job summary is public: log only the path and mask trace tokens.
http_note_retry() { # http_note_retry <curl exit code> <curl args...>（最後一個參數是 URL / the URL comes last）
  local rc=$1 where; shift
  where=$(sed -E 's#^https?://[^/]+##; s#^/v1/.*#/v1/<token>.json#' <<<"${*: -1}")
  echo "⚠️  no response (curl exit ${rc}), retried once: ${where:-/}" >>"$HTTP_RETRY_LOG"
}

http_code() { # http_code <curl args...> <url> → 狀態碼；兩次都沒有回應 → 000 / status, or 000 after two failures
  local out rc=0
  out=$(curl -s -o /dev/null -w '%{http_code}' --max-time "$HTTP_MAX_TIME" "$@") || rc=$?
  if [[ $rc -ne 0 ]]; then
    http_note_retry "$rc" "$@"
    sleep "$HTTP_RETRY_DELAY"
    rc=0
    out=$(curl -s -o /dev/null -w '%{http_code}' --max-time "$HTTP_MAX_TIME" "$@") || rc=$?
  fi
  [[ $rc -eq 0 ]] || out=000
  printf '%s' "$out"
}

http_fetch() { # http_fetch <curl args...> <url> → 內容；兩次都失敗 → 空字串 / body, or empty after two failures
  local out rc=0
  out=$(curl -s --max-time "$HTTP_MAX_TIME" "$@") || rc=$?
  if [[ $rc -ne 0 ]]; then
    http_note_retry "$rc" "$@"
    sleep "$HTTP_RETRY_DELAY"
    rc=0
    out=$(curl -s --max-time "$HTTP_MAX_TIME" "$@") || rc=$?
  fi
  [[ $rc -eq 0 ]] || out=''
  printf '%s' "$out"
}

http_body_hash() { # http_body_hash <curl args...> <url> → 內容雜湊的前 16 碼 / first 16 hex digits of the body hash
  local body
  body=$(http_fetch "$@")
  # 沒有內容時回傳不重複的值：否則「內容都相同」會因為都是空的而通過。
  # An empty body yields a unique marker; otherwise "all bodies are identical" would pass because all are empty.
  if [[ -z "$body" ]]; then printf 'no-body-%s' "$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"; return 0; fi
  sha256sum <<<"$body" | cut -c1-16
}

tls11_result() { # tls11_result <curl args...> <url> → accepted | rejected | client-refused | no-response
  # OpenSSL 3 預設（SECLEVEL ≥ 1）用戶端自己就拒絕 TLS 1.1，請求送不到伺服器 → 檢查永遠「通過」。
  # SECLEVEL=0 讓用戶端真的提出 TLS 1.1，並且只有伺服器回 TLS alert 才算 rejected。
  # By default OpenSSL 3 clients refuse TLS 1.1 locally, so the check could never fail. SECLEVEL=0 really offers
  # TLS 1.1, and only a TLS alert sent by the server counts as "rejected".
  local err rc attempt
  for attempt in 1 2; do
    rc=0
    err=$(curl -sS -o /dev/null --max-time "$HTTP_MAX_TIME" --tlsv1.1 --tls-max 1.1 \
      --ciphers 'DEFAULT:@SECLEVEL=0' "$@" 2>&1) || rc=$?
    if [[ $rc -eq 0 ]]; then echo accepted; return 0; fi
    if [[ $rc -eq 35 && "$err" == *alert* ]]; then echo rejected; return 0; fi
    if [[ "$err" == *"no protocols available"* ]]; then echo client-refused; return 0; fi
    if [[ $attempt -eq 1 ]]; then http_note_retry "$rc" "$@"; sleep "$HTTP_RETRY_DELAY"; fi
  done
  echo no-response
}

http_retry_report() { # 印到 stdout → 進 Job Summary / Printed to stdout so it reaches the job summary
  if [[ -s "$HTTP_RETRY_LOG" ]]; then cat "$HTTP_RETRY_LOG"; else echo "ℹ️  HTTP retries = 0"; fi
}
