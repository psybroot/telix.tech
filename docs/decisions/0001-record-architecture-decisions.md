---
status: accepted
date: 2026-11-30
---

# 0001. Record architecture decisions

## Context and problem

Telix's design choices were spread across chats, READMEs and guides. New contributors (people and AI agents) need to know why things are the way they are before changing them.

## Decision drivers

- One place to look for the why
- Cheap to write, easy to review in a pull request

## Considered options

- No log; explain in READMEs
- Architecture decision records (ADRs) in the repo, MADR format

## Decision

We keep ADRs in `docs/decisions/`, one Markdown file per decision, numbered, in the [MADR](https://adr.github.io/madr/) style (see [adr.github.io](https://adr.github.io/)). An accepted ADR isn't rewritten: a new one supersedes it, and the old one's status says so. Decisions taken before 30 Nov 2026 were recorded after the fact, with the date they were recorded.

## Consequences

- Good: The why travels with the code, reviewed in the same PRs
- Bad: One more thing to keep up to date
