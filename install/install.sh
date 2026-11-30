#!/bin/sh
# Install Telix on macOS or Linux and set this device up as an always-on node.
#
#   curl -fsSL https://telix.tech/install.sh | sh
#   curl -fsSL https://telix.tech/install.sh | sh -s -- --join "<link from My devices → + Add a device>"
#
# Anything after "--" goes to "telix node install" (--join, --name, --drop-dir, --ai-contacts).
# Installs into ~/.telix/app (no sudo needed) and puts "telix" in ~/.local/bin.
# TELIX_DL overrides where downloads come from (default https://dl.telix.tech).
set -eu

DL="${TELIX_DL:-https://dl.telix.tech}"
DL="${DL%/}"

say() { printf '%s\n' "$*"; }
die() { printf 'telix install: %s\n' "$*" >&2; exit 1; }

fetch() {  # fetch URL [FILE]
  if command -v curl >/dev/null 2>&1; then
    if [ $# -gt 1 ]; then curl -fsSL "$1" -o "$2"; else curl -fsSL "$1"; fi
  elif command -v wget >/dev/null 2>&1; then
    if [ $# -gt 1 ]; then wget -qO "$2" "$1"; else wget -qO- "$1"; fi
  else
    die "needs curl or wget"
  fi
}

# ---- which download fits this machine
case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux)  os=linux ;;
  *) die "this script is for macOS and Linux; on Windows use: irm https://telix.tech/install.ps1 | iex" ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  armv7l|armv6l|i386|i686) die "Telix needs a 64-bit system (this one is $(uname -m)). On a Raspberry Pi, install the 64-bit Raspberry Pi OS." ;;
  *) die "no download for $(uname -m) yet" ;;
esac
# Apple silicon Macs running this shell under Rosetta still get the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then arch=arm64; fi
target="$os-$arch"
if [ "$os" = linux ] && { ldd --version 2>&1 | grep -qi musl || ls /lib/ld-musl-* >/dev/null 2>&1; }; then
  die "Alpine and other musl-based Linux systems aren't supported yet; use a glibc-based one (Debian, Ubuntu, Fedora, Raspberry Pi OS...)"
fi

# ---- find the latest version for it
manifest="$(fetch "$DL/latest.json")" || die "couldn't reach $DL/latest.json"
version="$(printf '%s\n' "$manifest" | sed -n 's/^  "version": "\([^"]*\)".*/\1/p' | head -n 1)"
entry="$(printf '%s\n' "$manifest" | awk -v t="\"$target\": {" 'index($0, t) { on = 1; next } on && /}/ { exit } on')"
file="$(printf '%s\n' "$entry" | sed -n 's/.*"file": "\([^"]*\)".*/\1/p')"
sum="$(printf '%s\n' "$entry" | sed -n 's/.*"sha256": "\([^"]*\)".*/\1/p')"
[ -n "$version" ] && [ -n "$file" ] && [ -n "$sum" ] || die "no download for $target in $DL/latest.json"

say "Installing telix ${version} for ${target}..."
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM
fetch "$DL/$file" "$tmp/$file" || die "download failed: $DL/$file"

if command -v sha256sum >/dev/null 2>&1; then got="$(sha256sum "$tmp/$file" | cut -d' ' -f1)"
else got="$(shasum -a 256 "$tmp/$file" | cut -d' ' -f1)"; fi
[ "$got" = "$sum" ] || die "checksum mismatch for $file; not installing"

# ---- unpack into its own version folder, then let it install itself
dest="${TELIX_DATA_DIR:-$HOME/.telix}/app/versions/$version"
rm -rf "$dest"
mkdir -p "$dest"
tar -xzf "$tmp/$file" -C "$dest" --strip-components=1

"$dest/telix" node install "$@"
