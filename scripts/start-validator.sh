#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Ports and the ledger location are settable, so a test run can use its own validator beside the default one.
# DEADLINE_LOCAL_DIR holds the ledger and the pid file (default .local). The websocket port is the RPC port plus one.
LOCAL_DIR="${DEADLINE_LOCAL_DIR:-$PWD/.local}"
RPC_PORT="${VALIDATOR_RPC_PORT:-18899}"
FAUCET_PORT="${VALIDATOR_FAUCET_PORT:-18901}"
PORT_RANGE="${VALIDATOR_PORT_RANGE:-18910-18930}"
case "$RPC_PORT$FAUCET_PORT" in
  *[!0-9]*) echo "VALIDATOR_RPC_PORT and VALIDATOR_FAUCET_PORT must be port numbers." >&2; exit 1 ;;
esac
if ! [[ "$PORT_RANGE" =~ ^[0-9]+-[0-9]+$ ]]; then
  echo "VALIDATOR_PORT_RANGE must look like 18910-18930." >&2; exit 1
fi
RPC_URL="http://127.0.0.1:${RPC_PORT}"
mkdir -p "$LOCAL_DIR"
VALIDATOR=(solana-test-validator --ledger "$LOCAL_DIR/ledger" --rpc-port "$RPC_PORT" --faucet-port "$FAUCET_PORT" --bind-address 127.0.0.1 --dynamic-port-range "$PORT_RANGE" --quiet)
if [ "${1:-}" = "--foreground" ]; then
  if solana cluster-version --url "$RPC_URL" >/dev/null 2>&1; then
    echo "Local validator is already serving $RPC_URL"
    exit 0
  fi
  echo "$$" >"$LOCAL_DIR/validator.pid"
  exec "${VALIDATOR[@]}"
fi
if solana cluster-version --url "$RPC_URL" >/dev/null 2>&1; then
  echo "Local validator is already serving $RPC_URL"
  exit 0
fi
nohup "${VALIDATOR[@]}" >"$LOCAL_DIR/validator.log" 2>&1 </dev/null &
echo "$!" >"$LOCAL_DIR/validator.pid"
for ((attempt=0; attempt<60; attempt++)); do
  if solana cluster-version --url "$RPC_URL" >/dev/null 2>&1; then
    echo "Local validator ready at $RPC_URL"
    exit 0
  fi
  if ! kill -0 "$(cat "$LOCAL_DIR/validator.pid")" 2>/dev/null; then
    cat "$LOCAL_DIR/validator.log"
    exit 1
  fi
  sleep 1
done
echo "Validator did not become ready; see $LOCAL_DIR/validator.log" >&2
exit 1
