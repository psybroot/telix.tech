#!/usr/bin/env bash
# Telix Puck voice server: set up on a Debian or Ubuntu home machine (x86-64).
#
#   sudo PUCK_DOMAIN=puck.example.com CF_TOKEN_FILE=/root/cloudflare.ini ./setup.sh
#
# What it does, all on this machine:
#   - installs Docker, nginx and certbot from the distribution's packages
#   - downloads the speech-recognition model (Sherpa-ONNX SenseVoice) into /opt/telix-puck/models
#   - writes the voice server's settings with a fresh secret path and key
#   - gets a Let's Encrypt certificate for PUCK_DOMAIN by DNS (Cloudflare), so no port 80 is needed
#   - puts nginx (TLS) on PUCK_PORT in front of the voice server and starts it
#
# Ollama must already be installed here, with the model pulled (ollama pull "$OLLAMA_MODEL").
#
# Settings (environment):
#   PUCK_DOMAIN     name the Puck connects to; its DNS record points at your anchor (required)
#   PUCK_PORT       TLS port                                         (default 8443)
#   CF_TOKEN_FILE   certbot Cloudflare credentials file, mode 600, containing
#                   "dns_cloudflare_api_token = <token with Zone:DNS:Edit>"   (required
#                   unless a certificate for PUCK_DOMAIN already exists)
#   CERT_EMAIL      email for Let's Encrypt notices                  (default: none)
#   OLLAMA_MODEL    model to answer with                             (default gemma3:1b)
#   TZ_OFFSET       hours from UTC for the assistant's clock         (default: this machine's)
#   PUCK_DIR        where it lives                                   (default /opt/telix-puck)
#
# Run it again any time: it keeps the existing secret and key unless you set PUCK_NEW_SECRET=1.

set -euo pipefail

PUCK_DOMAIN=${PUCK_DOMAIN:?set PUCK_DOMAIN, e.g. puck.example.com}
PUCK_PORT=${PUCK_PORT:-8443}
OLLAMA_MODEL=${OLLAMA_MODEL:-gemma3:1b}
PUCK_DIR=${PUCK_DIR:-/opt/telix-puck}
HERE=$(cd "$(dirname "$0")" && pwd)
SHERPA=sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17
SHERPA_URL=https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$SHERPA.tar.bz2

say() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "run as root (sudo)"; exit 1; }
[ "$(uname -m)" = x86_64 ] || echo "warning: the voice server images are built for x86-64; $(uname -m) may not work"

say "packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl bzip2 openssl nginx certbot python3-certbot-dns-cloudflare docker.io >/dev/null
if ! docker compose version >/dev/null 2>&1; then
  # Ubuntu: docker-compose-v2. Docker's own repo: docker-compose-plugin.
  # Debian 13: docker-compose (version 2, installed as a docker plugin).
  for pkg in docker-compose-v2 docker-compose-plugin docker-compose; do
    apt-get install -y -qq "$pkg" >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && break
  done
  docker compose version >/dev/null 2>&1 \
    || { echo "couldn't install Docker Compose v2 (the 'docker compose' command)"; exit 1; }
fi
systemctl enable --now docker >/dev/null

say "ollama"
if curl -fsS http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
  if curl -fsS http://127.0.0.1:11434/api/tags | grep -q "\"${OLLAMA_MODEL}\""; then
    echo "Ollama is running with $OLLAMA_MODEL"
  else
    echo "Ollama is running but $OLLAMA_MODEL isn't pulled; pulling it now"
    command -v ollama >/dev/null && ollama pull "$OLLAMA_MODEL" || echo "warning: run: ollama pull $OLLAMA_MODEL"
  fi
  # The Puck's own copy of the model, capped at about three spoken sentences (long answers
  # took longer to speak than the voice server waits for) and at a low temperature, so it
  # sticks to its instructions instead of role-playing.
  if command -v ollama >/dev/null; then
    printf 'FROM %s\nPARAMETER num_predict %s\nPARAMETER temperature 0.3\n' "$OLLAMA_MODEL" "${PUCK_MAX_TOKENS:-80}" > /tmp/puck.Modelfile
    ollama create telix-puck -f /tmp/puck.Modelfile >/dev/null && echo "made telix-puck (from $OLLAMA_MODEL, answers capped)"
    rm -f /tmp/puck.Modelfile
  fi
else
  echo "warning: Ollama isn't answering on 127.0.0.1:11434; the Puck will hear you but can't answer until it does"
fi

say "files in $PUCK_DIR"
mkdir -p "$PUCK_DIR/data" "$PUCK_DIR/models"
cp "$HERE/docker-compose.yml" "$PUCK_DIR/docker-compose.yml"
install -m 755 "$HERE/puck-logs" /usr/local/bin/puck-logs
cp "$HERE/puck-prompt.txt" "$PUCK_DIR/data/puck-prompt.txt"
if [ ! -f "$PUCK_DIR/models/$SHERPA/model.int8.onnx" ]; then
  echo "downloading the speech-recognition model (about 160 MB)…"
  curl -fsSL "$SHERPA_URL" | tar -xj -C "$PUCK_DIR/models" "$SHERPA/model.int8.onnx" "$SHERPA/tokens.txt"
