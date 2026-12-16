# Telix for the Mac menu bar

A Telix icon in the Mac menu bar. Click it to open [telix.tech](https://telix.tech) in a small
window: this Mac becomes one of your Telix devices, and you can drop files, send text and ask AI
from there. Right-click (or Control-click) the icon for a menu:

- the status of a Telix node on this Mac, if one is installed (`telix node install`)
- open telix.tech in the browser
- reload
- start at login
- quit

The menu-bar app is its own Telix device, separate from Safari or Chrome on the same Mac. Pair it
once: open **+ Add a device** on a device you already use, then tap **Have a code?** in the
menu-bar window and type the six-digit code. Files you receive are saved to Downloads.

## Build

Needs macOS 13 or later and the Xcode command line tools (`xcode-select --install`). No Xcode
project, no Homebrew.

```sh
cd menubar
sh build.sh
open Telix.app
```

To keep it, copy `Telix.app` to `/Applications` and choose **Start at Login** from its menu.

The build is signed ad hoc for your own Mac. A signed and notarised download for other people
comes later.
