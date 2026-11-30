---
status: accepted
date: 2026-11-30
---

# 0004. No accounts: a device is its key pair

## Context and problem

Accounts mean passwords, a user database and a company that can lock people out or be breached.

## Decision drivers

- Nothing to sign up for
- Nothing central to breach
- Trust a person can see: pairing in front of them

## Considered options

- Accounts with email and password
- Sign in with a third party
- Each device is its own signing key pair; trust comes from pairing by QR code or link

## Decision

A device's ID is the hash of its public signing key. Your devices form a signed device list; contacts are other people's webs you've paired with. Pairing links work once, for 15 minutes, while the inviting tab stays open.

## Consequences

- Good: No accounts, no passwords, nothing to phish
- Good: The bridge can check ownership without knowing who anyone is
- Bad: Lose every device and you lose the web: no recovery yet
- Bad: Every browser tab of one site shares one key (see ADR 0006)
