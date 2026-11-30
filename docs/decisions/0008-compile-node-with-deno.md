---
status: accepted
date: 2026-11-30
---

# 0008. Compile the node with Deno

## Context and problem

The first installer shipped a folder per platform: the Node.js runtime, the bundled code and node-datachannel's native library, about 41–44 MB to download.

## Decision drivers

- One file to install, nothing else needed
- Native WebRTC library must load
- Small download
- Fast join to the mesh

## Considered options

- Node.js folder per platform
- Bun single binary
- Deno single binary (`deno compile`)

## Decision

`node/build.mjs` runs `deno compile` (Deno 2.9.6, plain mode, not `--bundle`, which leaves the native package out) per target with Deno's runtime from its GitHub releases, checked by SHA-256. Each archive holds `telix[.exe]`, `telix-app.json` and `LICENSE-deno`. Targets: macOS arm64/x64, Windows x64/arm64, Linux x64/arm64 (glibc).

## Consequences

- Good: Downloads 31–37 MB; one executable
- Good: Measured join on a Mac about 6 s after start, including the reachability check
- Bad: Deno has no musl targets: no Alpine builds for now (`install.sh` says so)
- Bad: The executable is 74–109 MB unpacked

## More information

Fixes needed for Deno: ICE candidates wait for a real remote description; native nodes are ready once linked to the bridge (`readyAfterLinks`); the reachability check doesn't wait for a gathering event that already happened.
