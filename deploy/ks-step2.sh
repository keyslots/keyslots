#!/bin/bash
set -euo pipefail

# ks-step2.sh — the MANUAL, PRIVILEGED step. Run on the server, in a TTY
# (sudo can prompt), once per release:
#
#   cd ~/keyslots && sudo deploy/ks-step2.sh
#
# Idempotent — safe to re-run. What it does:
#   1. requires the staged tree from ks-step1 (keyslots-relay-<hash>/)
#   2. first run only: system user, data dir (0700), env file (0600,
#      NEVER clobbered — show a diff and move on)
#   3. installs a read-only copy into /opt/keyslots-relay/keyslots-relay-<hash>/
#      (root:keyslots-relay 750/640) so ProtectHome=true always works
#   4. writes the hardened systemd unit (hash-baked ExecStart)
#   5. MODE=proxy: Let's Encrypt cert (webroot, no email required) +
#      privacy-preserving nginx vhost (access_log off, /__mesh blocked)
#   6. apply: without an overlay, reload nginx + restart the relay. WITH an
#      overlay (overlay/step2.sh), the overlay does the final apply — it
#      may own nginx (MODE=off) and can order the restart after it.
#   7. verify (deploy/verify.sh) + overlay/verify.d/*.sh
#   8. writes the state file, prunes old live relay trees (root can)
#
# The repeat step (ks-step1) never needs sudo; the user/service/cert
# changes are one-time or per-release and belong in this manual session.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF="$SCRIPT_DIR/conf.env"
DEPLOY_USER="${SUDO_USER:-$(whoami)}"
DEPLOY_HOME="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"

log() { echo -e "\033[1;34m[+]\033[0m $*"; }
die() { echo "[-] $*" >&2; exit 1; }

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
CERTBOT_EMAIL="$(cv CERTBOT_EMAIL '')"
REPO_DIR="$(cv REPO_DIR ~/keyslots)"
RELAY_PORT="$(cv RELAY_PORT 4500)"
STAGE_DIR="$(cv STAGE_DIR "$REPO_DIR/staging")"
RELAY_INSTALL_BASE="$(cv RELAY_INSTALL_BASE /opt/keyslots-relay)"
RELAY_USER="$(cv RELAY_USER keyslots-relay)"
RELAY_DATA_DIR="$(cv RELAY_DATA_DIR /var/lib/keyslots-relay)"
RELAY_ENV_FILE="$(cv RELAY_ENV_FILE /etc/keyslots/relay.env)"
UNIT_FILE="/etc/systemd/system/keyslots-relay.service"
NGINX_AVAIL="/etc/nginx/sites-available/keyslots-relay.conf"
NGINX_LINK="/etc/nginx/sites-enabled/keyslots-relay.conf"
NGINX_DEFAULT_OFF=1   # drop Debian's default site (it owns port 80's default_server)
STATE_FILE="$STAGE_DIR/.keyslots-current"

command -v sudo >/dev/null || die "this script drives sudo — run it as your normal user in a TTY"
[ -d /run/systemd/system ] || die "systemd is not running on this machine (on WSL2, add [boot]\\nsystemd=true to /etc/wsl.conf and run 'wsl --shutdown', or run the relay binary directly)"
[[ "$RELAY_PORT" =~ ^[0-9]+$ ]] && [ "$RELAY_PORT" -ge 1 ] && [ "$RELAY_PORT" -le 65535 ] || \
  die "invalid RELAY_PORT='$RELAY_PORT' (must be 1..65535)"
if [ "$MODE" = "proxy" ]; then
  [ -n "$DOMAIN" ] || die "MODE=proxy needs DOMAIN in deploy/conf.env (e.g. DOMAIN=relay.yourdomain.org)"
  [ "$DOMAIN" != "relay.example.org" ] || die "edit deploy/conf.env and replace the placeholder DOMAIN=relay.example.org with your real domain"
  [[ "$DOMAIN" =~ ^[a-zA-Z0-9.-]+$ ]] && [[ "$DOMAIN" == *.* ]] || \
    die "invalid DOMAIN='$DOMAIN' (use a bare hostname like relay.yourdomain.org, without https:// or trailing /)"
fi
NODE_BIN="$(command -v node || true)"

# ---- 1. the release (staged by ks-step1) ----------------------------------------
HASH="${HASH:-}"
if [ -z "$HASH" ] && [ -f "$STAGE_DIR/.keyslots-staged" ]; then HASH="$(tr -d '[:space:]' < "$STAGE_DIR/.keyslots-staged")"
fi
[[ "$HASH" =~ ^[0-9a-f]{7,40}$ ]] || \
  die "no staged release — run deploy/ks-step1.sh first (or set HASH=...)"
