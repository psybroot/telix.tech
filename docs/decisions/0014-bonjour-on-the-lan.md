---
status: accepted
date: 2026-12-09
---

# 0014. Bonjour on the local network: find, pair with a code, signal directly

## Context and problem

Native nodes on the same home network (a Mac mini, an old Linux box, a laptop) only knew about
each other through the bridge. Pairing needed a link copied from a browser tab within 15 minutes,
which is awkward for a headless node reached over SSH. And setting up a thread between two
devices in the same room went through the bridge on the internet, so it failed when the internet
was down, even though the devices could reach each other directly.

## Decision drivers

- A headless node should be pairable from a terminal, without a browser.
- Nothing on the LAN is trusted: anyone on the same Wi-Fi can send packets.
- Devices in the same place should keep working with each other without the bridge.
- One executable per platform (ADR on Deno packaging): no system daemons, no native add-ons.

## Considered options

1. **Bonjour (mDNS) in the node, with an HTTP endpoint on the LAN.** Advertise `_telix._tcp`,
   browse for others, pair with a short code, and carry signed WebRTC signals over the LAN.
2. Use the system's Bonjour (`dns-sd`, Avahi). Different on every OS, often missing on servers.
3. Pair by QR code shown in the terminal. Still needs a browser or phone to scan it.
4. Leave it to the bridge. No pairing without a browser; nothing works without the internet.

## Decision

Option 1, in `node/bonjour.mjs`, using the pure-JavaScript `multicast-dns` package (works under
Node.js and in the Deno-compiled program):

- **Advertise and browse.** Each node advertises `<name> <id6>._telix._tcp.local` with TXT
  `id`, `v`, `role` and `net`, and an A record for `telix-<id8>.local`. Nodes on another Telix
  network name are ignored. `telix node nearby` lists what it found.
- **Nearby pairing.** `telix node pair <name>` sends the asking node's ID, public key and a random
  value to the other node's LAN port (TCP 7071). It answers with its own key and random value.
  Each side checks the key hashes to the node ID it claims, and both compute a 6-digit code from
  both IDs and both random values. A person types the code shown on the asking device into the
  other (`telix node pair --accept <code>`). That releases an ordinary device invite, bound to
  the asking node's ID (`createInvite(…, { onlyFrom })`), and the asking node joins with it over
  the mesh, exactly as with a link. At most 3 requests wait at once and 10 arrive per minute;
  each lasts 2 minutes.
- **LAN signalling.** `MeshCore.localSignal` sends a WebRTC offer or answer straight to a
  nearby node over HTTP. Signals are signed by the sender's node key, and checked exactly like
  signals routed through the mesh. A reply goes to the address a verified signal came from. If
  both sides dial at once, an offer that came over the LAN wins over one that didn't, so the LAN
  path survives when the internet doesn't. If the LAN endpoint can't be reached, the node uses
  the mesh and the bridge as before.
- **Prefer the LAN for your own devices.** A node keeps a direct thread (not pruned when idle)
  to each of your devices it finds nearby.
- **Local commands** (`nearby`, `pair`) talk to the running node on its status port with a
  token from `~/.telix/control-token` (mode 600), and are refused from web pages (any Origin).
- `TELIX_BONJOUR=off` turns all of this off; `TELIX_LAN_PORT` moves the port.

## Consequences

- Good: a headless node pairs from a terminal in one step each side, with a human check that
  defeats a device on the same Wi-Fi trying to pair at the same time.
- Good: your devices in one place link directly; Drops and AI between them stay on the LAN and
  keep working while the internet is down (once the nodes are running).
- Good: a stolen invite token is useless (bound to one node ID), and the refused attempt doesn't
  use it up; forged LAN signals are counted as rejected and change nothing.
- Bad: every node now announces its name, node ID and version on the local network. Turn it off
  with `TELIX_BONJOUR=off` on networks you don't trust.
- Bad: one more open TCP port (7071) on the LAN; firewalls need UDP 5353 and TCP 7071.
- Bad: the 6-digit code gives one-in-a-million odds per attempt against someone racing a real
  request; requests are rate-limited to keep that small.
- Neutral: browsers and phones can't use Bonjour; they still pair with links.
- Neutral: a node still needs the bridge to start (it fetches ICE servers and its first links);
  starting fully offline is later work.

## More information

- Tests: `tests/bonjour.mjs` (Node.js and Deno): discovery, pairing, wrong code, bound invite,
  forged signal, and a direct LAN thread carrying text and a 300 KB file with a bridge that
  passes no signals (`tests/fake-bridge.mjs`, `TELIX_TEST_NO_RELAY=1`).
- Docs: `docs/run-a-node.md`, "On the same network (Bonjour)".
