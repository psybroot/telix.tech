#!/bin/sh
# Flash the Telix Puck firmware over USB, keeping the Puck's saved settings
# (Wi-Fi and its check-in address live in the nvs area, which this leaves alone).
#
#   sh flash.sh /dev/cu.usbmodemXXXX        first time: backs up the whole flash, then flashes
#
# Needs esptool:  python3 -m pip install --user esptool
# Put it back exactly as it was:  python3 -m esptool --chip esp32s3 -p PORT write-flash 0x0 puck-backup.bin
set -e
PORT=${1:?usage: sh flash.sh /dev/cu.usbmodemXXXX   (ls /dev/cu.usb* to find it)}
cd "$(dirname "$0")"
if [ ! -f puck-backup.bin ]; then
  echo "Backing up the Puck's whole flash to puck-backup.bin (16 MB, a few minutes)..."
  python3 -m esptool --chip esp32s3 -p "$PORT" -b 460800 read-flash 0 ALL puck-backup.bin
fi
echo "Flashing the Telix firmware (app, assets, boot selector; settings kept)..."
python3 -m esptool --chip esp32s3 -p "$PORT" -b 460800 --before default-reset --after hard-reset \
  write-flash --flash-mode dio --flash-size 16MB --flash-freq 80m \
  0xd000 ota_data_initial.bin 0x20000 telix-puck-app.bin 0x800000 generated_assets.bin
echo "Done. The Puck restarts by itself. Swipe left or right on its screen for the Telix map."
