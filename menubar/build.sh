#!/bin/sh
# Builds "Telix.app" (menu-bar app) next to this script.
# Needs macOS 13+ and the Xcode command line tools (xcode-select --install).
set -e
cd "$(dirname "$0")"
APP="Telix.app"
VERSION="0.1.0"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

swiftc -O -target "$(uname -m)-apple-macos13" \
  -framework AppKit -framework WebKit -framework ServiceManagement \
  TelixMenuBar.swift -o "$APP/Contents/MacOS/Telix"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Telix</string>
  <key>CFBundleDisplayName</key><string>Telix</string>
  <key>CFBundleIdentifier</key><string>tech.telix.menubar</string>
  <key>CFBundleExecutable</key><string>Telix</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHumanReadableCopyright</key><string>Copyright Psybr Ltd. MIT licence.</string>
</dict>
</plist>
PLIST

codesign --force --sign - "$APP"
echo "Built $(pwd)/$APP"
echo "Run it:      open \"$(pwd)/$APP\""
echo "Install it:  cp -R \"$(pwd)/$APP\" /Applications/"
