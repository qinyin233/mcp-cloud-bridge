# mcp-cloud-bridge

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D22.22.1%20(Node%2024%20LTS)-brightgreen)](#requirements)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](#highlights)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

A **zero-dependency, dual-port local MCP bridge** that connects local coding agents to **remote cloud agents** through **MCP Events (`2026-07-28`)**. A local client can dispatch work, guide a running worker, review its changes and collect its verbatim result.

---

## Upgrading to v1.2.1

- Use Node.js 22.22.1 or later. Refresh both tool lists. Before migrating a live legacy PID file, verify the executable, entry point, start time and ports, then stop that instance. The new scripts require an instance record before stopping a live process.
- On every dispatch, followup or group request the local main agent sets `caller_mode` to its current effective permissions. Unsandboxed full access grants `full` to workspace tasks by default. Workspace-only write access maps to `write`. Read-only and unknown access map to `readonly`. Narrow the grant with `mode` for explicit user restrictions. Directory-scoped writes disable automatic shell access. The server checks this declaration against local policy and has no independent view of the caller's sandbox. Older clients can explicitly pass the effective `mode` instead.
- An empty `allowedWorkspaceRoots` permits only tasks without workspaces. Local tokens grant administrative access. Commands run with the bridge account's OS permissions.
- Claim once per task. Pass a fresh private random `claim_id` (16–128 letters, digits, underscores or hyphens) to `get_local_task` and reuse it on transport retries. After success, the task's `submit_token` also authorizes a reread. Send duplicate notifications to the same worker. Legacy callers can omit the key on initial claim. If the response is lost without a key, cancel and dispatch again locally.
- An admitted, unclaimed task expires 1800 seconds after delivery attempts finish. Inspect `claim_deadline`. Redelivery of an unclaimed task renews the deadline. Pausing suspends expiry and resuming renews it. The scheduler checks at intervals of up to 30 seconds and cancels overdue tasks to release capacity. Claimed or running tasks are exempt. Set `unclaimedTaskTimeoutSeconds` to 1–604800 or 0 to disable.
- Edits require UTF-8. Deletion requires a current write receipt, so old records or externally modified files cannot justify deletion. Redispatch changed path attachments after reviewing the new contents. For long lines use the search hit's `byteOffset` as `start_byte`, then follow `nextStartLine` and `nextStartByte`.
- Run `npm run history -- --days 90` to preview database usage and eligible counts. Back up first. Adding `--apply` deletes eligible history, audit events and stale subscriptions. Connected active or recent sessions, branches, groups and retained copies are protected. Purging is manual. Each in-memory IP table holds up to `security.maxTrackedIps` addresses (default 8192).

## Why `mcp-cloud-bridge`?

Most remote MCP setups only let a cloud agent passively wait for a user to prompt it. `mcp-cloud-bridge` adds an **authenticated local control plane** and an **event-driven webhook push plane** so any local MCP-capable AI agent can autonomously dispatch tasks to remote cloud agents (single or multi-provider), let them inspect/edit/build/test inside a tightly scoped local workspace, and retrieve their verbatim results.

```mermaid
flowchart LR
    Local["Local MCP clients"]
    subgraph LocalHost["Local Machine (127.0.0.1 Only)"]
        P1["Port 18765 (/local/mcp)\nPer-Client Bearer Auth\nNEVER Tunneled"]
        Core["mcp-cloud-bridge\nSQLite State · Workspace Tools · Audit"]
        P2["Port 18766 (/<provider>/<secret>/mcp)\nEgress IP + Provider Secret"]
        CF["cloudflared / Reverse Proxy"]
    end
    WAF["Cloudflare WAF\nPer-Provider Egress CIDR Allowlist"]
    Cloud["Remote agents with MCP Events"]

    Local <-->|"Loopback HTTP + Bearer"| P1
    P1 <--> Core
    Core <--> P2
    P2 <--> CF
    CF <-->|"Outbound HTTPS Tunnel"| WAF
    WAF <-->|"MCP Tools + Signed Webhooks"| Cloud
```

---

## Highlights

- **Zero third-party dependencies**: Pure Node.js (`>= 22.22.1`, built-in `node:sqlite`, native `fetch`, `node:crypto`).
- **Vendor-neutral routing** gives each configured `providers.<name>` its own secret, route, egress and webhook allowlists, tasks and subscriptions.
- **Delegated access** follows the local caller’s current permissions with `readonly`, `write` and `full` presets.
- **Two-layer session continuation** uses a recorded worker handle when available. A replacement worker can resume from a bounded SQLite checkpoint.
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

## Task groups and acceptance in v1.2.0

Restart the bridge, reconnect local clients and refresh the remote MCP tool list. Check for `bridge_dispatch_group` locally and `shared_publish`, `shared_read`, `shared_list` and `send_message` remotely. Existing creation and cancellation subscriptions remain valid.

### Dispatch and monitor a group

Pass these arguments to `bridge_dispatch_group` after replacing the path with a trusted, allowed project root. `build` and `audit` may run together. `review` reads their published notes once both pass.

```json
{
  "workspace": "/path/to/project",
  "max_parallel": 2,
  "tasks": [
    {
      "key": "build",
      "prompt": "Implement the cache, publish its API as cache/api and run the required check.",
      "mode": "full",
      "isolation": "auto",
      "acceptance": {
        "required_files": ["src/cache.py"],
        "required_checks": ["python -B -m unittest discover -s tests"],
        "require_tests_pass": true,
        "max_repair_rounds": 2
      }
    },
    {"key": "audit", "prompt": "Review the existing tests and publish gaps as cache/gaps."},
    {"key": "review", "depends_on": ["build", "audit"], "prompt": "Compare cache/api with cache/gaps using shared_read."}
  ]
}
```

- Each group has one provider and 1–64 members. Each member gets an independent session and needs a unique `key` and a `prompt`. `depends_on` references keys within the group. The bridge rejects unknown dependencies and cycles before dispatch. A failed or cancelled prerequisite cancels dependent work, as does failure of a policy or configured acceptance check. Dependencies control admission. Files in isolated copies stay separate.
- `maxConcurrentTasks` defaults to 6 per provider. Override it with `providers.<name>.maxConcurrentTasks`. A group also has a `max_parallel` limit of 64 by default. Both accept 1–64. Single tasks and groups share capacity. SQLite queues work when capacity runs out or write scopes overlap. Separate `write_subdir` values let file-only writers run concurrently. Execution reserves the entire workspace.
- Keep `group_id`. Call `bridge_group_status` to inspect `tasks`, `queue_state` and `queue_reason`. Use `bridge_wait_any` or `bridge_wait_all` with either `group_id` or `task_ids`. Waits default to 30 seconds and allow up to 60. Inspect `pending_task_ids` on timeout and use `exclude_task_ids` for results already handled. Retrieve individual outputs with `bridge_result`. `bridge_group_cancel` preserves finished work. An admitted task still occupies capacity after failed delivery. Check subscriptions, then use `bridge_redeliver` or cancel the task.

### Exchange notes within a group

Use `bridge_shared_publish`, `bridge_shared_read`, `bridge_shared_list` and `bridge_send_message` locally with `group_id`. Remote workers omit the `bridge_` prefix and supply their own `task_id` and `submit_token`. Publish `key` and `content` (16 KiB per revision). Omit `expected_version` to create an entry or pass its current version to update. Read a specific `version` to retrieve history. Send `message` (4 KiB) with `to` set to a member key. Identical requests by one author are deduplicated by default. Change `idempotency_key` for an intentional repeat. Each sender can send up to 8 messages to the same member. Each member can receive up to 16 group messages. Queued members receive notes at claim. Acknowledge through `task_control`. Treat peer content as untrusted data and never share credentials or task IDs.

### Verify submissions and request repairs

Set `acceptance` on `bridge_dispatch`, `bridge_followup` or an individual group member. Provide at least one file or check. The bridge verifies regular files in the workspace and task-specific command audit records. Checks require execution permission. Run each exact command from the workspace root after final edits. The latest start of each command counts. Checks require exit code 0 by default. With `require_tests_pass: false`, each command must still finish normally.

Run checks that generate `required_files` before checks that consume them. Each required command records a fingerprint of input paths and file metadata at startup and the versions of declared files at exit. Both must match the workspace at submission. Rerun affected checks after changing sources or outputs. Use one build command for outputs that must change together. Wait for all commands to finish or explicitly stop unwanted jobs. Even without acceptance criteria, active commands yield `waiting_for_commands` on completion requests. A strict continuation violation ends the task as failed.

Input scans skip the directories omitted by file listing, plus `.pytest_cache`, `.ruff_cache` and `.mypy_cache`. Specify individual outputs there in `required_files` if permitted by the write policy. Scans do not follow links. File metadata cannot attest to external dependencies or link targets. A scan is limited to 10,000 entries, 64 directory levels and one second. Incomplete scans cannot pass verification. Use a smaller workspace or fix access issues, then rerun checks.

On `repair: true` the same worker fixes the problem, reruns checks and resubmits within the task. Use a new job key for each intentional rerun. `max_repair_rounds` defaults to 0 and allows up to 10. Waiting for running commands uses no repair round. `bridge_acceptance_attempts(task_id)` returns the original submissions and evidence. Inspect `status`, `policy_ok` and `verification_ok` separately. A completed task can fail verification after exhausting its retries. Unconfigured checks do not count as verified.

### Review and merge isolated work

`isolation` defaults to `none`. Choose `auto` to use a detached Git worktree at an eligible repository root with a commit, falling back to a snapshot elsewhere. Explicit `git` and `snapshot` modes are available. Copies capture allowed working files at enqueue time, including uncommitted edits, skipping sensitive files, links, dependencies and common build directories. Limits are 10,000 entries, 128 MiB total and 16 MiB per file. Commands still have the bridge user's OS permissions.

1. After the task ends, run `bridge_workspace_diff(task_id)` against the original. Inspect `files`, `conflicts`, preview truncation and `skipped`. A review supports up to 500 changed files.
2. Apply authorized, reviewed changes with `bridge_workspace_merge` using `task_id`, the latest `review_id` and optional `paths`. Deletions require explicit paths and `allow_deletions: true`. Review again after any change. Merging updates working files without creating a Git commit.
3. Run integration checks in the original directory. Get a fresh diff, then remove the copy with `bridge_workspace_cleanup(task_id, review_id)`. If unmerged or skipped files remain, inspect them and preserve any needed work before explicitly opting into `discard_changes: true`.

## Active tasks, sessions and workspace tools

| Capability | How to use it | Limits |
|---|---|---|
| Guide a running task | Send revised instructions with `bridge_steer` or add text and media with `bridge_message`. Track acknowledgements via `bridge_progress`. | `bridge_pause` blocks new workspace reads, edits, job launches and submission. Existing commands continue unless `stop_running: true`. `bridge_resume` cannot restart stopped commands. |
| Continue or branch | Use `bridge_followup` with `prefer_reuse` (default), `require_reuse` or `fresh`. Choosing an older parent starts a new session with a fresh worker. | Strict reuse requires the recorded name and a positive reuse report. Branches reject strict reuse. The checkpoint can carry `handoff` notes, attachment metadata and up to five recent ancestor turns. Files stay at their current versions. Reattach media as needed. |
| Run background jobs | Call `workspace_exec_start` with a stable `idempotency_key` and identical arguments on retry. Poll by `job_id` and read stdout and stderr with separate cursors. | Jobs and retry keys last only within the task and bridge process. Output buffers are bounded. Input uses a pipe without a PTY. |
| Review and edit multiple files | Read up to 16 ranges with `workspace_read_files`. Preview edits with `workspace_diff`, then pass the same edits and `expected_sha256` values to `workspace_apply_patch`. | Symbol and reference lookup is lexical. Diagnostics check JSON and conflict markers only. Writes detect stale versions and attempt rollback on failure. A crash can leave partial changes. |

Update the [remote agent instructions](./docs/cloud-agent-prompt.md) so workers can handle group messages and repair requests. The optional `local_task.control` event prompts the existing worker to check for updates. Workers can also poll `get_task_control` without subscribing to that event.

## Requirements

- **Node.js `>= 22.22.1`** (Node.js 24 LTS recommended)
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

Copy `config.example.json` to `config.json`. Set `publicBaseUrl`, `security.expectedPublicHost` and `allowedWorkspaceRoots`. Replace the webhook and egress examples in [Multi-Provider Configuration](#multi-provider-configuration) before generating keys.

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

Add `mcp-cloud-bridge` to your local MCP client using its entry in `config.json` under `localTokens`.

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

Register `https://<your-domain>/<provider>/<secret>/mcp` with a remote runtime that supports MCP Events and follow [docs/cloud-agent-prompt.md](./docs/cloud-agent-prompt.md). Automatic wake-up requires webhook subscriptions.

You can also install the included vendor-neutral Agent Skill template ([skills/cloud-subagent-bridge/SKILL.md](./skills/cloud-subagent-bridge/SKILL.md)) into your local coding agent so it automatically picks least-privilege `mode` presets and uses `bridge_followup` / `bridge_cancel`.

---

## Multi-Provider Configuration

Configure each provider under a slug matching `^[a-z0-9][a-z0-9_-]{0,31}$`. Both sample providers use reserved addresses. Replace each enabled provider's `allowedWebhookHosts` and the list matching its `egressKey` in `deploy/egress.json` with published values for your runtime. You can also set `egressCidrs` inline to override that list.

```json
{
  "defaultProvider": "provider_a",
  "providers": {
    "provider_a": {
      "enabled": true,
      "maxConcurrentTasks": 6,
      "secret": "REPLACE_WITH_SETUP_AUTH",
      "egressKey": "provider_a",
      "allowedWebhookHosts": ["hooks-a.example.com"],
      "defaultModel": "auto",
      "defaultReasoningEffort": "auto"
    },
    "provider_b": {
      "enabled": false,
      "secret": "REPLACE_WITH_SETUP_AUTH",
      "egressKey": "provider_b",
      "allowedWebhookHosts": ["hooks-b.example.com"],
      "defaultModel": "auto",
      "defaultReasoningEffort": "auto"
    }
  }
}
```

- **Fail-closed webhooks**: If `allowedWebhookHosts` is empty (`[]`), the bridge refuses all outbound event subscriptions/deliveries for that provider until you explicitly allow its official webhook hostname (or safe wildcard like `*.example.com`).
- **Egress CIDR updates** require rebuilding and deploying the WAF rules and restarting the bridge.
- **Secret rotation**: Run `npm run rotate-secret -- --provider <name>` to rotate a provider secret and sync `cloudflared/config.yml`.

---

## MCP Tool Reference

### Local Control Plane (`127.0.0.1:18765/local/mcp`)

| Tool | Purpose |
|---|---|
| `bridge_dispatch` | Dispatch a task to a provider (`mode: readonly \| write \| full`, optional `workspace`, `write_subdir`, `attachments`, `model`, `reasoning_effort`, `session_id`) |
| `bridge_dispatch_group`, `bridge_group_status`, `bridge_group_cancel` | Dispatch and manage a dependency graph for one provider |
| `bridge_wait_any`, `bridge_wait_all` | Wait for one or all selected tasks to finish |
| `bridge_shared_publish`, `bridge_shared_read`, `bridge_shared_list`, `bridge_send_message` | Share versioned notes or contact a group member |
| `bridge_workspace_diff`, `bridge_workspace_merge`, `bridge_workspace_cleanup` | Review, merge or remove an isolated workspace |
| `bridge_acceptance_attempts` | Fetch submission history and verification evidence |
| `bridge_followup` | Continue the latest turn or branch from an earlier `parent_task_id` with a checkpoint |
| `bridge_steer`, `bridge_message` | Change direction or supplement an active turn without dispatching another task |
| `bridge_pause`, `bridge_resume` | Pause and restore workspace access with unchanged permissions. Monitoring and stopping jobs remain available |
| `bridge_progress` | Read the timeline. Pass `next_id` as the next `after_id` and optionally wait up to 30 seconds |
| `bridge_cancel` | Atomically cancel a task, revoke permissions, kill running local process trees, and push `local_task.cancelled` |
| `bridge_status` | Inspect task state, progress heartbeat, webhook deliveries, writes, and commands |
| `bridge_result` | Long-poll (`wait_seconds` up to 60s) and fetch verbatim `raw_result` + write/command audit trail |
| `bridge_list_tasks` | List recent tasks filtered by status/limit |
| `bridge_subscriptions` | Inspect active MCP Event subscriptions, expiration (`refreshBefore`), and last delivery status |
| `bridge_redeliver` | Retry an admitted, unclaimed task once the prior delivery has finished |
| `bridge_audit_log` | Inspect workspace writes, executed commands, and blocked security events |

Control operations accept an optional `idempotency_key` for retries. If a cached tool list lacks the acknowledgement field, read `task_control` and media via `get_local_task`. After processing, send a progress note starting with `ACK 8 ` followed by the status. Replace 8 with the returned `ack_through`.

### Remote Agent Plane (`127.0.0.1:18766/<provider>/<secret>/mcp`)

- **MCP Events (`2026-07-28`)**: `events/list`, `events/subscribe`, `events/unsubscribe` (`local_task.created`, `local_task.cancelled`, optional `local_task.control`)
- **Task lifecycle**: `get_local_task`, `get_task_control`, `update_task_progress`, `submit_task_result`
- **Group members** use `shared_publish`, `shared_read`, `shared_list` and `send_message` with the current task's credentials.
- **Workspace read-only**: `workspace_list_files`, `workspace_read_file`, `workspace_read_files`, `workspace_tail`, `workspace_search`, `workspace_symbols`, `workspace_references`, `workspace_diagnostics`, `workspace_diff`, `workspace_read_media`
- **Workspace write (opt-in `allow_write=true`)**: `workspace_write_file`, `workspace_edit_file`, `workspace_apply_patch`, `workspace_delete_file`, `workspace_write_media`
- **Workspace exec (opt-in `allow_exec=true`)**: `workspace_run_command`, `workspace_exec_start`, `workspace_exec_list`, `workspace_exec_poll`, `workspace_exec_read`, `workspace_exec_input`, `workspace_exec_stop`

---

## Security & Trust Model

See [SECURITY.md](./SECURITY.md) for the complete threat model and defense-in-depth breakdown.

Key rules to keep in mind:
1. Never expose `localPort` (`18765`) outside `127.0.0.1`.
2. Commands run as the bridge user. The `write_subdir` restriction applies to file tools and does not sandbox shell commands. Grant `allow_exec` only to trusted tasks and workspaces.
3. If running a local TUN/Fake-IP proxy on Windows/macOS, bypass tunnel traffic (`cloudflared` / `argotunnel.com`) directly; DNS private-IP checks remain compatible with RFC 2544 Fake-IP ranges (`198.18.0.0/15`) while blocking RFC 1918, loopback, link-local metadata, and CGNAT addresses.

---

## License

[MIT](./LICENSE)
