---
status: accepted
date: 2026-11-30
---

# 0006. One connection per identity

## Context and problem

Two copies of one identity (two tabs, or a node started twice) took turns knocking each other off the bridge every few seconds: no links, lost Drops and a busy computer.

## Decision drivers

- Predictable behaviour when an identity connects twice
- No reconnect storms

## Considered options

- Let both connect and merge
- Keep the newest, tell the old one clearly

## Decision

The bridge keeps one WebSocket per peer ID and closes the older one with code 4000, "Replaced by new connection". Clients treat 4000 as final: the SDK stops reconnecting and fires `replaced`; native nodes log it and exit; telix.tech lets only one tab run Telix, with a Web Lock and "Use Telix here".

## Consequences

- Good: Simple rule, easy to explain
- Bad: Apps must handle `replaced`
