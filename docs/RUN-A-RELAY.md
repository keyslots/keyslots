# Run a KeySlots relay

About ten minutes on a Debian or Ubuntu Linux server — no prior
KeySlots knowledge needed.

A relay is a small, always-on WebSocket server that stores shared slot
links (validating every write: signature, proof-of-work, immutability,
authorship) and optionally replicates with peer relays over the mesh.
It stores **ciphertext only** — never video files, never accounts, and
it cannot read users' private vaults.

## Privacy & where to host (VPS vs home PC / WSL)

* **Best option for privacy & uptime — a small Linux VPS (€3–5/month).**
  Debian 12/13 or Ubuntu 22.04/24.04 on a cheap VPS gives you a static
  public IP, 24/7 uptime, and keeps your **home IP address completely
  separate** from your relay's DNS name.
* **Home PC or Windows WSL2.** Running a relay on WSL2 works for
  testing, learning, or a private LAN relay (enable systemd by putting
  `[boot]\nsystemd=true` in `/etc/wsl.conf` and running `wsl --shutdown`).
  However, exposing a **public** relay from a home connection publishes
  your home IP in DNS, requires router port-forwarding (ports 80 & 443),
  and stops whenever your PC sleeps — so for public hosting, a small VPS
  is much safer for your privacy.
* **Privacy defaults built into the deploy scripts:**
  * The relay runs as a locked-down system user (`keyslots-relay`) with
    `ProtectHome=true` and `ProtectSystem=strict` — it cannot read your
    home directory or modify its own code.
  * The managed nginx reverse proxy sets **`access_log off`** so visitor
    IPs and room hashes are not written to disk logs.
  * Let's Encrypt certificates are requested without requiring an email
    address (leave `CERTBOT_EMAIL` empty in `conf.env`).
  * `/__mesh` is blocked from the public internet at nginx by default.

## 0. What you need

* A **Debian 12/13** or **Ubuntu 22.04/24.04** machine with a public IP.
* A DNS name pointing at that IP (e.g. `relay.yourdomain.org` — an `A`
  and/or `AAAA` record) for the TLS certificate.
* Ports **80** and **443** open in your firewall (port 80 is used only
  for Let's Encrypt certificate issuance/renewal and redirecting to 443).
* That's it — Step 2 installs Node.js, nginx, certbot, git, and sudo
  automatically.

## 1. Get the code

```bash
git clone https://github.com/keyslots/keyslots.git ~/keyslots
cd ~/keyslots
```

(Or copy the tree any other way — the scripts use git HEAD or a `.stamp`
file to tag each staged build deterministically.)

## 2. Install dependencies (fresh servers only)

```bash
sudo deploy/ks-install.sh
```

Idempotent and non-interactive: installs Node.js 22 (keeps an existing
Node ≥ 18), nginx, certbot, git, curl, ca-certificates, and sudo —
touching only what is missing.

> **Want the Rust relay (`relay-rs`, recommended for production)?**
> Install the Rust toolchain (`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`)
> and set `RELAY_IMPL=rust` in `deploy/conf.env` below. The deploy
> scripts build the release binary, install it read-only under
> `/opt/keyslots-relay/`, and enable `MemoryDenyWriteExecute=true` in
> systemd.

## 3. Configure

```bash
cd ~/keyslots
cp deploy/conf.example.env deploy/conf.env
$EDITOR deploy/conf.env
```

Minimal configuration (change `DOMAIN` to your real hostname):

```ini
MODE=proxy
DOMAIN=relay.yourdomain.org
# Optional: use the Rust relay instead of Node
#RELAY_IMPL=rust
# Optional: replicate with an existing relay on the public network
KEYSLOTS_RELAY_PEERS=wss://keyslots.app
```

## 4. Deploy (two steps)

```bash
deploy/ks-step1.sh       # non-privileged: builds & stages the relay
sudo deploy/ks-step2.sh  # privileged: user, /opt install, systemd, TLS, nginx, verify
```

`ks-step1.sh` never needs `sudo` and never touches system state.
`ks-step2.sh` is idempotent and safe to re-run; on the first run it
obtains a Let's Encrypt TLS certificate automatically (no email prompt).

## 5. Check the verification output

At the end of `ks-step2.sh` you should see:

```text
[+] relay loopback: HTTP 426 (listening on 127.0.0.1:4500)
[+] site (through nginx): HTTP 426 (relay reachable)
[+] relay WS upgrade: 101
[+] mesh not upgradeable from outside: 404
[+] verification OK
[+] Live relay: wss://relay.yourdomain.org/
```

If anything fails, the script tells you which layer failed (loopback =
relay process; site/WS = nginx/TLS) and prints the last 30 journal
lines. You can re-run `deploy/verify.sh` at any time without `sudo`.

## 6. Using your relay

* **In the KeySlots app:** Open the key menu (top right) → **⚙ Relays**
  and add `wss://relay.yourdomain.org`. Your browser immediately syncs
  with it alongside the other relays in your list.
* **To mesh with other relays:** Set `KEYSLOTS_RELAY_PEERS` (and
  optionally `KEYSLOTS_RELAY_MESH_BASE`) in `/etc/keyslots/relay.env`
  and run `sudo systemctl restart keyslots-relay`. Each relay validates
  every update independently — peers never have to be trusted.

## Day-to-day operations

See [OPERATIONS.md](OPERATIONS.md) for upgrades, disk checks, backups,
and security details, and [deploy/README.md](../deploy/README.md) for
advanced modes (`MODE=port`, `MODE=off`, and overlay hooks).
