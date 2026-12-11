# Use your devices from Claude (MCP)

A Telix node can act as an [MCP](https://modelcontextprotocol.io) server. That lets an AI app on the same computer use your Telix devices. Claude Desktop, Claude Code and other MCP clients can all do this. With it, the app can see which devices are online, send them text and files, read what was dropped onto this computer, and ask the AI running on your devices.

It's **off until you turn it on**, it allows only what you choose, and it records every call.

## Turn it on

```sh
telix node mcp on
```

This writes `~/.telix/mcp-policy.json` and a token in `~/.telix/mcp-token`. It then prints what to add to your AI app. The node doesn't need restarting.

**Claude Desktop:** go to Settings → Developer → Edit Config, and add (with the path `telix node mcp on` printed):

```json
{ "mcpServers": { "telix": { "command": "/Users/you/.telix/app/bin/telix", "args": ["node", "mcp"] } } }
```

**Claude Code:**

```sh
claude mcp add telix -- ~/.telix/app/bin/telix node mcp
```

**Other apps** can connect over HTTP at `http://127.0.0.1:7070/mcp`, sending the header `Authorization: Bearer <contents of ~/.telix/mcp-token>`.

To turn it off again: `telix node mcp off`. To see what's allowed: `telix node mcp status`.

## The tools

| Tool | What it does | On by default |
|---|---|---|
| `node_status` | This node's links, role, uptime, AI and clock | yes |
| `devices_list` | Your devices and contacts, who's online, what each offers | yes |
| `send_text` | Send text to one of your devices, by name | yes |
| `drops_list` | Files and text dropped onto this computer, newest first | yes |
| `ai_models` | The models a device's AI offers | yes |
| `ai_ask` | Ask the AI on this computer or another of your devices | yes |
| `ai_result` | Collect a long answer that `ai_ask` handed back as a handle | yes |
| `send_file` | Send a file from an allowed folder | **no** |
| `drop_read` | Read a text file from the drops folder (up to 100 KB) | **no** |

The two that touch files on disk stay off until you turn them on.

## The policy

`~/.telix/mcp-policy.json` takes effect on the next call. If the file isn't valid JSON, MCP turns off.

```json
{
  "enabled": true,
  "tools": { "send_file": true, "drop_read": false },
  "sendTo": "devices",
  "fileRoots": ["/Users/you/Documents/Share"],
  "maxFileMB": 100,
  "toolTimeoutSec": 120,
  "replyWithinSec": 120,
  "maxCallsPerMinute": 30,
  "auditMonths": 13
}
```

| Setting | Meaning | Default |
|---|---|---|
| `tools` | Turn each tool on (`true`) or off (`false`). Tools you leave out keep their default | see above |
| `sendTo` | `"devices"`: your own devices only. `"devices+contacts"`: contacts too | `"devices"` |
| `fileRoots` | Folders `send_file` may send from. Paths are resolved first, so `..` and links can't step outside | none |
| `maxFileMB` | Largest file `send_file` sends | 100 |
| `toolTimeoutSec` | Longest an AI answer or a file send may take | 120 |
| `replyWithinSec` | How long `ai_ask` waits before handing back a handle. Set it to 50 behind a service with a 60 s limit, such as a Cloudflare MCP portal | same as `toolTimeoutSec` |
| `maxCallsPerMinute` | The most calls allowed per minute; calls over this are refused | 30 |
| `auditMonths` | How many months of the audit log to keep | 13 |

## Who can connect

- **This computer only.** The node refuses connections from other machines, even if `TELIX_HTTP_HOST` opens the port. It also refuses other host names, which stops DNS-rebinding tricks, and refuses requests from web pages.
- **A token is required.** The token file can only be read by your user account (mode 600). The stdio command `telix node mcp` reads it for you.
- **One identity.** MCP runs inside the running node, so the AI app uses the node's existing key and links. It never opens a second connection.

## The audit log

Every call, whether allowed or refused, adds one line to `~/.telix/audit/mcp.jsonl`. Each line records:
- the time and the tool
- the device it was sent to and the file path, in plain text
- a SHA-256 hash of any text or prompt (never the content itself)
- a hash of the result, and whether the call was allowed
- the hash of the line before it

Because each line carries the hash of the one before, removing or editing any line breaks the chain. At the start of each month the file is renamed `mcp-YYYY-MM.jsonl`, and the chain carries on into a new file.

```sh
telix node audit                     # the last 20 calls
telix node audit verify              # check the whole chain
telix node audit export > calls.jsonl                  # everything, for an auditor
telix node audit export --from 2026-12-01 --to 2026-12-31
```

## Not yet

- **AI apps on other devices** using this node's tools over the mesh, with a grant for each caller (ADR 0013, part B).
- **Holding a write for your approval** before it happens (`confirm`).
- **claude.ai on the web.** It can't reach a server on your computer, so for now this works with apps installed on the same computer.
