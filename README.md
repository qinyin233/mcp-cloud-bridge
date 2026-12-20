# mcp-cloud-bridge

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5%20(Node%2024%20LTS)-brightgreen)](#requirements)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](#highlights)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

A **zero-dependency, dual-port local MCP bridge** that connects local AI coding agents (Claude Code, Codex CLI, Cursor, VS Code, Windsurf, Cline, etc.) to **remote cloud AI agents** via **MCP Events (`2026-07-28`)**—turning cloud-hosted AI agents into secure, event-driven local subagents with scoped workspace read/write/exec access, two-layer session continuation, and multimodal transfer.

---

## Why `mcp-cloud-bridge`?

Most remote MCP setups only let a cloud agent passively wait for a user to prompt it. `mcp-cloud-bridge` adds an **authenticated local control plane** and an **event-driven webhook push plane** so any local MCP-capable AI agent can autonomously dispatch tasks to remote cloud agents (single or multi-provider), let them inspect/edit/build/test inside a tightly scoped local workspace, and retrieve their verbatim results.

```mermaid
flowchart LR
    Local["Local AI Agents\n(Claude Code / Codex / Cursor / VS Code / etc.)"]
    subgraph LocalHost["Local Machine (127.0.0.1 Only)"]
        P1["Port 18765 (/local/mcp)\nPer-Client Bearer Auth\nNEVER Tunneled"]
        Core["mcp-cloud-bridge\nSQLite State · Sandbox · Audit"]
        P2["Port 18766 (/<provider>/<secret>/mcp)\nEgress IP + Provider Secret"]
        CF["cloudflared / Reverse Proxy"]
    end
    WAF["Cloudflare WAF\nPer-Provider Egress CIDR Allowlist"]
    Cloud["Remote Cloud AI Agents\n(OpenAI / Claude / Grok / Custom MCP)"]

    Local <-->|"Loopback HTTP + Bearer"| P1
    P1 <--> Core
    Core <--> P2
    P2 <--> CF
    CF <-->|"Outbound HTTPS Tunnel"| WAF
    WAF <-->|"MCP Tools + Signed Webhooks"| Cloud
```

---

## Highlights

- **Zero third-party dependencies**: Pure Node.js (`>= 22.5.0`, built-in `node:sqlite`, native `fetch`, `node:crypto`).
- **Vendor-neutral & multi-provider**: Configure any number of remote providers under `providers.<name>` (`openai`, `claude`, `grok`, or custom slugs)—each with its own secret, route, egress CIDR allowlist, webhook host allowlist, and isolated task/subscription namespace.
- **Least-privilege capability presets**: Local agents choose `mode: "readonly"` (default), `"write"` (optional `write_subdir` confinement), or `"full"` (read/write + local command execution) per task.
- **Two-layer session continuation (`bridge_followup`)**:
  - **Layer 1**: Reuses a remote worker/subagent by its persisted handle (`subagent_name`) with a fresh `task_id` and `submit_token` (never overwriting prior results).
  - **Layer 2**: Automatic token-free SQLite checkpoint fallback if the remote worker session expired.
- **Soft circuit-breaker & live cancellation (`bridge_cancel`)**: Atomically revokes task permissions, kills running local command process trees (`taskkill /T /F` on Windows, process group `SIGKILL` on Unix), and emits a signed `local_task.cancelled` webhook.
- **Bidirectional multimodal support**: Pass images, PDFs, or audio via `attachments` on dispatch/follow-up, or let remote agents call `workspace_read_media` / `workspace_write_media` (up to 10 MiB per file, 24 MiB HTTP body).
- **Hardened by default (Defense in Depth)**:
  - Dual-port loopback isolation + per-client Bearer auth on `/local/mcp`
  - Cloudflare WAF generator (`npm run waf`) + app-layer per-provider egress CIDR checks
  - Outbound webhook host allowlist (`allowedWebhookHosts`, fail-closed), DNS private-IP anti-rebinding check, and HTTP `3xx` redirect blocking
  - Terminal-state token retirement (write-once results, zero token reuse)
  - Workspace symlink/traversal/secret/executable guardrails + full SQLite audit log (`bridge_audit_log`)
- **Cross-platform**: Runs on Windows (auto-prefers PowerShell 7 `pwsh.exe` with UTF-8 without BOM, falls back to Windows PowerShell 5.1), Linux, and macOS (`/bin/sh`).

---

## Requirements

- **Node.js `>= 22.5.0`** (Node.js 24 LTS recommended)
- Optional: **`cloudflared`** (or any HTTPS reverse proxy / tunnel) if exposing `remotePort` (`18766`) to cloud-hosted agents

---

## Quick Start

### 1. Clone and test

```bash
git clone https://github.com/qinyin233/mcp-cloud-bridge.git
cd mcp-cloud-bridge
npm test
```

### 2. Initialize configuration & credentials

Copy `config.example.json` to `config.json` (or let `setup-auth` initialize it), set your `publicBaseUrl`, `security.expectedPublicHost`, and `allowedWorkspaceRoots`, then generate cryptographically random 256-bit keys:

```bash
cp config.example.json config.json
# Edit config.json: set publicBaseUrl, security.expectedPublicHost, and allowedWorkspaceRoots
npm run setup-auth
```

`npm run setup-auth` automatically:
- Replaces placeholder provider secrets in `config.json` with 32-byte random hex keys;
- Generates per-client Bearer tokens in `localTokens`;
- Optionally injects `Authorization: Bearer <token>` into supported local MCP client configs pointing to `http://127.0.0.1:18765/local/mcp` (without printing credentials to stdout).

### 3. Configure local MCP client

Add `mcp-cloud-bridge` to your local AI coding client (Claude Code, Codex CLI, Cursor, VS Code, etc.) using the token from `config.json` -> `localTokens`:

```json
{
  "mcpServers": {
    "mcp-cloud-bridge": {
      "url": "http://127.0.0.1:18765/local/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_64_HEX_LOCAL_TOKEN>"
      }
    }
  }
}
```

### 4. Expose `remotePort` (`18766`) safely via Cloudflare Tunnel

1. Copy [docs/cloudflare-tunnel.example.yml](./docs/cloudflare-tunnel.example.yml) to `cloudflared/config.yml` and fill in your tunnel UUID, domain, and exact provider path `^/<provider>/<secret>/mcp$` pointing to `http://127.0.0.1:18766`. **Never tunnel port `18765`.**
2. Generate and review Cloudflare WAF rules restricting your domain to published provider egress CIDRs:

```bash
npm run waf
# Inspect cloudflared/waf-rules.json, then optionally publish via API:
# CLOUDFLARE_ZONE_ID=... CLOUDFLARE_API_TOKEN=... npm run waf -- --apply
```

3. Start the bridge and tunnel:

- **Direct foreground run**: `npm start`
- **Windows background helper**: `.\deploy\windows\start-local.ps1` (check with `status-local.ps1`, stop with `stop-local.ps1`)
- **Linux / macOS background helper**: `./deploy/unix/start-local.sh` (check with `status-local.sh`, stop with `stop-local.sh`)

### 5. Connect your remote cloud agent

Register `https://<your-domain>/<provider>/<secret>/mcp` as a remote MCP server in your cloud agent platform, then give it the one-time subscription instruction from [docs/cloud-agent-prompt.md](./docs/cloud-agent-prompt.md).

You can also install the included vendor-neutral Agent Skill template ([skills/cloud-subagent-bridge/SKILL.md](./skills/cloud-subagent-bridge/SKILL.md)) into your local coding agent so it automatically picks least-privilege `mode` presets and uses `bridge_followup` / `bridge_cancel`.

---

## Multi-Provider Configuration

`mcp-cloud-bridge` is fully config-driven. Any provider slug (`^[a-z0-9][a-z0-9_-]{0,31}$`) can be configured under `providers`:

```json
{
  "defaultProvider": "openai",
  "providers": {
    "openai": {
      "enabled": true,
      "secret": "<64-hex-chars>",
      "egressKey": "openai",
      "allowedWebhookHosts": ["connectors.api.openai.com"],
      "defaultModel": "auto",
      "defaultReasoningEffort": "auto"
    },
    "claude": {
      "enabled": false,
      "secret": "<64-hex-chars>",
      "egressKey": "claude",
      "allowedWebhookHosts": []
    },
    "custom-agent": {
      "enabled": false,
      "secret": "<64-hex-chars>",
      "egressCidrs": ["203.0.113.10/32"],
      "allowedWebhookHosts": ["hooks.your-agent.example"]
    }
  }
}
```

- **Fail-closed webhooks**: If `allowedWebhookHosts` is empty (`[]`), the bridge refuses all outbound event subscriptions/deliveries for that provider until you explicitly allow its official webhook hostname (or safe wildcard like `*.example.com`).
- **Egress CIDR updates**: On Windows (PowerShell 7), run `pwsh -NoProfile -File .\deploy\windows\refresh-egress.ps1` to refresh `deploy/egress.json`, then rebuild WAF rules (`npm run waf`) and restart.
- **Secret rotation**: Run `npm run rotate-secret -- --provider <name>` to rotate a provider secret and sync `cloudflared/config.yml`.

---

## MCP Tool Reference

### Local Control Plane (`127.0.0.1:18765/local/mcp`)

| Tool | Purpose |
|---|---|
| `bridge_dispatch` | Dispatch a task to a provider (`mode: readonly \| write \| full`, optional `workspace`, `write_subdir`, `attachments`, `model`, `reasoning_effort`, `session_id`) |
| `bridge_followup` | Continue an existing session (Layer-1 worker reuse + Layer-2 token-free SQLite checkpoint fallback) |
| `bridge_cancel` | Atomically cancel a task, revoke permissions, kill running local process trees, and push `local_task.cancelled` |
| `bridge_status` | Inspect task state, progress heartbeat, webhook deliveries, writes, and commands |
| `bridge_result` | Long-poll (`wait_seconds` up to 60s) and fetch verbatim `raw_result` + write/command audit trail |
| `bridge_list_tasks` | List recent tasks filtered by status/limit |
| `bridge_subscriptions` | Inspect active MCP Event subscriptions, expiration (`refreshBefore`), and last delivery status |
| `bridge_redeliver` | Re-push `local_task.created` for a non-terminal task |
| `bridge_audit_log` | Inspect workspace writes, executed commands, and blocked security events |

### Remote Agent Plane (`127.0.0.1:18766/<provider>/<secret>/mcp`)

- **MCP Events (`2026-07-28`)**: `events/list`, `events/subscribe`, `events/unsubscribe` (`local_task.created`, `local_task.cancelled`)
- **Task lifecycle**: `get_local_task`, `update_task_progress`, `submit_task_result`
- **Workspace read-only**: `workspace_list_files`, `workspace_read_file`, `workspace_search`, `workspace_read_media`
- **Workspace write (opt-in `allow_write=true`)**: `workspace_write_file`, `workspace_edit_file`, `workspace_delete_file`, `workspace_write_media`
- **Workspace exec (opt-in `allow_exec=true`)**: `workspace_run_command`

---

## Security & Trust Model

See [SECURITY.md](./SECURITY.md) for the complete threat model and defense-in-depth breakdown.

Key rules to keep in mind:
1. Never expose `localPort` (`18765`) outside `127.0.0.1`.
2. Use `mode: "full"` (`allow_exec: true`) only for trusted workspaces; keep untrusted third-party repositories in `mode: "readonly"`.
3. If running a local TUN/Fake-IP proxy on Windows/macOS, bypass tunnel traffic (`cloudflared` / `argotunnel.com`) directly; DNS private-IP checks remain compatible with RFC 2544 Fake-IP ranges (`198.18.0.0/15`) while blocking RFC 1918, loopback, link-local metadata, and CGNAT addresses.

---

## License

[MIT](./LICENSE)
