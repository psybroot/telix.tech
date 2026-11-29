# Run a node

A Telix node is a computer that stays on the network all the time: a Mac mini, a desktop, a
Raspberry Pi or a home server. Join it to your devices and it can:

- receive files you drop to it from your phone or laptop, anywhere
- answer AI questions from your other devices with models running at home ([Ollama](https://ollama.com))
- let your devices reach ports on it, and it on them, through encrypted tunnels

It works behind a home router, with no ports to open. If it has a public address it becomes an
anchor by itself (see [Run an anchor](run-an-anchor.md)).

> A one-line installer (`telix node install`) for macOS, Windows and Linux is on its way. Until it's
> released, run the node from this repo as below.

## What you need

- macOS, Linux or a 64-bit Raspberry Pi OS
- [Node.js](https://nodejs.org) 22 or newer (`node --version`)
- git

## Start it

```bash
git clone https://github.com/psybroot/telix.tech.git && cd telix.tech/node
npm install
TELIX_URL=https://telix.tech node telix-node.mjs
```

It prints its ID and role, then joins the network. Press Ctrl-C to stop it.

## Make it one of your devices

1. On [telix.tech](https://telix.tech), open **My devices → Add a device** and copy the link.
2. Start the node with it:

   ```bash
   TELIX_URL=https://telix.tech TELIX_NAME="Mac mini" node telix-node.mjs --join "<the link>"
   ```

It now shows up in your devices on telix.tech. Files you drop to it are saved in `~/Telix Drops`.
You only need `--join` once: the pairing is saved in `~/.telix`.

To pair a second node with this one, run `node telix-node.mjs --invite` on the first. It prints a
one-time "add a device" link.

## AI on your devices

Install [Ollama](https://ollama.com) and a model on the node's computer:

```bash
ollama pull llama3.2
```

When the node starts and finds Ollama, an **Ask AI** button appears next to it on your other
devices. Only your own devices can use it, unless you set `TELIX_AI_FRIENDS=1`.

## Start it automatically

- **macOS:** [`node/macos/tech.telix.node.plist`](../node/macos/tech.telix.node.plist) is a launchd
  agent that starts the node at login and restarts it if it stops. The steps are in the file.
- **Linux and Raspberry Pi:** [`node/linux/telix-node.service`](../node/linux/telix-node.service) is
  a systemd unit. The steps are at the top of the file.
- **Docker:** `TELIX_URL=https://telix.tech docker compose -f node/docker-compose.yml up -d --build`
  from the repo's top folder.

For an always-on Mac, also turn on **Start up automatically after a power failure** and
**Prevent automatic sleeping** in System Settings.

## Check on it

```bash
curl -s 127.0.0.1:7070/health
```

It answers with the node's ID, role, links and whether it's reachable. A 503 means it has no links
yet.

## Settings

All settings are environment variables.

| Setting | Default | |
|---|---|---|
| `TELIX_URL` | (required) | the bridge, e.g. `https://telix.tech` |
| `TELIX_NAME` | the computer's name | this device's name |
| `TELIX_NETWORK` | `main` | network name |
| `TELIX_ROLE` | `auto` | `auto`, `anchor` or `peer`. `auto` becomes an anchor if it has a public address |
| `TELIX_DATA_DIR` | `~/.telix` | where the node's key and pairing are kept |
| `TELIX_DROP_DIR` | `~/Telix Drops` | where files dropped to it are saved |
| `TELIX_HTTP_HOST` / `TELIX_HTTP_PORT` | `127.0.0.1` / `7070` | status page; port `0` turns it off |
| `TELIX_UDP_PORTS` | any | WebRTC UDP port range, e.g. `40000-40100`, for firewalls |
| `TELIX_AI` | `auto` | offer local AI: `auto` (if Ollama answers), `on` or `off` |
| `TELIX_OLLAMA_URL` | `http://127.0.0.1:11434` | where Ollama is |
| `TELIX_AI_FRIENDS` | off | `1` lets friends use this node's AI too |
| `TELIX_DOH` | `on` | DNS over HTTPS: `on` (Cloudflare 1.1.1.1), `off`, or your own endpoints, comma-separated |
| `TELIX_DOH_STRICT` | off | `1` never falls back to the system's DNS |
| `TELIX_EXPOSE` | none | ports your other devices may reach here, e.g. `8000,22` |
| `TELIX_FORWARD` | none | reach ports on your other devices from here, e.g. `18000=Mac mini:8000` |
| `TELIX_PUBLIC_URL` | `TELIX_URL` | site address used in invite links |

## Build the installer yourself

`node/build.mjs` packages the node for each platform (Node.js runtime, bundled code and the WebRTC
library), and `install/install.sh` and `install/install.ps1` download and set it up as the `telix`
command:

```bash
cd node && npm install
npm run build -- --targets darwin-arm64    # or leave out --targets for all platforms → ../dist/
```

Targets: `darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`, `linux-x64`, `linux-arm64`, and
the musl builds of the two Linux targets. To install from your own build, serve `dist/` and set
`TELIX_DL` to its address before running `dist/install.sh`.

## DNS over HTTPS

The node looks up every name it uses (the bridge, STUN and TURN servers) over encrypted DNS, through
Cloudflare's 1.1.1.1 by default, so your home network or internet provider can't see or redirect
those lookups. Answers are cached, so it costs one extra round trip per name.
