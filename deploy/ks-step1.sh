#!/bin/bash
set -euo pipefail

# ks-step1.sh — the NON-PRIVILEGED, REPEAT step. Run on the server as your
# normal user (no sudo anywhere):
#
#   cd ~/keyslots && deploy/ks-step1.sh
#
# It stages the relay tree (src + node_modules) into
#   $STAGE_DIR/keyslots-relay-<hash>/
# from the public repo at REPO_DIR — building from exactly the commit the
# tree carries (.stamp, or the git HEAD when the tree is a git checkout),
# so the artifact is deterministic per commit. It does NOT make anything
# live; the switch is the manual privileged step:
#
#   sudo deploy/ks-step2.sh        (TTY so sudo can prompt)
#
# Overlay hook: if $REPO_DIR/overlay/step1.sh exists it is run LAST, with
# KS_REPO_DIR / KS_HASH / KS_STAGE_DIR / KS_MODE / KS_CONF in the
# environment — that is where operator-specific staging (e.g. building and
# staging a page) belongs. The overlay is never part of the public repo
# (it is gitignored); it simply has to be present when you want it.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF="$SCRIPT_DIR/conf.env"
DEPLOY_USER="${SUDO_USER:-$(whoami)}"
DEPLOY_HOME="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"

log() { echo -e "\033[1;34m[+]\033[0m $*"; }
die() { echo "[-] $*" >&2; exit 1; }

# cv NAME DEFAULT — value from the environment, else conf.env, else default;
# a leading ~ expands to the DEPLOYING user's home (so a conf written for
# a normal user is read the same way from sudo, where ~ would mean /root).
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
RELAY_IMPL="$(cv RELAY_IMPL node)"
REPO_DIR="$(cv REPO_DIR ~/keyslots)"
RELAY_PORT="$(cv RELAY_PORT 4500)"
RELAY_USER="$(cv RELAY_USER keyslots-relay)"
STAGE_DIR="$(cv STAGE_DIR "$REPO_DIR/staging")"

if [ "$RELAY_IMPL" = "rust" ]; then
  command -v cargo >/dev/null || die "cargo is not installed (RELAY_IMPL=rust requires Rust >= 1.85 — install via https://rustup.rs)"
  [ -f "$REPO_DIR/relay-rs/Cargo.toml" ] || \
    die "no Rust relay at $REPO_DIR/relay-rs (missing Cargo.toml)"
  RUST_MINOR="$(rustc --version 2>/dev/null | sed -n 's/^rustc 1\.\([0-9]*\)\..*/\1/p')"
  if [ -n "$RUST_MINOR" ] && [ "$RUST_MINOR" -lt 85 ]; then
    die "rustc $(rustc --version) is too old (need >= 1.85; install a current toolchain via https://rustup.rs)"
  fi
else
  command -v node >/dev/null || die "node is not installed (the relay needs Node.js 18+) — see docs/RUN-A-RELAY.md"
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$NODE_MAJOR" -ge 18 ] || die "node $NODE_MAJOR is too old (18+ required) — install a current Node (NodeSource), see docs/RUN-A-RELAY.md"
  [ -f "$REPO_DIR/relay/src/relay.mjs" ] || \
    die "no public repo at $REPO_DIR (missing relay/src/relay.mjs) — clone/copy the keyslots repo there, or set REPO_DIR in deploy/conf.env"
fi

# ---- the commit this tree is (deterministic artifact) --------------------------
HASH="${HASH:-}"
if [ -z "$HASH" ] && [ -f "$REPO_DIR/.stamp" ]; then HASH="$(tr -d '[:space:]' < "$REPO_DIR/.stamp")"
elif [ -z "$HASH" ] && git -C "$REPO_DIR" rev-parse HEAD >/dev/null 2>&1; then HASH="$(git -C "$REPO_DIR" rev-parse HEAD)"
fi
[[ "$HASH" =~ ^[0-9a-f]{7,40}$ ]] || \
  die "cannot determine the tree's commit (no .stamp, not a git checkout) — set HASH=... or keep the .stamp file"
log "Staging relay from $REPO_DIR @ ${HASH:0:12}"

# ---- stage the relay tree -------------------------------------------------------
RELAY_DIR="$STAGE_DIR/keyslots-relay-$HASH"
# A previous root step may have LOCKED an existing tree (relay-user-owned).
# A normal user cannot remove it — say exactly what to do instead of dying
# on a cryptic rm error.
if [ -d "$RELAY_DIR" ]; then
  rm -rf "$RELAY_DIR" 2>/dev/null || true
  if [ -d "$RELAY_DIR" ]; then
    die "$RELAY_DIR exists and is locked (owned by $RELAY_USER from a previous root step). Remove it with root first, then re-run:
        sudo rm -rf $RELAY_DIR"
  fi
fi
TMP="$RELAY_DIR.incoming"
rm -rf "$TMP"
mkdir -p "$TMP"
if [ "$RELAY_IMPL" = "rust" ]; then
  log "building Rust relay (cargo build --release)"
  ( cd "$REPO_DIR/relay-rs" && cargo build --release --locked )
  mkdir -p "$TMP/bin"
  cp "$REPO_DIR/relay-rs/target/release/keyslots-relay" "$TMP/bin/keyslots-relay"
  chmod 750 "$TMP/bin/keyslots-relay"
else
  cp -r "$REPO_DIR/relay/src" "$TMP/"
  cp "$REPO_DIR/relay/package.json" "$REPO_DIR/relay/package-lock.json" "$TMP/"
  ( cd "$TMP" && npm ci --omit=dev --silent --no-audit --no-fund )
fi
rm -rf "$RELAY_DIR"
mv "$TMP" "$RELAY_DIR"
find "$RELAY_DIR" -type d -exec chmod 750 {} +
find "$RELAY_DIR" -type f -exec chmod 640 {} +
[ -f "$RELAY_DIR/bin/keyslots-relay" ] && chmod 750 "$RELAY_DIR/bin/keyslots-relay"
echo "$HASH" > "$STAGE_DIR/.keyslots-staged"
log "staged $RELAY_DIR ($(du -sh "$RELAY_DIR" | cut -f1), impl: $RELAY_IMPL)"

# ---- overlay hook (operator-specific staging, e.g. a page) ---------------------
if [ -f "$REPO_DIR/overlay/step1.sh" ]; then
  log "overlay: running overlay/step1.sh"
  KS_REPO_DIR="$REPO_DIR" KS_HASH="$HASH" KS_STAGE_DIR="$STAGE_DIR" \
  KS_MODE="$MODE" KS_CONF="$CONF" bash "$REPO_DIR/overlay/step1.sh"
fi

echo
log "Staged (NOT live yet). To go live (manual, privileged, TTY):"
log "    sudo $SCRIPT_DIR/ks-step2.sh"
