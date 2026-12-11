---
status: accepted
date: 2026-12-11
---

# 0012. Each node serves MCP on its own machine

## Context and problem

AI apps such as Claude should be able to use your Telix devices (list them, send Drops, use your own AI) through the Model Context Protocol. A separate MCP process with the node's key would be a second copy of the identity and knock the node offline (ADR 0006).

## Decision drivers

- Works with Claude Code, Claude Desktop and other MCP apps
- No second connection per identity
- Nothing exposed beyond the machine
- Current spec (MCP 2026-07-28, stateless)

## Considered options

- A separate MCP server process with its own mesh connection
- The running node serves MCP; a stdio shim forwards to it
- A hosted MCP endpoint on telix.tech

## Decision

The node answers MCP at `http://127.0.0.1:7070/mcp` (Streamable HTTP, loopback only, bearer token in `~/.telix/mcp-token`, mode 600). `telix node mcp` is a stdio shim for apps that only launch stdio servers. First tools: `devices_list`, `node_status`, `ai_models`, `ai_ask`, `ai_result`, `drops_list`, `drop_read`, `send_text`, `send_file`. Tool calls may run for 120 s by default.

Built in 0.3.0 (`node/mcp.mjs`, guide in `docs/mcp.md`). `ai_ask` returns a handle when an answer takes longer than `replyWithinSec`, for clients with a shorter limit. The server also checks the caller's address, Host and Origin.

## Consequences

- Good: One identity, one connection
- Good: Local-first: works with no cloud in the middle
- Bad: claude.ai connects from the cloud and can't reach a local server; a hosted route is a separate decision
