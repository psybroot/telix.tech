---
status: accepted
date: 2026-12-11
---

# 0013. MCP is off by default, granted by name and audited

## Context and problem

The ix in Telix is Information eXchange: an AI acting on your devices must only do what you allowed, and leave a record.

## Decision drivers

- Least privilege
- Consent before writes
- A record that can't be quietly edited
- No content in logs

## Considered options

- Allow everything once turned on
- A policy file with per-tool grants and a hash-chained audit log

## Decision

`~/.telix/mcp-policy.json` grants each tool to callers (`local`, `devices`, a named contact), limits folders, sizes, rates and time, and can hold writes for approval (`confirm`). Every call is a line in `~/.telix/audit/mcp.jsonl` with hashes of arguments and results (not the content), chained to the line before; `telix node audit verify` and `export` check and extract it. Logs rotate monthly and are kept 13 months by default.

Built in 0.3.0 for the local caller:
- Per-tool grants, `sendTo`, folders, sizes, a rate limit and a time limit.
- The hash-chained log, rotating monthly and kept 13 months by default.
- `telix node audit verify|export`.

The log keeps device names and file paths in plain text, so it shows what went where. It stores hashes of text, prompts and results.

Still to come:
- Grants for callers over the mesh (`devices` or a named contact), which arrive with MCP over the mesh.
- `confirm`.

## Consequences

- Good: Every exchange is allowed by name and recorded
- Good: Works offline, with no third party
- Bad: More to configure before MCP is useful
- Bad: Which regulation it must satisfy is still open
