---
status: proposed
date: 2026-12-06
---

# 0014. Tunnels can listen publicly; TLS ends at home

## Context and problem

Devices on outside networks, such as the Telix Puck on a phone hotspot, need to reach services
running at home. Home routers shouldn't need open ports, and many can't have them (carrier NAT).

## Decision drivers

- No router changes at home
- Nobody between the device and home can read the traffic, including our own anchors
- Use what the node already does rather than a new protocol

## Considered options

- Open a port on the home router
- A third-party tunnel (Cloudflare Tunnel, Tailscale Funnel, ngrok)
- Let `TELIX_FORWARD` on an anchor that is one of your devices listen on a public address

## Decision

`TELIX_FORWARD` takes an optional bind address, e.g. `0.0.0.0:8443=home-node:8443`. Entries without
one keep listening on `127.0.0.1`. A service exposed this way must run its own TLS on the home
machine, so the anchor forwards bytes it can't read, and must authenticate clients itself, because
the tunnel doesn't check who connects. The anchor's firewall opens only the ports forwarded.

## Consequences

- Good: Works today with the existing tunnels; no router changes
- Good: The anchor sees connection metadata (addresses, timing, sizes) but not content
- Bad: Exposed services are internet-facing and need their own access control
- Bad: Traffic takes a detour through the anchor, even from the same house

## More information

[Run a node → Tunnels](../run-a-node.md#tunnels) and [the Telix Puck](../../puck/README.md), the first
user. Related: [0005](0005-end-to-end-encryption.md), [0011](0011-anchors-via-anchor-sh.md).
