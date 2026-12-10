# Telix architecture

_Updated 30 Nov 2026. The reasons behind each choice are in the [decision log](decisions/README.md)._

Telix is a peer-to-peer cloud: your devices link to each other directly, find each other through a
Kademlia-style mesh, and use a small bridge only to be introduced. There are no accounts. A device
is its own key pair, and trust comes from pairing.

```mermaid
flowchart LR
  subgraph Cloudflare
    B["Bridge<br/>Worker + Durable Object per network"]
    T["TURN relay<br/>(fallback only)"]
    DL["dl.telix.tech<br/>R2: node downloads"]
  end
  subgraph Home["Behind a home router"]
    P1["Browser tab<br/>(peer, ≤ 24 links)"]
    N1["Home node<br/>(peer, ≤ 64 links)"]
  end
  A["Anchor<br/>public server, ≤ 256 links"]
  P2["Phone or laptop elsewhere"]
  B -. introductions, presence .- P1
  B -. introductions, presence .- N1
  B -. introductions, presence .- A
  B -. introductions, presence .- P2
  P1 == encrypted WebRTC ==> A
  N1 == encrypted WebRTC ==> A
  P2 == encrypted WebRTC ==> N1
  P2 -. if direct fails .- T
```

## Parts

| Part | Where | What it does |
| --- | --- | --- |
| Bridge | Cloudflare Worker + one Durable Object per network (private repo, `src/index.ts`) | Checks each device owns its key, hands newcomers a sample of up to 24 peers (anchors first), tells devices when the peers they watch come and go, passes connection offers. Never carries app data. One WebSocket per identity. |
| Mesh | `client/telix.js`, `client/mesh-core.js`, `client/kademlia.js` | Peer IDs, Kademlia routing, WebRTC links ("threads"). Each device keeps about k × log2(N) links; messages hop by XOR distance. |
| SDK | `client/sdk.js` and friends | Your devices, contacts, presence, pairing, messages, file streams (`streams.js`), shared clipboard, AI on your devices (`ai.js`), tunnels (`tunnel.js`). |
| Browser app | telix.tech (private repo, `public/`) | Telix Drop. One tab per browser runs Telix (a Web Lock), because tabs share one key. |
| Native node | `node/telix-node.mjs`, `node/cli.mjs` | An always-on member of your devices: drop folder, Ollama AI, DNS over HTTPS, status on `127.0.0.1:7070/health`. Becomes an anchor if it has a public address, else a peer. |
| Bonjour | `node/bonjour.mjs` | Native nodes advertise `_telix._tcp` on the local network, pair with a 6-digit code (`telix node pair`), and send connection offers to nearby nodes over the LAN (TCP 7071) instead of the bridge. ADR 0014. |
| `telix` command | `node/cli.mjs`, compiled with Deno | `telix node install`, `status`, `logs`, `update`, `uninstall`, `nearby`, `pair`. Installs per user, no admin rights. |
| Installers | `install/install.sh`, `install/install.ps1`, served at `telix.tech/install.sh` and `/install.ps1` | Download the right build from `dl.telix.tech`, check its SHA-256, unpack, hand over to `telix node install`. |
| Anchor setup | `node/anchor.sh` | Hardens a Debian/Ubuntu server and runs the node in Docker as an anchor. |
| Builds | `node/build.mjs` | `deno compile` per platform: one executable with the node, SDK and node-datachannel. |

## How a Drop travels

1. Both devices are paired: each lists the other in its signed device list.
2. The sender's bridge connection says whether the target is online (presence for watched IDs only).
3. If there's no direct link yet, the sender sends a signed connection offer: straight over the
   LAN if both are native nodes on the same network (Bonjour), otherwise through the mesh or the
   bridge. WebRTC connects them directly; TURN is used only when both sides are behind strict NATs.
4. The file goes as end-to-end encrypted chunks. Your own devices accept automatically; contacts
   accept or decline; strangers are ignored.

## Trust and privacy

- A device's ID is the hash of its public signing key; the bridge checks ownership on connect.
- App data is encrypted per recipient with AES-256-GCM, sender and recipient bound in, so relays
  can't read, change, re-address, forge or replay it. Connection offers routed through the mesh are signed.
- Devices reject messages signed more than 5 minutes out of step, so clocks must be synced.
- Native nodes resolve DNS over HTTPS (Cloudflare 1.1.1.1 by default).
- Not hidden yet: who talks to whom, sizes and timing. Lookup replies aren't authenticated yet.

## Where things are kept

| What | Browser | Native node |
| --- | --- | --- |
| Key and pairing | IndexedDB | `~/.telix` (Windows: `%USERPROFILE%\.telix`) |
| Program | served by telix.tech | `~/.telix/app/versions/<version>`, linked from `~/.local/bin/telix` |
| Settings | in the page | `~/.telix/config.json` |
| Drops | the browser's downloads | `~/Telix Drops` |
| Log | none | macOS `~/Library/Logs/Telix/node.log`; Linux `journalctl --user -u telix-node`; Windows `%LOCALAPPDATA%\Telix\node.log` |
