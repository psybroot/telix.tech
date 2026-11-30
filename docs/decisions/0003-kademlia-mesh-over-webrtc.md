---
status: accepted
date: 2026-11-30
---

# 0003. A Kademlia-style mesh over WebRTC

## Context and problem

Devices need to reach each other without a full mesh (N² links) or a central relay.

## Decision drivers

- Works in browsers as well as native code
- Cost per device grows slowly with network size
- Survives devices leaving

## Considered options

- Full mesh
- Star through a relay
- Kademlia-style routing over WebRTC data channels

## Decision

Each device keeps about k × log2(N) WebRTC links ("threads") and routes by XOR distance. Browser tabs keep at most 24 links, home nodes 64, anchors 256, and tabs lean on anchors.

## Consequences

- Good: Simulated with 1,000 peers: 100% delivery, 2.7 hops on average, 100% after 20% churn
- Good: Same code in browsers and native nodes
- Bad: Lookup replies aren't authenticated yet (eclipse attacks); S/Kademlia-style signed lookups are planned
- Bad: Relays see who talks to whom
