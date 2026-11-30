---
status: accepted
date: 2026-11-30
---

# 0011. Anchors are set up with anchor.sh and updated by fetch and reset

## Context and problem

Anyone with a server should be able to lend an anchor in one command, safely, and keep it updated.

## Decision drivers

- One command, repeatable
- Hardened by default
- Updates can't get stuck

## Considered options

- A written runbook
- A script piped over SSH that sets up and updates

## Decision

`node/anchor.sh setup` installs Docker and the firewall, turns on automatic security updates, syncs the clock, switches SSH to keys only, opens only SSH and UDP 40000–40100, and runs the node in Docker from `/opt/telix`. Updates fetch `main` and reset to it rather than pulling, so a rewritten upstream history can't block them. The key lives in a Docker volume.

## Consequences

- Good: Re-running the command is the update
- Bad: Debian/Ubuntu only
- Bad: Local changes in `/opt/telix` are discarded on update, by design
