# Telix

**Your devices on one network, wherever they are.**

The *ix* in Telix stands for **Information eXchange**: every exchange is between your own devices and
the contacts you choose, allowed by you, and when an AI uses your devices, recorded in a log you can check.

Telix is a peer-to-peer cloud. Phones, laptops, home computers and servers link to each other
directly over encrypted WebRTC connections, find each other through a Kademlia-style mesh, and use a
small bridge only for first introductions. There are no accounts: a device is its own key pair, and
trust comes from pairing: tap a device under **Nearby** on the same network, type a six-digit code
shown by your other device, or scan a QR code or open a link.

## Use it: nothing to install

1. Open **[telix.tech](https://telix.tech)** in any modern browser (Safari, Chrome, Firefox, Edge;
   phone, tablet or computer), type your name and this device's name, and tap **Save**. No app, no
   account, no email: the browser makes its own key, which never leaves it.
2. Tap **+ Add a device**. It shows a QR code and a six-digit code.
3. On your other device, open telix.tech, tap **Have a code?** and type the code; then tap **Allow**
   on the first. They're linked, on any network. Drag a file onto a device, or tap **Send text**.

Each browser is its own device (Safari and Chrome on one computer are two), and a private window
forgets its key when closed, so use a normal one. For an always-on computer at home there's an
optional one-command node: see [Run a node](docs/run-a-node.md).

## What's in this repository

This repository holds the open-source parts of Telix:

| Folder | What it is |
|---|---|
| [`client/`](client) | The Telix SDK and mesh for browsers and Node.js: pairing, devices, contacts, presence, encrypted messages and file streams, AI on your own devices, tunnels |
| [`node/`](node) | The native node and the `telix` command (`telix node install`, `status`, `logs`, `update`…): an always-on member of the mesh for Macs, Windows PCs, Linux boxes, Raspberry Pis and cloud servers, plus `build.mjs`, which compiles it into one program per platform with Deno, and `anchor.sh` to set up an anchor |
| [`install/`](install) | The installers for the native node (`install.sh` for macOS and Linux, `install.ps1` for Windows) |
| [`puck/`](puck) | The Telix Puck: a round voice assistant whose voice server runs at home, reached through a Telix tunnel |
| [`flower/`](flower) | Federated learning ([Flower](https://flower.ai)) across your devices through Telix tunnels: `telix fl start` on one, `telix fl join` on the others; handwritten digits no device can read alone |
| [`tests/sim.mjs`](tests/sim.mjs) | An in-memory simulation of the mesh with hundreds of peers |

## Guides

- **[Build on Telix](docs/build-on-telix.md)**: add devices, contacts, messaging, file drops and
  private AI to your own app with the SDK.
- **[Run an anchor](docs/run-an-anchor.md)**: lend the network an always-on server with a public
  address, set up in one command.
- **[Run a node](docs/run-a-node.md)**: run Telix on a computer at home, as one of your devices,
  with `telix node install`.
- **[Use your devices from Claude](docs/mcp.md)**: let Claude Desktop or Claude Code on that
  computer use your devices (MCP), off until you turn it on, with every call recorded.
- **[Federated learning with Flower](flower/README.md)**: train one model across your devices
  without moving their data: `telix fl start` on one, `telix fl join` on the others.
- **[Architecture](docs/architecture.md)**: the parts of Telix and how they fit together.
- **[Decision log](docs/decisions/README.md)**: why Telix is built the way it is, one record per
  decision.

## How it works

- **Bridge:** a Cloudflare Worker that introduces devices to each other, then steps back. It never
  carries app data.
- **Threads:** direct, encrypted WebRTC links between devices.
- **Anchors:** always-on nodes with a public address that hold the web steady.
- **Peers:** everyone else, from browser tabs to home machines behind routers.
- **MCP server:** every node serves the Model Context Protocol, so Claude Desktop or Claude Code
  can list your devices, send them text and ask their AI. Off until you turn it on, limited by a
  policy file, every call in a hash-chained audit log ([guide](docs/mcp.md)).
- **MCP routing (in progress):** a node connects to other MCP servers and to the tools on your
  other devices, and routes each call over the encrypted mesh, checked against policy and logged at
  both ends.

Each device keeps a bounded number of links (about `k × log2(N)`), and messages hop towards their
target by XOR distance, so the mesh grows with log N rather than N. Simulated with 1,000 peers:
100% delivery, 2.7 hops on average, and still 100% after 20% of peers leave.

All app data is encrypted end to end (AES-256-GCM, with sender and recipient bound in), so devices
that relay a message can't read, change, forge or replay it. More detail is in the
[SDK guide](docs/build-on-telix.md#how-the-mesh-keeps-data-private).

## Try it

```bash
git clone https://github.com/psybroot/telix.tech.git && cd telix.tech
npm test                    # simulate 200 peers: routing, encryption, churn (Node.js 22+)
node tests/sim.mjs 1000     # or any number of peers
```

`npm test` needs no install and no network. It checks that messages are delivered, that relays can't
read, change or forge them, and that the mesh recovers when peers leave. Before each release of
telix.tech, a fuller suite also runs this code against a real bridge: native nodes over real WebRTC,
browsers, Drop end to end, AI on your devices, DNS over HTTPS and TURN.

The live network and the first app built on it, **Telix Drop**, are at [telix.tech](https://telix.tech).

## Status

Telix is in early development. The API may change. Known gaps:

- **Routing integrity:** lookup replies aren't authenticated yet, so a malicious node could
  misdirect lookups (an eclipse attack).
- **Metadata:** relays can see who talks to whom, message sizes and timing.
- **Network membership:** anyone who knows a network's name can join it.

## Contact

mail@telix.tech. Bugs and feature requests: [GitHub issues](https://github.com/psybroot/telix.tech/issues). Non-profits: [telix.ngo](https://telix.ngo).

## Licence

[MIT](LICENSE), © 2026 Psybr Ltd.
