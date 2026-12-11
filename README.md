# KeySlots

**KeySlots** is a local-first, zero-account web3 app for annotating and
stitching YouTube video clips (*slots* and *stories*), backed by a
network of small, independent validating relays.

👉 **Use the official app at [keyslots.app](https://keyslots.app)** —
no setup, no login, no server knowing who you are.

## How it works

Identity is a **12-word BIP-39 seed** kept on your device. From that
single seed, the app deterministically derives:

* a **hybrid Ed25519 + SLH-DSA-SHA2-128f** (NIST FIPS 205 pure
  hash-based post-quantum) signing identity,
* an independent **AES-256-GCM** key (via PBKDF2-SHA256) for your
  end-to-end encrypted private library.

Every shared link carries a 32-hex (128-bit) content-addressed hash,
proof of work, and hybrid signatures from the author's seed. Every
revision must be signed by the same seed and carry fresh proof of work,
so only the author can edit or tombstone a link. Relays validate every
write cryptographically before storing **ciphertext only** — they keep
your links alive without being able to read your private vault.

```
   your browser ──WebSocket──▶ relay (validating store, Yjs rooms)
                                 │  mesh (relays replicate with each other)
                                 ▼
                               relay  ◀──WebSocket── other browsers
```

## What's in this repo

| path | what it is |
|---|---|
| [`relay-rs/`](relay-rs/) | **recommended** relay in pure Rust — memory-safe, compiled, interchangeable on-disk format |
| [`relay/`](relay/) | reference relay in Node.js — byte-compatible with `relay-rs` |
| [`app/`](app/) | client source code — published for full transparency, security auditing, and offline/local personal use |
| [`PROTOCOL.md`](PROTOCOL.md) | normative protocol spec — rooms, envelopes, hybrid signatures, PoW, standing, relay mesh |
| [`deploy/`](deploy/) | two-step deployment scripts for Debian & Ubuntu servers |
| [`docs/`](docs/) | [run a relay](docs/RUN-A-RELAY.md) in ~10 minutes · [operations](docs/OPERATIONS.md) |
| [`STORY.md`](STORY.md) | the story behind KeySlots |

## Help decentralize the network: run a relay

Anyone with a small Debian/Ubuntu VPS can run a relay and join the mesh
so shared links stay resilient even if any single relay goes down. See
**[docs/RUN-A-RELAY.md](docs/RUN-A-RELAY.md)** for the 10-minute setup
(supports both `relay-rs` and Node).

**Quick local run (Rust, recommended):**

```bash
cd relay-rs
cargo build --release
./target/release/keyslots-relay      # ws://0.0.0.0:4500
```

**Or Node.js (18+):**

```bash
cd relay
npm install
npm start                            # ws://0.0.0.0:4500
```

## Audit or run the client offline

Because KeySlots holds your 12-word seed in the browser, the full client
source is published in [`app/`](app/) so anyone can audit what runs at
[keyslots.app](https://keyslots.app) or build a local offline copy:

```bash
cd app
npm install
npm run build                        # -> dist/app.js (single offline bundle)
# open app/index.html locally in a browser
```

## Why a link stays open (and spam stays out)

* Each link is one **room** on a relay (symmetric for public links and
  per-link private rooms, plus a lightweight encrypted private index).
* Relays **mesh**: they replicate validated rooms across peers with no
  consensus required — every relay independently re-validates every byte.
* **Two-layer abuse defence:** structural garbage is counted toward an
  IP ban (`4403`); valid-signature protocol offences escalate proof-of-work
  difficulty exponentially (per IP for clients, per cryptographic
  identity for mesh peers). Details: [PROTOCOL.md §8, §11.7](PROTOCOL.md).

## License & branding

Source code is licensed under **[MPL-2.0](LICENSE)**.

The license covers the code, not the **KeySlots** name or the
`keyslots.app` branding — if you host a modified fork of the client,
please use a distinct name and branding so users are not confused with
the official deployment at [keyslots.app](https://keyslots.app).

## Donating
If you want to support KeySlots to remain free for everybody, what is a better
way than to send some Satoshis :) We are all Satoshi!

BTC: `bc1q472mmr806e8595v50e9ngmtktztxma4sv0f380`

The corresponding QR with no amount, the same one the app shows in its donate dialog:

![BTC donation QR](docs/btc-donate-qr.svg)

Or with PayPal — the same hosted button the app's donate dialog renders:

[![Donate with PayPal](https://www.paypalobjects.com/en_US/i/btn/btn_donate_LG.gif)](https://www.paypal.com/donate/?hosted_button_id=YAJVJ67FQFNA2)