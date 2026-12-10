# Run an anchor

Anchors are always-on Telix nodes with a public address. They hold the web steady: browser tabs and
home computers behind routers lean on them for links and relaying. An anchor keeps up to 256 links,
compared with 64 for a home node and 24 for a browser tab.

If you have a server that's always on, you can lend the network an anchor. It never sees anyone's
data: everything that passes through it is encrypted end to end.

## What you need

- A server running **Ubuntu or Debian**, with a **public IPv4 address** and root access over SSH. A
  small VPS is plenty: 1 CPU, 1 GB of memory and a few GB of disk.
- **Inbound UDP** allowed on ports 40000 to 40100. The setup script opens them in the server's own
  firewall. If your provider also has a firewall in its control panel, open them there too.
- A full virtual machine (KVM or similar). Some container-based VPSes can't set their own clock or
  run Docker.

## Set it up in one command

From your own computer, copy your SSH key to the server, then run `anchor.sh setup` on it:

```bash
ssh-copy-id root@<server-ip>
curl -fsSL https://raw.githubusercontent.com/psybroot/telix.tech/main/node/anchor.sh | ssh root@<server-ip> 'bash -s setup'
```

It takes a few minutes. The script:

1. installs Docker, git and the firewall, and turns on automatic security updates
2. syncs the clock over NTP (devices reject messages from clocks more than 5 minutes out)
3. switches SSH to keys only, but only once your key is installed, so it can't lock you out
4. opens only SSH and the WebRTC UDP ports
5. clones this repo to `/opt/telix`, builds the node and starts it as an anchor for telix.tech
6. checks the node's health, the network and the server's clock

At the end you should see a health line with `"role":"anchor"` and `"reachable":true`, the number of
devices online, and a clock offset under a second or two.

## Keep it updated

Run the same command again. It fetches the latest code and resets `/opt/telix` to it (so local
changes there are discarded), then rebuilds. The node's key is kept in a
Docker volume, so it keeps the same ID.

## Check on it

On the server:

```bash
curl -s 127.0.0.1:7070/health        # the node's own status (JSON)
docker compose -f /opt/telix/node/docker-compose.yml logs -f
docker compose -f /opt/telix/node/docker-compose.yml ps
timedatectl                          # "System clock synchronized: yes"
```

The status page only listens on the server itself. `/health` answers 503 when the node has no links
yet, which is normal for a new anchor when few other devices are online.

## Settings

The script writes `/opt/telix/node/.env`. To change something, set it when you run the script:

```bash
curl -fsSL https://raw.githubusercontent.com/psybroot/telix.tech/main/node/anchor.sh \
  | ssh root@<server-ip> 'TELIX_URL=https://telix.tech bash -s setup'
```

| Setting | Default | |
|---|---|---|
| `TELIX_URL` | `https://telix.tech` | the bridge this anchor joins |
| `REPO` | this repo | where the code comes from, e.g. your fork |

Inside the container the node also reads `TELIX_NETWORK` (default `main`) and `TELIX_ROLE`
(`anchor` when set up this way). The full list of node settings is in
[Run a node](run-a-node.md#settings).

## Without the script

Any machine with Docker and a public address can run an anchor directly:

```bash
git clone https://github.com/psybroot/telix.tech.git && cd telix.tech
TELIX_URL=https://telix.tech TELIX_ROLE=anchor docker compose -f node/docker-compose.yml up -d --build
```

The container uses host networking so WebRTC sees the server's real public address. Allow inbound
UDP 40000 to 40100.

## Stop or remove it

```bash
docker compose -f /opt/telix/node/docker-compose.yml down       # stop
docker compose -f /opt/telix/node/docker-compose.yml down -v    # stop and delete its key
```
