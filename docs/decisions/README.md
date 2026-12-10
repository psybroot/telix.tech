# Decision log

Architecture decision records (ADRs) for Telix: one file per decision, in the
[MADR](https://adr.github.io/madr/) style. See [adr.github.io](https://adr.github.io/) and
[ADR 0001](0001-record-architecture-decisions.md). The big picture is in
[Telix architecture](../architecture.md).

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | accepted |
| [0002](0002-bridge-introduces-only.md) | The bridge only makes introductions | accepted |
| [0003](0003-kademlia-mesh-over-webrtc.md) | A Kademlia-style mesh over WebRTC | accepted |
| [0004](0004-devices-are-key-pairs.md) | No accounts: a device is its key pair | accepted |
| [0005](0005-end-to-end-encryption.md) | End-to-end encryption for all app data | accepted |
| [0006](0006-one-connection-per-identity.md) | One connection per identity | accepted |
| [0007](0007-native-node-per-user-install.md) | The native node installs per user as the telix command | accepted |
| [0008](0008-compile-node-with-deno.md) | Compile the node with Deno | accepted |
| [0009](0009-downloads-on-r2.md) | Downloads on dl.telix.tech, installers on telix.tech | accepted |
| [0010](0010-dns-over-https-for-nodes.md) | DNS over HTTPS for native nodes | accepted |
| [0011](0011-anchors-via-anchor-sh.md) | Anchors are set up with anchor.sh and updated by fetch and reset | accepted |
| [0012](0012-node-serves-mcp-locally.md) | Each node serves MCP on its own machine | proposed |
| [0013](0013-mcp-default-off-with-audit.md) | MCP is off by default, granted by name and audited | proposed |
| [0014](0014-bonjour-on-the-lan.md) | Bonjour on the local network: find, pair with a code, signal directly | accepted |
| [0015](0015-public-listeners-on-tunnels.md) | Tunnels can listen publicly; TLS ends at home | proposed |

## Adding one

Copy [`adr-template.md`](adr-template.md) to the next number, fill it in, and open a pull request.
Status is `proposed` until merged as `accepted`. Don't rewrite an accepted ADR: write a new one that
supersedes it and set the old one's status to `superseded by NNNN`.
