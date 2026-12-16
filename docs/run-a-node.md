# Run a node

A Telix node is a computer that stays on the network all the time: a Mac mini, a desktop, a
Raspberry Pi or a home server. Join it to your devices and it can:

- receive files you drop to it from your phone or laptop, anywhere
- answer AI questions from your other devices with models running at home ([Ollama](https://ollama.com))
- let your devices reach ports on it, and it on them, through encrypted tunnels

It works behind a home router, with no ports to open. If it has a public address it becomes an
anchor by itself (see [Run an anchor](run-an-anchor.md)).

The node is installed as the `telix` command: one self-contained program, with nothing else to
install first. It sets itself up to start when you log in and to restart if it stops, keeps its
key and pairing in `~/.telix`, and needs no administrator rights.

> **Status:** the installer has been tested on macOS (Apple silicon). Windows and Linux builds are
> made the same way but haven't been tried on real machines yet. The one-line install from
> telix.tech works once the downloads are published at `dl.telix.tech`; until then, build the
> download yourself as below. It takes about two minutes.

## What you need

- macOS, Windows 10 or newer, or 64-bit Linux with glibc (Debian, Ubuntu, Fedora, 64-bit
  Raspberry Pi OS…). Alpine and other musl-based systems, and 32-bit Raspberry Pi OS, aren't
  supported yet.
- To build the download yourself: [Node.js](https://nodejs.org) 22 or newer, git, and internet
  access to npm and GitHub
- Telix open in a browser where telix.tech is already one of your devices, to make the pairing link

## Install

### One line (once downloads are published)

macOS and Linux:

```bash
curl -fsSL https://telix.tech/install.sh | sh -s -- --join "<the link>"
```

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((irm https://telix.tech/install.ps1))) -Join "<the link>"
```

### From your own build (works now)

```bash
git clone https://github.com/psybroot/telix.tech.git && cd telix.tech/node
npm install
npm run build -- --targets darwin-arm64     # your platform; see "Build the downloads" below
TELIX_DL=file://$PWD/../dist sh ../dist/install.sh --join "<the link>"
```

`TELIX_DL` tells the installer to take the download from your `dist/` folder instead of
`dl.telix.tech`. The installer checks the file's checksum, unpacks the `telix` program into
`~/.telix/app`, links it from `~/.local/bin`, sets up the background service and pairs the node.

### The pairing link

Browsers can pair with each other by a six-digit code (**+ Add a device** shows it, **Have a code?**
takes it) or under **Nearby**; a node still pairs with a link, or with `telix node pair` below.

1. On [telix.tech](https://telix.tech), open **My devices → + Add a device** and copy the link.
2. Run the install with it straight away. A link works **once, for 15 minutes**, and only while
   Telix stays open in the browser tab that made it. You can close the "Add a device" box, but
   don't close or reload the tab until the node says it's paired.

When it's done you'll see something like:

```
Installed and running: mymac, peer, 2 links, AI on (1 model: llama3.2).
Paired with your devices (1 other).
```

It now shows on your other devices under **My devices**. You only pair once: run the install
again any time without `--join`, for example after an update, and it stays paired.

The name your devices see is the computer's name (on a Mac, the Computer Name in System Settings →
General → Sharing). Choose another with `--name`:

```bash
telix node install --name "Mac mini" --join "<the link>"
```

The installer puts `~/.local/bin` on your PATH if it isn't there yet (in `~/.zprofile` for zsh, the
macOS default, or your bash or `~/.profile` login file). If `telix` isn't found, open a new terminal
or log in again.

## The telix command

| Command | What it does |
|---|---|
| `telix node install [options]` | Set this computer up as a node, or update its settings. `--join "<link>"` pairs it, `--name`, `--drop-dir <folder>`, `--ai on\|off\|auto`, `--ai-contacts` |
| `telix node status` | Whether it's running, its links, whether it's paired, AI, clock, folders |
| `telix node logs [--lines N]` | Its recent log |
| `telix node restart` | Restart it |
| `telix node update [--check]` | Get the newest version and restart (once downloads are published) |
| `telix node uninstall [--forget]` | Stop it and remove it. Its key and pairing stay unless you add `--forget` |
| `telix node run [--join "<link>"]` | Run it in this terminal instead of in the background (Ctrl-C stops it) |
| `telix node nearby` | Telix nodes on this network, found with Bonjour, and which are your devices |
| `telix node pair <name>` | Ask a nearby node to add this one to its devices (no link needed) |
| `telix node pair --accept <code>` | On that node: accept, typing the code the asking device shows |
| `telix node pair --pending` | Requests waiting to be accepted here |
| `telix node mcp on\|off\|status` | Let AI apps on this computer use your devices (MCP), off by default; see [MCP](mcp.md) |
| `telix node audit [verify\|export]` | List, check or export the record of MCP calls |
| `telix fl start [--devices 3]` | Federated learning: run Flower here, train as device 0, wait for the others, print the result; see [Flower](../flower/README.md) |
| `telix fl join <device> --part 1/3` | Train here too, with Flower on that device, through a Telix tunnel |
| `telix fl off` | Remove the tunnel settings `telix fl` added |
| `telix version` | The installed version |

## On the same network (Bonjour)

Nodes find each other on the local network with Bonjour (mDNS), the way Macs find printers.
Each node advertises itself as `_telix._tcp` with its name, node ID, version and role, so on a Mac
`dns-sd -B _telix._tcp` lists them too. Browsers can't use Bonjour, so this is for nodes only.

**Pair without a link.** On the device that isn't paired yet:

```
telix node nearby
telix node pair mymac
```

It shows a 6-digit code. On the node that's already one of your devices (here, over SSH), type
that code:

```
telix node pair --accept 482913
```

The code is worked out from both devices' keys and a random number from each, so another device
asking at the same time gets a different code. Accepting releases a one-time invite that only the
device that asked can use, and the pairing then runs over the mesh, encrypted end to end, exactly
as with a link. The asking device joins the other's devices, so run `pair` on the new one.

**Direct over the LAN.** When two of your devices are on the same network, each keeps a direct
thread to the other, set up over the LAN instead of through the bridge. Drops and AI between them
stay on your network. `telix node nearby` shows `direct thread` for these, and
`curl -s 127.0.0.1:7070/health` counts them as `linksViaLan`.

**Firewalls.** Bonjour needs UDP 5353 (mDNS) in and out, and the node listens on TCP 7071 for
pairing requests and LAN signalling. On a Debian node with ufw:
`sudo ufw allow 5353/udp && sudo ufw allow 7071/tcp`. On a Mac, allow `telix` when macOS asks.

| Setting | Default | |
|---|---|---|
| `TELIX_BONJOUR` | `on` | `off` stops advertising, browsing, nearby pairing and LAN signalling |
| `TELIX_LAN_PORT` | `7071` | TCP port for nearby pairing and LAN signalling |

## Where things are

| | macOS | Linux | Windows |
|---|---|---|---|
| Program | `~/.telix/app` | `~/.telix/app` | `%LOCALAPPDATA%\Telix\app` |
| Key, pairing, settings | `~/.telix` | `~/.telix` | `%USERPROFILE%\.telix` |
| Dropped files | `~/Telix Drops` | `~/Telix Drops` | `%USERPROFILE%\Telix Drops` |
| Log | `~/Library/Logs/Telix/node.log` | `journalctl --user -u telix-node` | `%LOCALAPPDATA%\Telix\node.log` |
| Background service | launch agent `tech.telix.node` | systemd user service `telix-node` | scheduled task "Telix node" |

On Linux the installer turns on lingering (`loginctl enable-linger`), so the node keeps running
after you log out and starts at boot. Run as root, it installs a system service instead.

## AI on your devices

Install [Ollama](https://ollama.com) and a model on the node's computer:

```bash
ollama pull llama3.2
```

The node finds Ollama by itself, and an **Ask AI** button appears next to it on your other
devices. It offers every model Ollama has. Only your own devices can use it, unless you install
with `--ai-contacts`. Answers come from your computer; nothing goes to a cloud AI.


## Use your devices from Claude (MCP)

The node can let an AI app on this computer use your devices: send them text and files, see what was dropped here, and ask their AI. Claude Desktop and Claude Code can both do this. It's off until you run `telix node mcp on`, it allows only what `~/.telix/mcp-policy.json` permits, and it logs every call. See [Use your devices from Claude](mcp.md).

## An always-on Mac

In System Settings, turn on **Prevent automatic sleeping when the display is off** and **Start up
automatically after a power failure** (Energy). For it to come back after a restart with nobody
at the keyboard, also turn on **automatic login** (Users & Groups); that trades some physical
security for uptime.

## Check on it

```bash
telix node status
```

or, for the raw status:

```bash
curl -s 127.0.0.1:7070/health
```

It answers with the node's ID, role, links, paired devices, AI and clock. A 503 means it has no
links yet.

## Tunnels

A node can let your other devices reach ports on it, and reach ports on them, through encrypted
tunnels over the mesh. Only your own devices can open a tunnel, and only to ports that are shared.

On the computer running the service (here, a home server called `home-node`):

```json
"env": { "TELIX_EXPOSE": "8000" }
```

On another of your devices:

```json
"env": { "TELIX_FORWARD": "18000=home-node:8000" }
```

`localhost:18000` on that device now reaches port 8000 on `home-node`, wherever both are.
`telix fl` sets up exactly this for [Flower](../flower/README.md), and restarts the node for you.

### Reaching a home service from the internet

Put an address in front of the local port to listen on more than `localhost`. On an anchor (a node
with a public address) that is one of your devices, this gives a service at home a public address
without opening any ports on your router:

```json
"env": { "TELIX_FORWARD": "0.0.0.0:8443=home-node:8443" }
```

Anyone who can reach that port can now reach the service, so:

- **Encrypt at home, not on the anchor.** Run TLS (HTTPS or WSS) on the home machine itself, with
  its own certificate. The anchor then carries bytes it can't read; the mesh adds its own
  encryption on top.
- Give the service its own authentication; the tunnel doesn't check who connects.
- Open the port on the anchor's firewall, e.g. `ufw allow 8443/tcp`. Ports below 1024 need the
  node to run as root.

The [Telix Puck](../puck/README.md) uses this to reach its voice server at home from anywhere.

## Settings

`telix node install` saves its options in `~/.telix/config.json`, which the background service
reads every time it starts. Edit that file and run `telix node restart` to change a setting by hand.
Its `env` entry can hold any of the variables below, e.g. `"env": { "TELIX_EXPOSE": "8000" }`.
Variables set in the environment win over the file.

| Setting | Default | |
|---|---|---|
| `TELIX_URL` | `https://telix.tech` | the bridge |
| `TELIX_NAME` | the computer's name | this device's name |
| `TELIX_NETWORK` | `main` | network name |
| `TELIX_ROLE` | `auto` | `auto`, `anchor` or `peer`. `auto` becomes an anchor if it has a public address |
| `TELIX_DATA_DIR` | `~/.telix` | where the node's key and pairing are kept |
| `TELIX_DROP_DIR` | `~/Telix Drops` | where files dropped to it are saved |
| `TELIX_HTTP_HOST` / `TELIX_HTTP_PORT` | `127.0.0.1` / `7070` | status page; port `0` turns it off |
| `TELIX_UDP_PORTS` | any | WebRTC UDP port range, e.g. `40000-40100`, for firewalls |
| `TELIX_AI` | `auto` | offer local AI: `auto` (if Ollama answers), `on` or `off` |
| `TELIX_OLLAMA_URL` | `http://127.0.0.1:11434` | where Ollama is |
| `TELIX_AI_CONTACTS` | off | `1` lets contacts use this node's AI too |
| `TELIX_DOH` | `on` | DNS over HTTPS: `on` (Cloudflare 1.1.1.1), `off`, or your own endpoints, comma-separated |
| `TELIX_DOH_STRICT` | off | `1` never falls back to the system's DNS |
| `TELIX_EXPOSE` | none | ports your other devices may reach here, e.g. `8000,22` |
| `TELIX_FORWARD` | none | reach ports on your other devices from here, e.g. `18000=Mac mini:8000`, or `0.0.0.0:8443=Mac mini:8443` to listen on all addresses (see [Tunnels](#tunnels)) |
| `TELIX_PUBLIC_URL` | `TELIX_URL` | site address used in invite links |
| `TELIX_DL` | `https://dl.telix.tech` | where the installer and `telix node update` get downloads |
| `TELIX_BONJOUR` | `on` | find and be found by nodes on the same network (see above) |
| `TELIX_LAN_PORT` | `7071` | TCP port for nearby pairing and LAN signalling |

## One copy per key

A node's key is its identity, and the bridge keeps one connection per identity: if a second copy
with the same key connects, the first is dropped. So:

- `telix node run` refuses to start while the background service is running. Use
  `telix node status` and `telix node logs` instead, or `telix node uninstall` first.
- If another copy does connect (for example, `~/.telix` copied to a second computer), the node
  logs `another copy of this node (same key) connected to the bridge; stopping this one` and exits.
  Give each computer its own `~/.telix`.

The same applies to browsers: every telix.tech tab in one browser is the same device, so only one
tab runs Telix at a time. The others say so and offer **Use Telix here**.

## Troubleshooting

| You see | Likely cause | Fix |
|---|---|---|
| `couldn't join: That invite has expired or was already used` | The link was older than 15 minutes, already used, or the tab that made it was closed or reloaded | Make a new link, keep that tab open, run `telix node install --join "<new link>"` |
| `Not paired yet` after installing | As above | As above |
| `Installed, but the node isn't answering yet` | It's still starting | Wait a moment, then `telix node status`; if it still isn't running, `telix node logs` |
| `telix: command not found` | This terminal started before the install | Open a new terminal, or run `~/.local/bin/telix` |
| `Alpine and other musl-based Linux systems aren't supported yet` | The downloads are built for glibc | Use a glibc-based distribution, or run the node from the repo (below) |
| Drops don't arrive, or a device shows "isn't reachable" | The sending browser has two Telix tabs running old code, or no threads | Close extra telix.tech tabs (or quit and reopen the browser), reload, check **threads** is above 0 |
| `clock` not ok; Drops fail | The computer's clock is more than a minute off | Turn on automatic date and time |
| `ai: off` | Ollama isn't running | Start Ollama, then `telix node restart` |
| Port 7070 in use | Another program uses it | Set `TELIX_HTTP_PORT` in `config.json`'s `env`, then `telix node restart` |
| `telix node nearby` finds nothing | A firewall blocks mDNS, the other node runs an older telix, or the two are on different networks (guest Wi-Fi, VLANs) | Allow UDP 5353 and TCP 7071; update both; put them on the same network |
| `lan: can't listen on 0.0.0.0:7071` | Another program uses port 7071 | Set `TELIX_LAN_PORT` in `config.json`'s `env` |
| `no pairing request with that code` | The code was mistyped, or more than 2 minutes passed | Run `telix node pair <name>` again on the new device and type its new code |

Still stuck? `telix node logs --lines 50` shows what it was doing.

## Run it from the repo instead

For development, run the node straight from a clone, without installing:

```bash
cd telix.tech/node && npm install
TELIX_URL=https://telix.tech node telix-node.mjs --join "<the link>"
```

To pair a second node with this one, run `node telix-node.mjs --invite` on the first. It prints a
one-time "add a device" link.

Hand-written service files are in [`node/macos/`](../node/macos/tech.telix.node.plist) and
[`node/linux/`](../node/linux/telix-node.service), though `telix node install` writes these for
you. With Docker: `TELIX_URL=https://telix.tech docker compose -f node/docker-compose.yml up -d --build`
from the repo's top folder.

## Build the downloads

`node/build.mjs` compiles the node for each platform with
[`deno compile`](https://docs.deno.com/runtime/reference/cli/compile/): Deno's runtime, the
node and SDK, and that platform's WebRTC library (node-datachannel), all in one executable. Deno
is a dev dependency, installed by `npm install`; its runtime for each platform comes from Deno's
GitHub releases and is checked against the SHA-256 published there. Each download is 31–37 MB
and unpacks to one 74–109 MB file (smallest on Apple silicon, largest on Linux).

```bash
cd node && npm install
npm run build -- --targets darwin-arm64    # or leave out --targets for every platform
```

Targets: `darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`, `linux-x64`, `linux-arm64`.
Deno has no musl (Alpine) targets, so there are no Alpine builds yet. It writes
`dist/telix-<version>-<target>.tar.gz`,
`latest.json` (versions and checksums, read by the installers and `telix node update`),
`SHA256SUMS`, and copies of `install.sh` and `install.ps1`. Publishing is uploading `dist/` to the
download location.

## DNS over HTTPS

The node looks up every name it uses (the bridge, STUN and TURN servers) over encrypted DNS, through
Cloudflare's 1.1.1.1 by default, so your home network or internet provider can't see or redirect
those lookups. Answers are cached, so it costs one extra round trip per name.
