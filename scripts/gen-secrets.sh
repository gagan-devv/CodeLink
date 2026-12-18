#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SECRETS_DIR="${REPO_ROOT}/infra/prod/secrets"
FORCE=false

if [[ "${1:-}" == "--force" ]]; then
  FORCE=true
fi

mkdir -p "${SECRETS_DIR}"
chmod 700 "${SECRETS_DIR}"

HMAC_FILE="${SECRETS_DIR}/auth_hmac_secret"
PRIV_FILE="${SECRETS_DIR}/auth_private_key.pem"
PUB_FILE="${SECRETS_DIR}/auth_public_key.pem"

if [[ "${FORCE}" != "true" ]] && { [[ -e "${HMAC_FILE}" ]] || [[ -e "${PRIV_FILE}" ]] || [[ -e "${PUB_FILE}" ]]; }; then
  echo "Error: one or more secret files already exist in ${SECRETS_DIR}." >&2
  echo "Re-run with --force to overwrite them." >&2
  exit 1
fi

umask 077

openssl rand -hex 32 > "${HMAC_FILE}"
chmod 600 "${HMAC_FILE}"

openssl genrsa -out "${PRIV_FILE}" 2048 2>/dev/null
chmod 600 "${PRIV_FILE}"

openssl rsa -in "${PRIV_FILE}" -pubout -out "${PUB_FILE}" 2>/dev/null
chmod 600 "${PUB_FILE}"

echo "Generated secrets in ${SECRETS_DIR} (mode 0600):"
echo "  HMAC secret:  ${HMAC_FILE}"
echo "  Private key:  ${PRIV_FILE}"
echo "  Public key:   ${PUB_FILE}"
echo ""
echo "Public key (safe to share):"
cat "${PUB_FILE}"
