#!/usr/bin/env bash
# Telix anchor: set up (or update) an always-on Telix node on an Ubuntu or Debian server.
# Run it from your own computer. First copy your SSH key over, then run it:
#   ssh-copy-id root@<server-ip>
#   curl -fsSL https://raw.githubusercontent.com/psybroot/telix.tech/main/node/anchor.sh | ssh root@<server-ip> 'bash -s setup'
# (or, from a clone of this repo: ssh root@<server-ip> 'bash -s setup' < node/anchor.sh)
#
# Commands:
#   setup   install or update the anchor. Safe to run again: it pulls the latest code and
#           rebuilds. The node's key is kept.
#   help    show this message
set -euo pipefail
# If anything fails, say where instead of stopping silently.
trap 'echo "FAILED (line $LINENO): $BASH_COMMAND" >&2' ERR

TELIX_URL=${TELIX_URL:-https://telix.tech}
REPO=${REPO:-https://github.com/psybroot/telix.tech.git}
DIR=/opt/telix
UDP_PORTS=40000-40100
export DEBIAN_FRONTEND=noninteractive
# Wait (up to 5 minutes) if the server's own background updates hold the package lock.
APT="apt-get -o DPkg::Lock::Timeout=300"

cmd_setup() {
  echo "== packages"
  $APT update -qq
  $APT install -y -qq git curl ca-certificates ufw >/dev/null
  if ! command -v docker >/dev/null; then
    # Docker's installer first; Ubuntu's own packages if it doesn't know this release yet.
    curl -fsSL https://get.docker.com | sh >/dev/null 2>&1 ||
      $APT install -y -qq docker.io docker-compose-v2 >/dev/null
  fi
  systemctl enable --now docker >/dev/null 2>&1 || true
  docker compose version

  echo "== security updates: installed automatically"
  $APT install -y -qq unattended-upgrades >/dev/null
  printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' \
    > /etc/apt/apt.conf.d/20auto-upgrades

  echo "== clock: synced over NTP"
  # Devices reject each other's messages once clocks differ by 5 minutes.
  if systemctl is-active --quiet chrony 2>/dev/null || systemctl is-active --quiet chronyd 2>/dev/null; then
    echo "chrony is keeping time"
  else
    $APT install -y -qq systemd-timesyncd >/dev/null || true
    timedatectl set-ntp true 2>/dev/null || echo "WARNING: couldn't turn on time sync (some container VPSes keep the host's clock)"
  fi
  for _ in $(seq 1 15); do
    [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ] && break; sleep 2
  done
  if [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ]; then
    echo "clock synced: $(date -u '+%Y-%m-%d %H:%M:%S UTC')"
  else
    echo "WARNING: clock not confirmed synced yet; check later with: timedatectl"
  fi

  echo "== SSH: keys only"
  # Only if a key is installed (run ssh-copy-id first), so this can never lock you out.
  if [ -s ~/.ssh/authorized_keys ]; then
    printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' \
      > /etc/ssh/sshd_config.d/10-keys-only.conf
    systemctl reload ssh 2>/dev/null || systemctl reload sshd
    echo "password logins off"
  else
    echo "WARNING: no SSH key for root yet; passwords still allowed. Run ssh-copy-id, then this script again."
  fi

  echo "== firewall: SSH and WebRTC UDP $UDP_PORTS only"
  ufw allow OpenSSH >/dev/null
  ufw allow "${UDP_PORTS/-/:}/udp" >/dev/null
  ufw --force enable >/dev/null

  echo "== code"
  # An anchor set up from a different repo (e.g. before the code moved to the public repo) is
  # re-cloned. The node's key lives in a Docker volume, not in $DIR, so it keeps its ID.
  if [ -d "$DIR/.git" ] && [ "$(git -C "$DIR" remote get-url origin)" != "$REPO" ]; then
    echo "switching $DIR to $REPO"
    docker compose -f "$DIR/node/docker-compose.yml" down 2>/dev/null || true
    rm -rf "$DIR"
  fi
  # Fetch and reset rather than pull, so a rewritten history upstream can't block an update.
  if [ -d "$DIR/.git" ]; then
    git -C "$DIR" fetch --depth 1 origin main && git -C "$DIR" reset --hard FETCH_HEAD
  else
    git clone --depth 1 "$REPO" "$DIR"
  fi

  echo "== build and start"
  cd "$DIR"
  printf 'TELIX_URL=%s\nTELIX_ROLE=anchor\nTELIX_UDP_PORTS=%s\n' "$TELIX_URL" "$UDP_PORTS" > node/.env
  docker compose -f node/docker-compose.yml up -d --build

  echo "== health"
  # 503 just means no other nodes are online yet; any answer means the node is up.
  for _ in $(seq 1 30); do curl -s http://127.0.0.1:7070/health && echo && break; sleep 2; done
  docker compose -f node/docker-compose.yml ps
  echo "network: $(curl -fs "$TELIX_URL/net/main/stats")"
  # This server's clock against Cloudflare's (the bridge reports its time on /ice).
  offset=$(curl -fs "$TELIX_URL/ice" | python3 -c 'import sys,json,time; print(round(json.load(sys.stdin)["time"]/1000 - time.time(), 1))' 2>/dev/null || echo "?")
  echo "clock vs Cloudflare: ${offset}s (fine under 60s)"
}

usage() {
  cat <<'USAGE'
Usage, from your own computer:
  ssh root@<server-ip> 'bash -s <command>' < node/anchor.sh

Commands:
  setup   Install or update the Telix anchor on this server (safe to run again;
          the node's key is kept).
  help    Show this message.

Settings go before bash, e.g.  ssh root@<server-ip> 'TELIX_URL=https://telix.tech bash -s setup'
USAGE
}

case "${1:-help}" in
  setup) cmd_setup ;;
  help|-h|--help) usage ;;
  *) echo "Unknown command: $1" >&2; usage >&2; exit 1 ;;
esac