fi

SECRETS=$PUCK_DIR/secrets.env
if [ ! -f "$SECRETS" ] || [ "${PUCK_NEW_SECRET:-0}" = 1 ]; then
  umask 077
  printf 'PUCK_SECRET=%s\nAUTH_KEY=%s\n' "$(openssl rand -hex 16)" "$(openssl rand -hex 32)" > "$SECRETS"
  umask 022
fi
# shellcheck disable=SC1090
. "$SECRETS"

if [ -z "${TZ_OFFSET:-}" ]; then
  z=$(date +%z)                              # e.g. -0800
  TZ_OFFSET=$(printf '%s%d' "${z:0:1}" "$((10#${z:1:2}))")
fi
fill() {
  sed -e "s|@@PUCK_DOMAIN@@|$PUCK_DOMAIN|g" -e "s|@@PUCK_PORT@@|$PUCK_PORT|g" \
      -e "s|@@PUCK_SECRET@@|$PUCK_SECRET|g" -e "s|@@AUTH_KEY@@|$AUTH_KEY|g" \
      -e "s|@@OLLAMA_MODEL@@|$OLLAMA_MODEL|g" -e "s|@@TZ_OFFSET@@|$TZ_OFFSET|g" \
      -e "s|@@MCP_ENDPOINT@@|${MCP_ENDPOINT:-null}|g" "$1"
}
( umask 077; fill "$HERE/config.yaml" > "$PUCK_DIR/data/.config.yaml" )
printf 'TZ=%s\n' "$(cat /etc/timezone 2>/dev/null || echo UTC)" > "$PUCK_DIR/.env"

say "certificate for $PUCK_DOMAIN"
if [ -d "/etc/letsencrypt/live/$PUCK_DOMAIN" ]; then
  echo "already have one (certbot renews it automatically)"
else
  CF_TOKEN_FILE=${CF_TOKEN_FILE:?set CF_TOKEN_FILE to a certbot Cloudflare credentials file}
  chmod 600 "$CF_TOKEN_FILE"
  if [ -n "${CERT_EMAIL:-}" ]; then email=(-m "$CERT_EMAIL"); else email=(--register-unsafely-without-email); fi
  certbot certonly -n --agree-tos "${email[@]}" \
    --dns-cloudflare --dns-cloudflare-credentials "$CF_TOKEN_FILE" -d "$PUCK_DOMAIN"
fi
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nsystemctl reload nginx\n' > /etc/letsencrypt/renewal-hooks/deploy/telix-puck-nginx
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/telix-puck-nginx

say "nginx on port $PUCK_PORT"
fill "$HERE/nginx-puck.conf" > /etc/nginx/sites-available/telix-puck
ln -sf /etc/nginx/sites-available/telix-puck /etc/nginx/sites-enabled/telix-puck
nginx -t
systemctl reload nginx || systemctl restart nginx

say "status for the Puck's Telix screens"
NODE_USER=${TELIX_USER:-${SUDO_USER:-telix}}
install -m 755 "$HERE/telix-puck-status" /usr/local/bin/telix-puck-status
install -d -m 755 -o "$NODE_USER" /var/lib/telix-puck
sed -e "s|@@USER@@|$NODE_USER|g" "$HERE/telix-puck-status.service" > /etc/systemd/system/telix-puck-status.service
systemctl daemon-reload
systemctl enable --now telix-puck-status
echo "reads $NODE_USER's Telix node every 30 s (needs: telix node mcp on)"

say "starting the voice server (the first start downloads about 3 GB of images)"
cd "$PUCK_DIR"
docker compose pull
docker compose up -d

echo "waiting for it to answer…"
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null "http://127.0.0.1:8003/xiaozhi/ota/" 2>/dev/null && break
  sleep 5
done

cat <<DONE

Done. The Puck's check-in (OTA) address is:

  https://$PUCK_DOMAIN:$PUCK_PORT/$PUCK_SECRET/xiaozhi/ota/

Keep it private: the secret path is what keeps others off this server.

Next:
  1. DNS: $PUCK_DOMAIN → your anchor's public address (DNS only, not proxied).
  2. On the anchor: TELIX_FORWARD=0.0.0.0:$PUCK_PORT=<this node's name>:$PUCK_PORT and ufw allow $PUCK_PORT/tcp
  3. On this node:  TELIX_EXPOSE=$PUCK_PORT
  4. Put the address above into the Puck (see puck/README.md).

Logs, in English: puck-logs   (the original: cd $PUCK_DIR && docker compose logs -f voice)
DONE
