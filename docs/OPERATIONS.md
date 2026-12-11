# Operating a keyslots relay

## The moving parts

| thing | where | notes |
|---|---|---|
| relay code (live) | `/opt/keyslots-relay/keyslots-relay-<hash>/` | locked `750/640`, owned `root:keyslots-relay` (read-only for relay user; outside `/home`) |
| relay state | `/var/lib/keyslots-relay/` | 0700: identity keypair (`identity.key` 0600), per-room Yjs logs (`.ylog`), ban list. **This is the relay's memory — never wipe it** |
| env file | `/etc/keyslots/relay.env` | 0600. Written once by step2; edit it to tune, re-run step2 to restart with it |
| unit | `/etc/systemd/system/keyslots-relay.service` | hardened (`ProtectSystem=strict`, `ProtectHome=true`, `MemoryDenyWriteExecute=true` for Rust) |
| vhost | `/etc/nginx/sites-available/keyslots-relay.conf` | managed by step2 (proxy mode; `access_log off` for visitor privacy) |
| staging | `$STAGE_DIR/` (default: `~/keyslots/staging`) | unprivileged build staging from step1; step2 copies to `/opt/keyslots-relay/` and prunes old trees |

## Health

```bash
deploy/verify.sh        # the whole battery, any time
systemctl status keyslots-relay
journalctl -u keyslots-relay -f     # follow
```

Expected steady state: one log line at start, then quiet. Room activity
is written to the `.ylog` files, not the journal.

## Disk

The relay appends to its room logs on every write. Watch the data
filesystem:

```bash
df -h /var/lib/keyslots-relay
```

`verify.sh` fails at ≥95% for a reason: on a full disk the relay
crash-loops with ENOSPC the moment a write lands, and the journal fills
with the same error. Free space (and check inodes: `df -i`). The logs
are per-room append-only; pruning old rooms is safe only by deleting the
whole room the relay no longer serves — when in doubt, grow the disk.

## Upgrades

```bash
cd ~/keyslots
git pull                    # (or copy the new tree over)
deploy/ks-step1.sh
sudo deploy/ks-step2.sh
```

Step2 rewrites the unit with the new hash, restarts, verifies, and prunes
the old locked tree. The data dir is untouched — rooms survive upgrades
and restarts (the `.ylog` format is stable per PROTOCOL.md).

## Two relays (redundancy / load)

Run the same deploy on a second box and mesh them (both directions):

```
# box A
KEYSLOTS_RELAY_PEERS=wss://box-b
KEYSLOTS_RELAY_MESH_BASE=wss://box-a
# box B
KEYSLOTS_RELAY_PEERS=wss://box-a
KEYSLOTS_RELAY_MESH_BASE=wss://box-b
```

Each relay is a full replica; a meshed pair gives you seamless failover
for the links both have seen. The join certificate (§11.7) is what each
side pays to be accepted by the other's identity.

## The security shape (what the install guarantees)

- **Web server user cannot read relay code, and relay cannot modify its
  own code.** The live relay tree sits under `/opt/keyslots-relay/`
  owned by `root:keyslots-relay` at `750/640` (with `750` on the Rust
  binary); only `/var/lib/keyslots-relay` is writable by the service.
- **Visitor & operator privacy.** The managed nginx vhost sets
  `access_log off` and `server_tokens off` so visitor IPs and room
  hashes are not logged to disk, and Let's Encrypt certs require no
  email address.
- **No public port in proxy mode.** Only 443 (TLS 1.2/1.3) and port 80
  (ACME renewal + HTTPS redirect) are exposed; the relay itself binds
  loopback (`127.0.0.1`).
- **`/__mesh` is blocked at nginx (`return 404`)** in proxy mode (only
  `/keyslots-*` is proxied); `verify.sh` asserts `/__mesh` cannot be
  upgraded from outside on every deploy.
- **Hardened unit** — `NoNewPrivileges`, `ProtectSystem=strict`,
  `ProtectHome=true`, `PrivateTmp`, `RestrictNamespaces`,
  `ReadWritePaths` limited to the data dir. `MemoryDenyWriteExecute=true`
  is enabled for `RELAY_IMPL=rust` and omitted for `RELAY_IMPL=node`
  (V8's JIT needs writable→executable transitions and traps on startup
  with it).
- **h2/WebSocket shape.** The vhost speaks h2 for normal traffic and
  accepts h1 for the WebSocket upgrade (browsers force h1; an Upgrade
  negotiated over h2 gets 426). verify.sh forces `--http1.1` on its WS
  checks for exactly this reason — a curl that negotiates h2 would report
  a false 426.

## Backups

One directory: `tar czf keyslots-relay-$(date +%F).tgz -C /var/lib keyslots-relay`
while the relay is stopped (or accept a torn last write — the Yjs logs
tolerate truncation on recovery, but a clean stop is free). Restore = put
it back, same owner (0700, `keyslots-relay`), start.
