# Telix Puck

A small round voice assistant whose brain is your own computer at home. You talk to the Puck; it
streams your voice over the internet to a voice server running at home, which hears it, thinks with
a local model and speaks back. No cloud AI service is involved, and the home machine needs no open
ports, because Telix carries the connection.

> **Status:** early. The voice server and the tunnel are ready to try; the Puck firmware is the
> open-source [xiaozhi-esp32](https://github.com/78/xiaozhi-esp32) firmware for now, pointed at your
> own server. A Telix build of the firmware (with a live map of your network on the screen) and a
> mode that works with the open-source [Omi](https://github.com/BasedHardware/omi) app are next.

## Hardware

The reference board is the Waveshare **ESP32-S3-Touch-AMOLED-1.75**: an ESP32-S3 with 8 MB of PSRAM,
a 466 × 466 round AMOLED touch screen, two microphones with echo cancellation, a speaker, a motion
sensor and a battery connector. The xiaozhi firmware supports it as
`waveshare/esp32-s3-touch-amoled-1.75`.

## How it works

```
Puck ── Wi-Fi ── internet ──▶ anchor (public address)
                               │  TELIX_FORWARD=0.0.0.0:8443=home-node:8443
                               │  encrypted Telix tunnel over the mesh
                               ▼
                            home-node (behind your router)
                               nginx :8443 (TLS, secret path)
                               └─ voice server (xiaozhi-esp32-server)
                                    ├─ voice detection: Silero VAD
                                    ├─ speech to text:  Sherpa-ONNX SenseVoice
                                    ├─ answers:         Ollama (e.g. llama3.2:1b)
                                    └─ text to speech:  Kokoro
```

- TLS ends on the home machine, with its own certificate, so the anchor only forwards bytes it
  can't read. The Telix tunnel encrypts them again end to end.
- Only addresses under a random secret path are answered; everything else gets a 404. The voice
  server's own device tokens are handed to anyone who reaches its check-in address, so the secret
  path is what keeps others off it. Treat the Puck's check-in address like a password.
- The same address works at home and away.

## Set up the voice server (home machine)

Needs Debian or Ubuntu on x86-64, about 6 GB of disk, [Ollama](https://ollama.com) with a model
pulled, a domain on Cloudflare DNS, and a Cloudflare API token that can edit that zone's DNS (for
the certificate).

```bash
git clone https://github.com/psybroot/telix.tech.git && cd telix.tech/puck/server
printf 'dns_cloudflare_api_token = %s\n' '<token>' | sudo tee /root/cloudflare.ini >/dev/null
sudo PUCK_DOMAIN=puck.example.com CF_TOKEN_FILE=/root/cloudflare.ini ./setup.sh
```

It installs Docker, nginx and certbot from the distribution, downloads the speech model, writes the
settings with a fresh secret, gets the certificate and starts everything in `/opt/telix-puck`. At the
end it prints the Puck's check-in address. Settings are described at the top of
[`server/setup.sh`](server/setup.sh); the voice server's own are in
[`server/config.yaml`](server/config.yaml).

## Reach it from anywhere (Telix tunnel)

1. **DNS:** point `puck.example.com` at your anchor's public address, DNS only (not proxied).
2. **Home node** (the machine above, already one of your devices): share the port.
   `"env": { "TELIX_EXPOSE": "8443" }` in `~/.telix/config.json`, then `telix node restart`.
3. **Anchor**, which must be one of your devices too (pair it with `--join`): forward the port.
   `TELIX_FORWARD=0.0.0.0:8443=home-node:8443` (use the home node's device name), restart, and
   open the port: `ufw allow 8443/tcp`.

See [Run a node → Tunnels](../docs/run-a-node.md#tunnels) for how forwarding works.

## Point the Puck at it

1. Flash the xiaozhi firmware for `waveshare/esp32-s3-touch-amoled-1.75` (a release build, or build
   it with ESP-IDF).
2. On first start the Puck opens a Wi-Fi setup hotspot. Join it, pick your Wi-Fi network and put the
   check-in address from `setup.sh` into **Custom OTA URL**.
3. It restarts, checks in, and connects to your voice server. Press the BOOT button (or say the
   firmware's wake word) and talk.

## Licences

This folder is MIT, like the rest of the repository. It runs, without bundling, xiaozhi-esp32 and
xiaozhi-esp32-server (both MIT), Sherpa-ONNX (Apache-2.0), Kokoro-FastAPI (Apache-2.0) and Ollama
(MIT).