STAGED_RELAY_DIR="$STAGE_DIR/keyslots-relay-$HASH"
RELAY_DIR="$RELAY_INSTALL_BASE/keyslots-relay-$HASH"
if [ -x "$STAGED_RELAY_DIR/bin/keyslots-relay" ]; then
  EXEC_START="$RELAY_DIR/bin/keyslots-relay"
  IS_RUST=1
elif [ -f "$STAGED_RELAY_DIR/src/relay.mjs" ]; then
  [ -n "$NODE_BIN" ] || die "node is not installed (the Node relay needs it) — install Node.js 18+ and re-run"
  EXEC_START="$NODE_BIN $RELAY_DIR/src/relay.mjs"
  IS_RUST=0
else
  die "staged relay tree $STAGED_RELAY_DIR is missing bin/keyslots-relay and src/relay.mjs — re-run ks-step1.sh"
fi
log "Switching the keyslots relay to $HASH (mode: $MODE, impl: $([ "$IS_RUST" = "1" ] && echo rust || echo node))"

# ---- 2. first-run setup (each runs only when missing; data is never touched) ----
if ! id -u "$RELAY_USER" >/dev/null 2>&1; then
  log "creating system user $RELAY_USER"
  sudo useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$RELAY_USER"
fi
if [ ! -d "$RELAY_DATA_DIR" ]; then
  log "creating relay data dir $RELAY_DATA_DIR (0700)"
  sudo install -d -o "$RELAY_USER" -g "$RELAY_USER" -m 700 "$RELAY_DATA_DIR"
fi

# the env file is written ONCE from conf; afterwards it is the source of
# truth (edit it, re-run this script to restart with it).
HOST_BIND="127.0.0.1"; [ "$MODE" = "port" ] && HOST_BIND="0.0.0.0"
TRUST_PROXY="$(cv KEYSLOTS_RELAY_TRUST_PROXY $([ "$MODE" = "port" ] && echo 0 || echo 1))"
NEW_ENV="$(mktemp)"
cat > "$NEW_ENV" <<ENVEOF
# keyslots relay — read by systemd (EnvironmentFile). Written ONCE by
# ks-step2.sh from deploy/conf.env; edit this file (not the conf) to tune.
KEYSLOTS_RELAY_HOST=$HOST_BIND
KEYSLOTS_RELAY_PORT=$RELAY_PORT
KEYSLOTS_RELAY_DATA=$RELAY_DATA_DIR
KEYSLOTS_RELAY_POW_BITS=$(cv KEYSLOTS_RELAY_POW_BITS 12)
KEYSLOTS_RELAY_POW_RAISE_CAP=$(cv KEYSLOTS_RELAY_POW_RAISE_CAP 16)
KEYSLOTS_RELAY_MAX_PAYLOAD=$(cv KEYSLOTS_RELAY_MAX_PAYLOAD 262144)
KEYSLOTS_RELAY_MAX_CONNS_PER_IP=$(cv KEYSLOTS_RELAY_MAX_CONNS_PER_IP 64)
KEYSLOTS_RELAY_MAX_VIOLATIONS=$(cv KEYSLOTS_RELAY_MAX_VIOLATIONS 20)
KEYSLOTS_RELAY_WINDOW_MS=$(cv KEYSLOTS_RELAY_WINDOW_MS 600000)
KEYSLOTS_RELAY_BAN_MS=$(cv KEYSLOTS_RELAY_BAN_MS 86400000)
KEYSLOTS_RELAY_TRUST_PROXY=$TRUST_PROXY
KEYSLOTS_RELAY_JOIN_BITS=$(cv KEYSLOTS_RELAY_JOIN_BITS 22)
KEYSLOTS_RELAY_JOIN_LEASE_MS=$(cv KEYSLOTS_RELAY_JOIN_LEASE_MS 3600000)
KEYSLOTS_RELAY_JOIN_TIMEOUT_MS=$(cv KEYSLOTS_RELAY_JOIN_TIMEOUT_MS 120000)
KEYSLOTS_RELAY_JOIN_MAX_PENDING=$(cv KEYSLOTS_RELAY_JOIN_MAX_PENDING 8)
ENVEOF
PEERS="$(cv KEYSLOTS_RELAY_PEERS "$(cv KEYSLOTS_RELAY_MESH_PEERS '')")"
BASE="$(cv KEYSLOTS_RELAY_MESH_BASE '')"
[ -n "$PEERS" ] && echo "KEYSLOTS_RELAY_PEERS=$PEERS" >> "$NEW_ENV"
[ -n "$BASE" ] && echo "KEYSLOTS_RELAY_MESH_BASE=$BASE" >> "$NEW_ENV"
if [ -f "$RELAY_ENV_FILE" ]; then
  if ! cmp -s "$NEW_ENV" "$RELAY_ENV_FILE"; then
    log "env file $RELAY_ENV_FILE exists and DIFFERS from the conf — leaving it alone:"
    diff "$RELAY_ENV_FILE" "$NEW_ENV" | sed 's/^/    /' || true
    echo "    (edit $RELAY_ENV_FILE if the diff is intended; re-run to restart with it)"
  else
    log "env file $RELAY_ENV_FILE unchanged"
  fi
