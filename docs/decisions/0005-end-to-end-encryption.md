---
status: accepted
date: 2026-11-30
---

# 0005. End-to-end encryption for all app data

## Context and problem

Messages hop through other people's devices, so relays must not be able to read or tamper with them.

## Decision drivers

- Relays can't read, change, re-address, forge or replay
- Works with the mesh's routing

## Considered options

- Trust the transport (DTLS) hop by hop
- Encrypt per recipient end to end

## Decision

Each session key is signed into a card; app data is encrypted with AES-256-GCM for the recipient, with sender and recipient bound in. Connection offers routed through the mesh are signed. Messages signed more than 5 minutes out of step are rejected.

## Consequences

- Good: A relay only ever carries ciphertext
- Bad: Clocks must be synced
- Bad: Metadata (who, when, how much) is still visible to relays
