#!/bin/bash
set -uo pipefail

# verify.sh — the check battery. Run by ks-step2.sh (after the apply), or
# any time you want to know if the relay is healthy:
#
#   deploy/verify.sh            (no privileges needed)
#
# Checks (MODE=proxy):
#   * the data filesystem is not full (>=95% = the relay will crash-loop
#     with ENOSPC the moment a write lands — caught here)
#   * env consistency (the managed nginx block proxies 127.0.0.1:PORT —
#     a hand-edited env file pointing elsewhere would 502 silently)
#   * relay loopback: a plain GET to 127.0.0.1:PORT answers 426 — the relay
#     PROCESS is listening (no nginx involved, so a failure here means the
#     service, not the proxy)
#   * site: https://DOMAIN/ through nginx answers 426 (proxy is healthy)
#   * WS upgrade: 101 — forced --http1.1 (the vhost speaks h2; an Upgrade
#     negotiated over h2 gets 426, and browsers force http/1.1 for WS)
#   * /__mesh is NOT upgradeable from outside (a leaked mesh endpoint would
#     let strangers join the relay's mesh)
# MODE=port: loopback only (your LB is your problem to verify — from a
# client machine, run the WS checks against the public address).
# MODE=off:  loopback only (your proxy/overlay owns the public surface).
#
# Afterwards it runs overlay/verify.d/*.sh (name order) with KS_* in the
# environment — an overlay's extra checks (e.g. a served page) live there.
# On ANY failure: the relay service state + last 30 journal lines, and a
# non-zero exit.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF="$SCRIPT_DIR/conf.env"
DEPLOY_USER="${SUDO_USER:-$(whoami)}"
DEPLOY_HOME="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"

log() { echo -e "\033[1;34m[+]\033[0m $*"; }
expand_home() { case "$1" in "~"*) printf '%s' "${1/#~/$DEPLOY_HOME}" ;; *) printf '%s' "$1" ;; esac; }
cv() {
  local name="$1" default="$2" v
  if [ -n "${!name:-}" ]; then v="${!name}"
  elif [ -f "$CONF" ] && grep -q "^${name}=" "$CONF"; then
    v="$(sed -n "s/^${name}=//p" "$CONF" | tail -1 | sed 's/[[:space:]]*#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')"
  else v="$default"; fi
  expand_home "$v"
}

MODE="$(cv MODE proxy)"
DOMAIN="$(cv DOMAIN '')"
REPO_DIR="$(cv REPO_DIR ~/keyslots)"
RELAY_PORT="$(cv RELAY_PORT 4500)"
RELAY_DATA_DIR="$(cv RELAY_DATA_DIR /var/lib/keyslots-relay)"
RELAY_ENV_FILE="$(cv RELAY_ENV_FILE /etc/keyslots/relay.env)"

fail=0

# ---- disk: the relay writes on every run (identity, room logs, bans) -----------
if [ -d "$RELAY_DATA_DIR" ]; then
  disk_pct="$(df --output=pcent "$RELAY_DATA_DIR" 2>/dev/null | tail -1 | tr -dc '0-9')"
  if [ -n "$disk_pct" ] && [ "$disk_pct" -ge 95 ]; then
    echo "[-] filesystem holding $RELAY_DATA_DIR is ${disk_pct}% full — the relay will crash with ENOSPC; free space first (df -h, df -i)" >&2
    fail=1
  fi
fi

# ---- env consistency (proxy mode: the managed block hard-codes the target) -----
if [ "$MODE" = "proxy" ] && [ -r "$RELAY_ENV_FILE" ]; then
  env_host="$(sed -n 's/^KEYSLOTS_RELAY_HOST=//p' "$RELAY_ENV_FILE" | tail -1)"
  env_port="$(sed -n 's/^KEYSLOTS_RELAY_PORT=//p' "$RELAY_ENV_FILE" | tail -1)"
  [ -n "$env_host" ] && [ "$env_host" != "127.0.0.1" ] && { echo "[-] env file sets KEYSLOTS_RELAY_HOST=$env_host, but the managed nginx block proxies to 127.0.0.1:$RELAY_PORT" >&2; fail=1; }
  [ -n "$env_port" ] && [ "$env_port" != "$RELAY_PORT" ] && { echo "[-] env file sets KEYSLOTS_RELAY_PORT=$env_port, but the managed nginx block proxies to 127.0.0.1:$RELAY_PORT" >&2; fail=1; }