else
  log "writing env file $RELAY_ENV_FILE (0600)"
  sudo install -d -m 755 "$(dirname "$RELAY_ENV_FILE")"
  sudo cp "$NEW_ENV" "$RELAY_ENV_FILE"
  sudo chmod 600 "$RELAY_ENV_FILE"
fi
rm -f "$NEW_ENV"

# ---- 3. install live relay tree (root:RELAY_USER 750/640, outside /home) -------
log "installing live relay tree to $RELAY_DIR (read-only for $RELAY_USER)"
sudo install -d -o root -g "$RELAY_USER" -m 750 "$RELAY_INSTALL_BASE"
LIVE_TMP="${RELAY_DIR}.incoming"
sudo rm -rf "$LIVE_TMP"
sudo cp -a "$STAGED_RELAY_DIR" "$LIVE_TMP"
sudo chown -R "root:$RELAY_USER" "$LIVE_TMP"
sudo find "$LIVE_TMP" -type d -exec chmod 750 {} +
sudo find "$LIVE_TMP" -type f -exec chmod 640 {} +
[ -f "$LIVE_TMP/bin/keyslots-relay" ] && sudo chmod 750 "$LIVE_TMP/bin/keyslots-relay"
sudo rm -rf "$RELAY_DIR"
sudo mv "$LIVE_TMP" "$RELAY_DIR"

