---
status: accepted
date: 2026-11-30
---

# 0010. DNS over HTTPS for native nodes

## Context and problem

A native node's DNS lookups (for the bridge, TURN, Ollama) leak where it's connecting to and can be tampered with on the local network.

## Decision drivers

- Encrypted lookups
- Still works when DoH is blocked, unless told not to

## Considered options

- System DNS
- DNS over HTTPS with fallback
- DoH strict

## Decision

Native nodes resolve through DNS over HTTPS (Cloudflare 1.1.1.1 by default, configurable), cache results, and fall back to system DNS with a log line unless `TELIX_DOH_STRICT=1`. Browsers keep their own DNS.

## Consequences

- Good: Lookups are private by default
- Bad: One more dependency on a resolver being reachable
