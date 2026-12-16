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

## Telix screen (firmware)

`firmware/` adds a **Telix Puck** board to the xiaozhi-esp32 firmware (v2.6.0, MIT): the same
hardware set-up as Waveshare's 1.75C board, plus a Telix screen on top of the xiaozhi face.

- **Swipe left or right** on the screen to show or hide it: a live map of your Telix web (your
  devices, which are online, threads to the home node) with anchor sockets on the edge. Voice keeps
  working underneath. The device also offers an MCP tool, `self.telix.show_network`.
- **Data** comes from `server/telix-puck-status` on the home node: every 30 s it reads the node's
  own MCP endpoint (node_status, devices_list) and writes `/var/lib/telix-puck/status.json`, which
  nginx serves under the Puck's secret path. The Puck works the address out from the check-in
  (OTA) address it already has, so there's nothing new to set. Needs `telix node mcp on`.
- **Build**: GitHub Actions (`.github/workflows/puck-firmware.yml`) builds it with ESP-IDF v6.0.1;
  download the `telix-puck-firmware` artifact from the run.
- **Flash** over USB with esptool (no Chrome needed): `sh flash.sh /dev/cu.usbmodemXXXX` from the
  unzipped artifact. The first run saves a full backup (`puck-backup.bin`); it then writes only the
  app, its assets and the boot selector, so Wi-Fi and the check-in address are kept. To go back:
  `python3 -m esptool --chip esp32s3 -p PORT write-flash 0x0 puck-backup.bin`.
- **Not yet**: the "approve what Claude does" screen (needs a confirm queue in the node's MCP).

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
                                    ├─ answers:         Ollama (e.g. gemma3:1b)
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

1. Flash the xiaozhi firmware for your board: `esp32-s3-touch-amoled-1.75`, or
   `esp32-s3-touch-amoled-1.75c` for the version in the aluminium case (its screen stays dark on the
   1.75 build). A release build is fine; it's in English by default.
2. On first start the Puck opens an open Wi-Fi hotspot called `Xiaozhi-XXXX`. Join it (the setup
   page is at http://192.168.4.1), pick your Wi-Fi network, then **before restarting** open the
   **Advanced** tab, put the check-in address from `setup.sh` into **OTA URL** and save that tab too.
3. It restarts, checks in, and connects to your voice server. Press the BOOT button (the smaller of
   the two on the aluminium case) or say the firmware's wake word, ask one thing, and wait for the
   answer: speaking again cancels the answer it's working on.

If it reads out a six-digit activation code, it checked in with xiaozhi's public server instead (the
OTA URL wasn't saved). Don't enter the code anywhere. With the Puck on USB, clear its saved settings
and it starts in setup mode again:

    python3 -m esptool --chip esp32s3 -p /dev/cu.usbmodem… erase_region 0x9000 0x4000

## Logs

`puck-logs` on the voice server shows its log in English (the server itself logs in Chinese):
`heard: …`, `asked the AI: …`, `speaking: …`. `puck-logs --since 10m`, `puck-logs --raw`.
How long each answer took is in Ollama's log: `journalctl -u ollama | grep chat/completions`.

The server's own prompt template is long, defaults to answering in Chinese (an English voice then
reads each character as "Chinese letter"), and looks up the Puck's location and weather online.
`puck-prompt.txt` replaces it: our prompt plus the date and time, nothing fetched.

Default model: `gemma3:1b`. Compared on bee with the Puck's instructions at temperature 0.3,
llama3.2:1b claimed it could play music and control the TV, qwen2.5:1.5b said it could play
music, and gemma3:1b said plainly what it can't do.

On an older CPU keep the 1B model and `Intent: nointent` (the defaults). With tools switched on
(`function_call`) every question carries the tool descriptions, and on a 2011 i5 that made each
answer take minutes.

## Licences

This folder is MIT, like the rest of the repository. It runs, without bundling, xiaozhi-esp32 and
xiaozhi-esp32-server (both MIT), Sherpa-ONNX (Apache-2.0), Kokoro-FastAPI (Apache-2.0) and Ollama
(MIT).
