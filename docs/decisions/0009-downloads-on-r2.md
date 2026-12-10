---
status: accepted
date: 2026-11-30
---

# 0009. Downloads on dl.telix.tech, installers on telix.tech

## Context and problem

Installers need a stable place to fetch builds, and the one-line install needs a short URL.

## Decision drivers

- Short, memorable install command
- Cheap bandwidth
- Checksums published beside the files

## Considered options

- Serve builds through the Worker
- GitHub Releases
- An R2 bucket on its own subdomain

## Decision

Builds, `latest.json` and `SHA256SUMS` live in an R2 bucket at `https://dl.telix.tech`. The install scripts are served by the Worker at `telix.tech/install.sh` and `/install.ps1`, copied from this repo. `TELIX_DL` points the installer elsewhere (for example a local `file://` build).

## Consequences

- Good: No Worker requests for large files
- Good: `telix node update` reads `latest.json`
- Bad: The bucket isn't set up yet
