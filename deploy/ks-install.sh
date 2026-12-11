#!/bin/bash
set -euo pipefail

# ks-install.sh — STEP 0 for a fresh Debian/Ubuntu server: installs the
# dependencies the two deploy steps need. Run as root (it is idempotent
# and non-interactive — safe to re-run):
#
#     sudo deploy/ks-install.sh
#
# Installs only what is missing:
#   - Node.js 22 (NodeSource) — a Node.js >= 18 already on the box
#     (e.g. the distro package) is kept as-is
#   - nginx            (the reverse proxy; MODE=proxy)
#   - certbot          (Let's Encrypt TLS certificate, first ks-step2 run)
#   - git, curl, ca-certificates, sudo
#
# Debian 12/13 or Ubuntu 22.04/24.04 (including WSL2 with systemd enabled).
# Afterwards:
#     cp deploy/conf.example.env deploy/conf.env   # set DOMAIN (+ mesh peers)
#     deploy/ks-step1.sh
#     sudo deploy/ks-step2.sh
# (see deploy/README.md and docs/RUN-A-RELAY.md)

log() { echo -e "\033[1;34m[+]\033[0m $*"; }
die() { echo "[-] $*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || die "run as root (or: sudo deploy/ks-install.sh)"
. /etc/os-release
case "${ID:-}:${ID_LIKE:-}" in
  debian:*|ubuntu:*|*:*debian*) ;;
  *) die "this installer is for Debian or Ubuntu (detected: ${ID:-unknown})" ;;
esac
export DEBIAN_FRONTEND=noninteractive

log "${PRETTY_NAME:-Debian/Ubuntu} — apt update"
apt-get update -qq || die "apt-get update failed — no network/repo access?"

# ---- plain packages ---------------------------------------------------------
PKGS=()
command -v git  >/dev/null || PKGS+=(git)
command -v curl >/dev/null || PKGS+=(curl ca-certificates)
command -v sudo >/dev/null || PKGS+=(sudo)
command -v nginx >/dev/null || PKGS+=(nginx)
command -v certbot >/dev/null || PKGS+=(certbot)
if [ ${#PKGS[@]} -gt 0 ]; then
  log "apt: ${PKGS[*]}"
  apt-get install -y -qq "${PKGS[@]}"
else
  log "packages: all present"
fi

# ---- node.js ------------------------------------------------------------------
node_major() { command -v node >/dev/null 2>&1 && node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if [ "$(node_major)" -ge 18 ]; then
  log "node: keeping the existing $(node -v) (>= 18)"
else
  log "node: installing Node.js 22 (NodeSource)"
  NODE_SETUP="$(mktemp)"
  if curl -fsSL https://deb.nodesource.com/setup_22.x -o "$NODE_SETUP" \
     && bash "$NODE_SETUP" >/dev/null \
     && apt-get install -y -qq nodejs; then
    :
  else
    log "node: NodeSource unavailable for this release — trying the distro package"
    apt-get install -y -qq nodejs || die "node installation failed"
  fi
  rm -f "$NODE_SETUP"
  [ "$(node_major)" -ge 18 ] || die "node $(node -v 2>/dev/null || echo none) is below 18 — install Node.js 18+ and re-run"
  log "node: $(node -v)"
fi

# ---- summary -------------------------------------------------------------------
log "dependencies ready:"
log "  node    $(node -v)"
log "  npm     $(npm -v 2>/dev/null || echo '?')"
log "  nginx   $(nginx -v 2>&1 | sed 's/.*\///' )"
log "  certbot $(certbot --version 2>/dev/null || echo '?')"
log "  (want the Rust relay instead of Node? install rustup — https://rustup.rs — and set RELAY_IMPL=rust)"
log "next:"
log "  1. cp deploy/conf.example.env deploy/conf.env   (set DOMAIN — its DNS A record"
log "     must point at THIS server, and ports 80/443 must be reachable)"
log "  2. deploy/ks-step1.sh"
log "  3. sudo deploy/ks-step2.sh"