fi

# ---- relay loopback: is the relay LISTENING at all? -----------------------------
# A plain GET to the relay's own ws server always answers 426 (no nginx in
# the loop: a failure here means the relay process, not the proxy).
code="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$RELAY_PORT/keyslots-00000000000000000000000000000000" || true)"
if [ "$code" = "426" ]; then
  log "relay loopback: HTTP $code (listening on 127.0.0.1:$RELAY_PORT)"
else
  echo "[-] relay loopback: HTTP $code (want 426) — the relay is not listening on 127.0.0.1:$RELAY_PORT" >&2
  fail=1
fi

# ---- the public surface (proxy mode only) ----------------------------------------
if [ "$MODE" = "proxy" ] && [ -n "$DOMAIN" ]; then
  # against 127.0.0.1 with the real Host (no public DNS round trip needed)
  R="curl -sk --max-time 10 --resolve $DOMAIN:443:127.0.0.1"
  RWS="$R --http1.1"
  WS_HEADERS=(-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==')
  # --max-time + </dev/null: a successful upgrade puts curl into WebSocket
  # socket mode (it would otherwise wait on stdin).
  code="$($R -o /dev/null -w '%{http_code}' "https://$DOMAIN/keyslots-00000000000000000000000000000000" || true)"
  [ "$code" = "426" ] && log "site (through nginx): HTTP $code (relay reachable)" || { echo "[-] site: HTTP $code (want 426 — 502/503: nginx is up but the relay is not; 421/000: TLS/vhost problem)" >&2; fail=1; }
  code="$($RWS "${WS_HEADERS[@]}" -o /dev/null -w '%{http_code}' "https://$DOMAIN/keyslots-00000000000000000000000000000000" </dev/null || true)"
  [ "$code" = "101" ] && log "relay WS upgrade: $code" || { echo "[-] relay WS upgrade: $code (want 101)" >&2; fail=1; }
  code="$($RWS "${WS_HEADERS[@]}" -o /dev/null -w '%{http_code}' "https://$DOMAIN/__mesh" </dev/null || true)"
  [ "$code" != "101" ] && log "mesh not upgradeable from outside: $code" || { echo "[-] /__mesh upgraded ($code) — the relay's mesh is exposed!" >&2; fail=1; }
elif [ "$MODE" = "port" ]; then
  echo "  (MODE=port: verifying the public address is up to your LB — from a client: curl -sk https://<addr>:/ -> 426, WS upgrade -> 101)"
fi

# ---- overlay checks (e.g. a served page) -----------------------------------------
if [ -d "$REPO_DIR/overlay/verify.d" ]; then
  for hook in "$REPO_DIR"/overlay/verify.d/*.sh; do
    [ -f "$hook" ] || continue
    log "overlay check: $(basename "$hook")"
    KS_REPO_DIR="$REPO_DIR" KS_MODE="$MODE" KS_CONF="$CONF" KS_DOMAIN="$DOMAIN" \
    KS_RELAY_PORT="$RELAY_PORT" KS_RELAY_DATA_DIR="$RELAY_DATA_DIR" \
    KS_RELAY_ENV_FILE="$RELAY_ENV_FILE" KS_STAGE_DIR="$(cv STAGE_DIR "$REPO_DIR/staging")" \
    bash "$hook" || fail=1
  done
fi

# ---- failure report ---------------------------------------------------------------
if [ "$fail" != "0" ]; then
  echo "[-] verification FAILED" >&2
  if command -v systemctl >/dev/null; then
    echo "    relay service state:" >&2
    (sudo -n systemctl status keyslots-relay --no-pager -l 2>/dev/null || systemctl status keyslots-relay --no-pager -l 2>/dev/null) | sed 's/^/      /' >&2 || true
    echo "    relay journal (last 30):" >&2
    (sudo -n journalctl -u keyslots-relay -n 30 --no-pager 2>/dev/null || journalctl -u keyslots-relay -n 30 --no-pager 2>/dev/null) | sed 's/^/      /' >&2 || true
  fi
  exit 1
fi
log "verification OK"