# ---- 4. systemd unit (hash-baked; enable is idempotent) --------------------------
PROTECT_HOME="true"
case "$RELAY_DIR" in /home/*|/root/*) PROTECT_HOME="read-only" ;; esac
MDWE_LINE="# NOTE: no MemoryDenyWriteExecute for Node/V8 JIT"
[ "$IS_RUST" = "1" ] && MDWE_LINE="MemoryDenyWriteExecute=true"
log "writing systemd unit ($UNIT_FILE)"
sudo tee "$UNIT_FILE" >/dev/null <<UNITEOF
[Unit]
Description=keyslots validating relay
After=network-online.target
Wants=network-online.target

[Service]
User=$RELAY_USER
Group=$RELAY_USER
EnvironmentFile=$RELAY_ENV_FILE
ExecStart=$EXEC_START
WorkingDirectory=$RELAY_DIR
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=$PROTECT_HOME
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
$MDWE_LINE
RestrictNamespaces=true
ReadWritePaths=$RELAY_DATA_DIR

[Install]
WantedBy=multi-user.target
UNITEOF
sudo systemctl daemon-reload
sudo systemctl enable keyslots-relay >/dev/null 2>&1 || true

# ---- 5. nginx (MODE=proxy only) ---------------------------------------------------
# h2 gotcha, documented: browsers force HTTP/1.1 for WebSocket upgrades and
# nginx answers an Upgrade negotiated over h2 with 426. A vhost that speaks
# h2 for normal traffic AND accepts h1 (as below) is the shape that works;
# verify.sh forces --http1.1 on the WS checks for exactly this reason.
if [ "$MODE" = "proxy" ]; then
  sudo systemctl enable --now nginx >/dev/null 2>&1 || true
  [ -f "$NGINX_AVAIL" ] && sudo cp "$NGINX_AVAIL" "${NGINX_AVAIL}.bak-ks" 2>/dev/null || true
  CERT_DIR="/etc/letsencrypt/live/$DOMAIN"
  if [ ! -f "$CERT_DIR/fullchain.pem" ]; then
    command -v certbot >/dev/null || die "no certificate for $DOMAIN and certbot is not installed (apt install certbot)"
    log "first run for $DOMAIN: obtaining a Let's Encrypt certificate (webroot; no email required)"
    sudo install -d -m 755 /var/www/html
    sudo tee "$NGINX_AVAIL" >/dev/null <<NGEOF
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    access_log off;
    location /.well-known/acme-challenge/ { root /var/www/html; }
    location / { return 404; }
}
NGEOF
    sudo ln -sf "$NGINX_AVAIL" "$NGINX_LINK"
    if [ "$NGINX_DEFAULT_OFF" = "1" ] && [ -e /etc/nginx/sites-enabled/default ]; then
      sudo rm -f /etc/nginx/sites-enabled/default
    fi
    sudo nginx -t || die "nginx config test failed (temporary vhost)"
    sudo systemctl reload nginx
    CERTBOT_EMAIL_ARGS=(--register-unsafely-without-email)
    [ -n "$CERTBOT_EMAIL" ] && CERTBOT_EMAIL_ARGS=(-m "$CERTBOT_EMAIL")
    sudo certbot certonly --webroot -w /var/www/html -d "$DOMAIN" \
      --agree-tos --non-interactive "${CERTBOT_EMAIL_ARGS[@]}" \
      || die "certificate acquisition failed (does $DOMAIN resolve to this server and is port 80 open?)"
  fi
  log "installing the managed relay vhost ($NGINX_AVAIL; access_log off for visitor privacy)"
  sudo tee "$NGINX_AVAIL" >/dev/null <<NGEOF
# keyslots relay reverse proxy — managed by deploy/ks-step2.sh (do not edit).
# Visitor privacy: access_log is off so client IPs and room hashes are not logged.
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    access_log off;
    location /.well-known/acme-challenge/ { root /var/www/html; }
    location / { return 301 https://\$host\$request_uri; }
}
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name $DOMAIN;
    server_tokens off;
    access_log off;
    ssl_certificate     $CERT_DIR/fullchain.pem;
    ssl_certificate_key $CERT_DIR/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    location = /__mesh { return 404; }
    location ^~ /keyslots- {
        proxy_pass http://127.0.0.1:$RELAY_PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
    location / { return 426; }
}
NGEOF
  sudo ln -sf "$NGINX_AVAIL" "$NGINX_LINK"
  if [ "$NGINX_DEFAULT_OFF" = "1" ] && [ -e /etc/nginx/sites-enabled/default ]; then
    log "disabling Debian's default site (frees port 80's default_server)"
    sudo rm -f /etc/nginx/sites-enabled/default
  fi
  sudo nginx -t || {
    echo "[-] nginx config test failed — restoring ${NGINX_AVAIL}.bak-ks" >&2
    [ -f "${NGINX_AVAIL}.bak-ks" ] && sudo cp "${NGINX_AVAIL}.bak-ks" "$NGINX_AVAIL" || true
    exit 1
  }
fi

# ---- 6. apply ----------------------------------------------------------------------
if [ -f "$REPO_DIR/overlay/step2.sh" ]; then
  # An overlay owns the final apply (it may run its own nginx work and wants
  # to order the relay restart after it). It must leave the service ready for
  # verify.sh; the state file + pruning below still run.
  log "overlay: running overlay/step2.sh"
  KS_REPO_DIR="$REPO_DIR" KS_HASH="$HASH" KS_STAGE_DIR="$STAGE_DIR" KS_MODE="$MODE" \
  KS_CONF="$CONF" KS_RELAY_USER="$RELAY_USER" KS_RELAY_DATA_DIR="$RELAY_DATA_DIR" \
  KS_RELAY_ENV_FILE="$RELAY_ENV_FILE" KS_RELAY_PORT="$RELAY_PORT" \
  bash "$REPO_DIR/overlay/step2.sh"
else
  log "applying (nginx reload + relay restart)"
  command -v nginx >/dev/null && sudo nginx -t && sudo nginx -s reload || true
  sudo systemctl restart keyslots-relay
  sleep 1
fi

# ---- 7. verify (public battery + overlay checks) -----------------------------------
bash "$SCRIPT_DIR/verify.sh"

# ---- 8. state + prune old relay trees ---------------------------------------------
echo "$HASH" | sudo tee "$STATE_FILE" >/dev/null
LIVE="$HASH"
for dir in "$RELAY_INSTALL_BASE" "$STAGE_DIR"; do
  [ -d "$dir" ] || continue
  for old in "$dir"/keyslots-relay-*; do
    [ -d "$old" ] || continue
    case "$old" in *.incoming) continue ;; esac
    [ "$(basename "$old")" = "keyslots-relay-$LIVE" ] && continue
    log "pruning old relay tree $old"
    sudo rm -rf "$old"
  done
done

if [ "$MODE" = "proxy" ]; then
  log "Live relay: wss://$DOMAIN/"
elif [ "$MODE" = "port" ]; then
  log "Live relay: ws://<this-server>:$RELAY_PORT/ (put your TLS/LB in front)"
else
  log "Relay up on 127.0.0.1:$RELAY_PORT (your proxy owns the public surface)"
fi
