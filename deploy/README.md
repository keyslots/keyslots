# deploy/ — two-step deployment for Debian & Ubuntu servers

The relay is a small long-running Node or Rust service. Deployment is
**two steps**, the same shape as any careful web deploy:

| step | script | privileges | when |
|---|---|---|---|
| 0 — install deps | `deploy/ks-install.sh` | root | fresh servers, once (idempotent) |
| 1 — stage | `deploy/ks-step1.sh` | none | every release, repeatable |
| 2 — switch | `deploy/ks-step2.sh` | sudo (TTY) | every release, manual |
| health | `deploy/verify.sh` | none | any time |

```
cd ~/keyslots                # this repo, on the server
sudo deploy/ks-install.sh    # fresh servers only: node 22, nginx, certbot,
                             # git, sudo — installs only what is missing
deploy/ks-step1.sh           # stages the relay tree (Node or Rust binary)
sudo deploy/ks-step2.sh      # user + data dir + /opt install + systemd +
                             # (TLS + nginx), restarts, verifies
```

`ks-install` is for a box that has nothing yet (Debian 12/13 or Ubuntu
22.04/24.04): it is non-interactive and idempotent, and it is the only
step that installs packages. On a root-only box everything below it
simply runs as root — `ks-step2` drives `sudo`, which `ks-install` makes
sure exists.

`ks-step1` never touches system state (only the staging dir next to the
repo), so it is safe to re-run and safe to run on a whim. `ks-step2` is
idempotent too, but it is deliberately manual: creating a user, a service,
a certificate, and a vhost belongs in a session where someone can read
what is happening and answer sudo.

## Configuration

`deploy/conf.example.env` documents every knob; copy it to
`deploy/conf.env` and edit. The environment wins over the conf, so
one-offs (`HASH=... sudo deploy/ks-step2.sh`) need no file at all.

The three modes:

- **`MODE=proxy` (default, secure).** The relay binds `127.0.0.1:4500`;
  step2 obtains a Let's Encrypt certificate for `DOMAIN` (first run) and
  installs a managed nginx vhost that reverse-proxies it with the
  WebSocket upgrade headers. Nothing listens on a public port. Clients
  use `wss://DOMAIN/`.
- **`MODE=port`.** The relay binds `0.0.0.0:RELAY_PORT`; no nginx is
  installed or touched — your own load balancer / TLS termination sits in
  front. `KEYSLOTS_RELAY_TRUST_PROXY` is forced to `0` (the relay sees
  real IPs).
- **`MODE=off`.** You manage the reverse proxy yourself (e.g. an overlay
  owns the vhost). Step2 does only the relay-side work.

## The verification battery

`verify.sh` runs at the end of step2 and can be run any time. It checks,
in order:

1. **disk** — the data filesystem is <95% full (a full disk means the relay
   crash-loops with ENOSPC the moment a write lands);
2. **env consistency** (proxy mode) — the env file's host/port match what
   the managed nginx block proxies to (a mismatch would 502 silently);
3. **relay loopback** — a plain GET to `127.0.0.1:PORT` answers **426**:
   the relay *process* is listening (no nginx in the loop — a failure
   here means the service, not the proxy);
4. **site** (proxy mode) — `https://DOMAIN/` through nginx answers 426
   (502/503 = nginx up, relay down; 000/TLS errors = vhost/cert problem);
5. **WS upgrade** — forced **HTTP/1.1** (the vhost speaks h2, and nginx
   answers an Upgrade negotiated over h2 with 426; browsers force h1 for
   WebSocket, so this is the protocol that matters): want **101**;
6. **mesh closed** — `__mesh` must NOT upgrade from outside (a leaked mesh
   endpoint would let strangers join your mesh);
7. **overlay checks** — `overlay/verify.d/*.sh`, in name order.

On any failure: the service state + the last 30 journal lines, and a
non-zero exit.

## Overlay hooks (operator-specific work)

The public scripts are relay-only by design. If you have extra work —
e.g. you also serve a page from this server — drop an **`overlay/`
directory** next to `deploy/` (it is gitignored; it is yours, not the
public repo's):

```
overlay/
├── conf.env          # extra variables (your scripts read it themselves)
├── step1.sh          # runs LAST in ks-step1  (stage your additions)
├── step2.sh          # runs in ks-step2 INSTEAD OF the stock apply:
│                     #   you own the final restart ordering (and nginx,
│                     #   if MODE=off). verify.sh still runs afterwards.
└── verify.d/*.sh     # extra checks, run by verify.sh (name order)
```

Hooks receive `KS_REPO_DIR`, `KS_HASH`, `KS_STAGE_DIR`, `KS_MODE`,
`KS_CONF` (step2 adds `KS_RELAY_USER`, `KS_RELAY_DATA_DIR`,
`KS_RELAY_ENV_FILE`, `KS_RELAY_PORT`). Without an overlay, the stock
apply is: `nginx -s reload` + `systemctl restart keyslots-relay`.

## What step2 installs (proxy mode)

- system user `keyslots-relay` (first run), data dir `/var/lib/keyslots-relay`
  (0700, **never wiped** — it is the relay's memory), env file
  `/etc/keyslots/relay.env` (0600, written once, never clobbered —
  edit it to tune, re-run step2 to apply);
- `keyslots-relay.service` — hardened (`NoNewPrivileges`,
  `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp`,
  `RestrictNamespaces`, …; `MemoryDenyWriteExecute=true` is enabled for
  `RELAY_IMPL=rust` and omitted for `RELAY_IMPL=node` because V8's JIT
  traps on startup with it);
- the managed vhost `/etc/nginx/sites-available/keyslots-relay.conf`
  (`access_log off` for visitor privacy, TLS 1.2/1.3 only, proxies only
  `/keyslots-*`, blocks `/__mesh` with 404, keeps port-80 ACME renewal +
  HTTPS redirect, plus the Let's Encrypt certificate on first run without
  requiring an email address);
- the live relay tree installed under `/opt/keyslots-relay/keyslots-relay-<hash>/`,
  **owned by `root:keyslots-relay` at `750/640`** (read-only for the
  relay user; `750` on the Rust binary) — outside `/home`, so private
  `0700` home directories never break startup and neither nginx nor a
  compromised relay process can tamper with relay code.

## Upgrades

`ks-step1.sh && sudo ks-step2.sh` again. Step2 prunes old **locked**
relay trees (only root can remove them) and keeps the live one.
