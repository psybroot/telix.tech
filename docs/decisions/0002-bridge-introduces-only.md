---
status: accepted
date: 2026-11-30
---

# 0002. The bridge only makes introductions

## Context and problem

Devices behind routers can't find or reach each other without help. Any server that helps can become a place where data, metadata and control pile up.

## Decision drivers

- Devices must find each other from anywhere
- The operator shouldn't see or carry app data
- Cheap to run, scales by network

## Considered options

- A relay server that carries all traffic
- A bridge for introductions only: a Cloudflare Worker with one Durable Object per network
- No server at all (manual addresses, mDNS only)

## Decision

A Cloudflare Worker with a Durable Object per network checks key ownership, hands each newcomer a sample of up to 24 peers (anchors first), tells devices when the peers they watch come and go (up to 500 IDs), and passes connection offers. After that, data goes device to device.

## Consequences

- Good: The bridge never holds app data; it can be small and cheap
- Good: Presence only for watched IDs keeps load and leakage down
- Bad: The bridge is still a single point for first contact; anchor discovery over DNS is planned as a fallback
- Bad: It can see who connects and when
