---
status: accepted
date: 2026-11-30
---

# 0007. The native node installs per user as the telix command

## Context and problem

Any computer at home should be able to be a node: Mac, Windows, Linux, Raspberry Pi, without admin rights or manual service setup.

## Decision drivers

- One way to install on every platform
- No admin rights
- Starts at login, restarts if it stops
- Keeps its key across updates

## Considered options

- Per-platform packages (pkg, msi, deb)
- Docker everywhere
- One `telix` command that installs itself per user

## Decision

`telix node install` (with `--join`, `--name`, `--drop-dir`, `--ai-contacts`), `uninstall`, `status`, `update`, `restart`, `logs`, `run`. Files go to `~/.telix/app/versions/<v>`, the command to `~/.local/bin`. Services: launchd agent (macOS), systemd user service (Linux), Task Scheduler at logon (Windows). Key, pairing and settings stay in `~/.telix`.

## Consequences

- Good: Same command and layout everywhere
- Good: Reinstalls and updates keep the identity
- Bad: Not signed yet (Apple Developer ID, Authenticode) — planned
- Bad: Service set-up on Linux and Windows not yet tested on real machines
