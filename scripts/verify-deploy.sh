#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <auth-url> <relay-url> <web-origin>" >&2
  echo "Example: $0 https://auth.codelink.example https://relay.codelink.example https://codelink-mobile.pages.dev" >&2
  exit 2
fi

RAW_AUTH_URL="$1"
RAW_RELAY_URL="$2"
WEB_ORIGIN="${3%/}"

normalize_http_url() {
  local u="$1"
  u="${u%/}"
  u="${u%/ws}"
  u="${u/#wss:\/\//https://}"
  u="${u/#ws:\/\//http://}"
  echo "${u}"
}

AUTH_BASE="$(normalize_http_url "${RAW_AUTH_URL}")"
RELAY_BASE="$(normalize_http_url "${RAW_RELAY_URL}")"
FOREIGN_ORIGIN="https://foreign-origin.invalid"

FAILURES=0

pass() {
  echo "PASS: $1"
}

fail() {
  echo "FAIL: $1 ($2)"
  FAILURES=$((FAILURES + 1))
}

check_healthz() {
  local name="$1"
  local base_url="$2"
  local code
  code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 10 "${base_url}/healthz" 2>/dev/null)" || true
  code="${code:-000}"
  if [[ "${code}" == "200" ]]; then
    pass "${name} /healthz returned 200"
  else
    fail "${name} /healthz" "expected HTTP 200, got ${code}"
  fi
}

check_cors_allowed() {
  local headers acao
  headers="$(curl -sS -D - -o /dev/null --max-time 10 -H "Origin: ${WEB_ORIGIN}" "${AUTH_BASE}/healthz" 2>/dev/null || true)"
  acao="$(printf '%s\n' "${headers}" | awk 'tolower($0) ~ /^access-control-allow-origin:/ { sub(/^[^:]*:[[:space:]]*/, ""); gsub(/\r/, ""); print; exit }')"
  if [[ "${acao}" == "${WEB_ORIGIN}" ]]; then
    pass "auth CORS returns Access-Control-Allow-Origin for ${WEB_ORIGIN}"
  else
    fail "auth CORS allowed origin" "expected '${WEB_ORIGIN}', got '${acao:-<none>}'"
  fi
}

check_cors_foreign() {
  local headers acao
  headers="$(curl -sS -D - -o /dev/null --max-time 10 -H "Origin: ${FOREIGN_ORIGIN}" "${AUTH_BASE}/healthz" 2>/dev/null || true)"
  acao="$(printf '%s\n' "${headers}" | awk 'tolower($0) ~ /^access-control-allow-origin:/ { sub(/^[^:]*:[[:space:]]*/, ""); gsub(/\r/, ""); print; exit }')"
  if [[ -z "${acao}" ]]; then
    pass "auth CORS omits Access-Control-Allow-Origin for foreign origin"
  else
    fail "auth CORS foreign origin" "expected no Access-Control-Allow-Origin, got '${acao}'"
  fi
}

check_ws_unauthenticated() {
  local code
  code="$(curl -sS -o /dev/null -w "%{http_code}" --max-time 10 \
    -H "Connection: Upgrade" \
    -H "Upgrade: websocket" \
    -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
    -H "Sec-WebSocket-Version: 13" \
    "${RELAY_BASE}/ws" 2>/dev/null)" || true
  code="${code:-000}"
  if [[ "${code}" == "401" ]]; then
    pass "relay /ws without token refused with 401"
  else
    fail "relay /ws without token" "expected HTTP 401, got ${code}"
  fi
}

check_web_bundle() {
  local html script_paths path full_url
  html="$(curl -sS -L --max-time 15 "${WEB_ORIGIN}" 2>/dev/null || true)"
  if [[ -z "${html}" ]]; then
    fail "deployed web bundle contains ${AUTH_BASE}" "could not fetch ${WEB_ORIGIN}"
    return
  fi

  if printf '%s' "${html}" | grep -Fq "${AUTH_BASE}"; then
    pass "deployed web bundle contains ${AUTH_BASE}"
    return
  fi

  script_paths="$(printf '%s\n' "${html}" | grep -oE '<script[^>]+src=["'\''][^"'\'']+["'\'']' | sed -E 's/.*src=["'\'']([^"'\'']+)["'\''].*/\1/' || true)"
  for path in ${script_paths}; do
    if [[ "${path}" == http://* || "${path}" == https://* ]]; then
      full_url="${path}"
    elif [[ "${path}" == /* ]]; then
      full_url="${WEB_ORIGIN}${path}"
    else
      full_url="${WEB_ORIGIN}/${path}"
    fi
    local bundle
    bundle="$(curl -sS -L --max-time 15 "${full_url}" 2>/dev/null || true)"
    if printf '%s' "${bundle}" | grep -Fq "${AUTH_BASE}"; then
      pass "deployed web bundle contains ${AUTH_BASE}"
      return
    fi
  done

  fail "deployed web bundle contains ${AUTH_BASE}" "auth URL not found in ${WEB_ORIGIN} HTML or script bundles"
}

check_tls() {
  local name="$1"
  local url="$2"
  if [[ "${url}" != https://* ]]; then
    fail "${name} TLS certificate" "URL '${url}' is not https://"
    return
  fi

  local hostport host port
  hostport="${url#https://}"
  hostport="${hostport%%/*}"
  if [[ "${hostport}" == *:* ]]; then
    host="${hostport%%:*}"
    port="${hostport##*:}"
  else
    host="${hostport}"
    port="443"
  fi

  local ca_args=()
  if [[ -n "${SSL_CERT_FILE:-}" ]]; then
    ca_args=(-CAfile "${SSL_CERT_FILE}")
  fi

  local cert_pem
  cert_pem="$(openssl s_client -servername "${host}" -connect "${host}:${port}" "${ca_args[@]}" -verify_return_error </dev/null 2>/dev/null | awk '/-----BEGIN CERTIFICATE-----/,/-----END CERTIFICATE-----/ { print }' || true)"
  if [[ -z "${cert_pem}" ]]; then
    fail "${name} TLS certificate" "TLS handshake or chain verification failed for ${host}:${port}"
    return
  fi

  if ! printf '%s\n' "${cert_pem}" | openssl x509 -noout -checkhost "${host}" >/dev/null 2>&1; then
    fail "${name} TLS certificate" "certificate does not match hostname ${host}"
    return
  fi

  if ! printf '%s\n' "${cert_pem}" | openssl x509 -noout -checkend 604800 >/dev/null 2>&1; then
    fail "${name} TLS certificate" "certificate expires within 7 days"
    return
  fi

  pass "${name} TLS certificate valid, matches ${host}, and >7 days remaining"
}

check_healthz "auth" "${AUTH_BASE}"
check_healthz "relay" "${RELAY_BASE}"
check_cors_allowed
check_cors_foreign
check_ws_unauthenticated
check_web_bundle
check_tls "auth" "${AUTH_BASE}"
check_tls "relay" "${RELAY_BASE}"

if [[ "${FAILURES}" -gt 0 ]]; then
  exit 1
fi
