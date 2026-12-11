# keyslots-relay (Node.js)

The validating star: a WebSocket relay that keeps the latest state of
every link room it has seen, persists it to disk (ciphertext only),
validates every write before storing it, and replicates rooms with peer
relays (the mesh).

Requires Node.js 18+.

## Run

```bash
npm install
npm start                    # ws://0.0.0.0:4500
```

### Environment

| variable | default | meaning |
|---|---|---|
| `KEYSLOTS_RELAY_HOST` | `0.0.0.0` | bind address (`127.0.0.1` behind a reverse proxy) |
| `KEYSLOTS_RELAY_PORT` | `4500` | listen port |
| `KEYSLOTS_RELAY_DATA` | `./data` | data dir: identity keypair, per-room `.ylog`s, ban list. Keep it — it is the relay's memory |
| `KEYSLOTS_RELAY_POW_BITS` | `12` | proof-of-work a NEW link's address must carry |
| `KEYSLOTS_RELAY_POW_RAISE_CAP` | `16` | max PoW-floor escalation for a repeat offender (bits) |
| `KEYSLOTS_RELAY_MAX_VIOLATIONS` | `20` | structural violations within the window before an IP ban |
| `KEYSLOTS_RELAY_WINDOW_MS` | `600000` | the violation window (10 min) |
| `KEYSLOTS_RELAY_BAN_MS` | `86400000` | IP ban length (24 h, persisted) |
| `KEYSLOTS_RELAY_MAX_PAYLOAD` | `262144` | largest accepted client message (256 KiB; mesh room sync allows ≥ 2 MiB) |
| `KEYSLOTS_RELAY_MAX_CONNS_PER_IP` | `64` | max concurrent WebSocket connections per client IP (close `4429`) |
| `KEYSLOTS_RELAY_TRUST_PROXY` | off | read the client IP from `X-Real-IP` (set when behind a local reverse proxy) |
| `KEYSLOTS_RELAY_DEBUG` | off | log room-level detail |
| `KEYSLOTS_RELAY_PEERS` | — | comma-separated mesh peer base URLs |
| `KEYSLOTS_RELAY_MESH_BASE` | — | how peers reach THIS relay (announced to them) |
| `KEYSLOTS_RELAY_MESH_DISCOVER` | off | also dial bases peers gossip about (`1` to enable; a gossiped base is data, not a command) |
| `KEYSLOTS_RELAY_MESH_MAX_PEERS` | `8` | cap on live mesh peer connections |
| `KEYSLOTS_RELAY_MESH_TRUSTED_CIDRS` | — | extra CIDRs allowed for DISCOVERED ip-literal bases (e.g. a LAN mesh) |
| `KEYSLOTS_RELAY_JOIN_BITS` | `22` | proof-of-work a peer relay's join certificate must carry (base difficulty) |
| `KEYSLOTS_RELAY_JOIN_TIMEOUT_MS` | `120000` | time allowed for a peer's join certificate PoW |
| `KEYSLOTS_RELAY_JOIN_MAX_PENDING` | `8` | concurrent pending join handshakes |
| `KEYSLOTS_RELAY_JOIN_LEASE_MS` | `3600000` | how long a completed join handshake is remembered (re-joins within the lease are free) |

## Rooms

One WebSocket connection per room; the URL path is the room:

- `/keyslots-<32-hex>` — a public link. The relay can decrypt the
  obfuscation (the key derives from the room hash — public by design) and
  enforces the full rule: the init hashes to the address and is signed by
  the seed its payload names; every revision is signed by that seed;
  stored revisions are immutable.
- `/keyslots-private-<16-hex>-<32-hex>` — a private link room (symmetric
  with public). Content is AES-256-GCM encrypted and undecryptable to the
  relay; it validates the hybrid envelope header, ownership, PoW, and
  immutability.
- `/keyslots-private-<16-hex>` — a seed's lightweight encrypted private
  index (`records["index"]`, listing the seed's private link hashes and
  timestamps).
- `/__mesh` — relay-to-relay only (join certificate required). It is never
  upgradeable from outside; the deploy verification asserts it.

Messages are JSON envelopes `{t, d}`; `d` is a base64 Yjs update. A room
connection starts with the full current state, then deltas. See
[PROTOCOL.md](../PROTOCOL.md) for the full wire spec.

## Validation and the cost of offence

The relay checks every write before storing it: hybrid signatures
(Ed25519 + NIST FIPS 205 SLH-DSA-SHA2-128f over the content digest),
proof of work for new addresses and revisions, authorship and
immutability, and tombstones are final.

- **End clients are priced by IP.** Structural garbage (not even a valid
  envelope) is a violation: enough of them bans the IP (persisted, close
  code 4403). A well-formed but invalid write (e.g. under-mined) raises
  that IP's PoW floor by one bit per offence — capped, windowed, decaying.
  Content offences never ban: a browser behind a flaky NAT should not be
  locked out.
- **Peer relays are priced by identity.** A relay joins the mesh with a
  proof-of-work join certificate bound to its long-lived identity (see
  PROTOCOL.md §11.7). Offences raise that identity's standing, which
  raises both the difficulty of its next join certificate and the PoW its
  writes must carry — exponentially, capped, decaying. At the cap the peer
  is severed (temporarily, until its standing decays). An IP ban on a
  known peer is a no-op: identity is the stable billable key.

## The mesh

With `KEYSLOTS_RELAY_PEERS` set, the relay maintains one control
connection per peer (`/__mesh`: room list + announced base URL) plus one
plain room connection per shared room. One reachable direction suffices —
a star broadcast reaches every client, so a single room connection carries
content both ways. The store rule (store + rebroadcast only when the room
state actually grew) is the loop breaker: knowledge is monotone, so a
duplicate dies at every hop. A fresh relay bootstraps full room history
from the mesh automatically.

## Tests

```bash
npm test                 # star + multi + mesh + join + standing
node test/star.mjs       # the validating store: signatures, PoW, floor
                         # escalation, authorship, tombstones, bans, restart
                         # persistence, private rooms (~70 checks)
node test/multi.mjs      # multi-relay availability across a 3-relay mesh
node test/mesh.mjs       # mesh replication, loop breaker, bootstrap
node test/join.mjs       # the join certificate: PoW, binding, one re-mint
node test/standing.mjs   # per-identity standing: escalation, cap, decay
node test/entrypoint.mjs # CLI entrypoint behaviour (incl. symlinked paths)
```

## Deploy

For a fresh Debian server, use [`deploy/`](../deploy/) (two steps:
non-privileged stage + one manual privileged step) and
[`docs/RUN-A-RELAY.md`](../docs/RUN-A-RELAY.md). The Rust relay
([`relay-rs/`](../relay-rs/)) is a drop-in alternative: same protocol,
same env vars, same on-disk format.
