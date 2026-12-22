# mcp-cloud-bridge

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/qinyin233/mcp-cloud-bridge)](https://github.com/qinyin233/mcp-cloud-bridge/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.22.1-brightgreen)](#quick-start)
[![License MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

Delegate work from a local MCP client to a cloud agent and collect its original reply, file changes and test results. The bridge runs on your machine using Node.js and SQLite, with no third-party npm dependencies.

[Quick start](#quick-start) · [Upgrade](#upgrading-to-v121) · [Permissions](#delegating-permissions) · [Task groups](#task-groups-and-acceptance) · [Tools](#mcp-tool-reference) · [Security](./SECURITY.md)

**[v1.2.1](https://github.com/qinyin233/mcp-cloud-bridge/releases/tag/v1.2.1)** adds permission delegation, retryable task claims and stronger checks for edits and test results. Coming from v1.0.0? You can now run a build and a review in parallel, ask a worker to repair a failed check, and inspect an isolated copy before merging selected files.

## How it works

```mermaid
flowchart LR
    Client["Local MCP client"] -->|"Bearer · 18765"| Bridge["Local bridge"]
    Bridge -->|"Signed HTTPS event"| Cloud["Cloud agent"]
    Cloud -->|"Remote MCP over HTTPS"| Edge["WAF"]
    Edge -->|"Tunnel"| Proxy["cloudflared"]
    Proxy -->|"Provider route · 18766"| Bridge
    Bridge <--> State["SQLite and workspace tools"]
```

**Check provider support first.** Automatic wake-up requires a remote runtime that can subscribe to MCP Events (`2026-07-28`) and receive signed HTTPS callbacks. Remote tool access alone does not guarantee this. The tunnel connects out from your machine, but the remote MCP URL is publicly addressable. Keep both listeners on loopback and **never forward the local control port `18765`**.

## Quick start

### 1. Download and test

Use Node.js **22.22.1 or later** with npm. The full test suite also needs Git and, on Windows, PowerShell 7 (`pwsh`). CI runs on Windows, Linux and macOS with Node.js 22.22.1 and 24.

Download the [ZIP](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.2.1/mcp-cloud-bridge-1.2.1.zip) or [tar.gz](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.2.1/mcp-cloud-bridge-1.2.1.tar.gz) and compare the digest with [SHA256SUMS.txt](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.2.1/SHA256SUMS.txt).

| Platform | Calculate the SHA-256 digest |
|---|---|
| Windows PowerShell | `Get-FileHash .\mcp-cloud-bridge-1.2.1.zip -Algorithm SHA256` |
| Linux | `sha256sum mcp-cloud-bridge-1.2.1.tar.gz` |
| macOS | `shasum -a 256 mcp-cloud-bridge-1.2.1.tar.gz` |

Extract the archive and run `npm test` from the extracted directory. No install or build step is required. To work from Git instead, run the following commands.

```sh
git clone --branch v1.2.1 https://github.com/qinyin233/mcp-cloud-bridge.git
cd mcp-cloud-bridge
npm test
```

### 2. Configure a provider and a local client

Copy [config.example.json](./config.example.json) to `config.json`. The sample addresses are placeholders. Leave the secret placeholder for the setup script.

| Setting | What to enter |
|---|---|
| `publicBaseUrl` and `security.expectedPublicHost` | A dedicated HTTPS origin and its hostname, for example `https://bridge.example.com` and `bridge.example.com`. |
| `providers.provider_a.egressCidrs` | An array of the provider's published outbound CIDRs for MCP requests. Alternatively, point `egressKey` at a current list in [deploy/egress.json](./deploy/egress.json). |
| `providers.provider_a.allowedWebhookHosts` | The provider's actual callback hostnames. An empty list blocks outbound event delivery. |
| `allowedWorkspaceRoots` | Start with `[]` for a task without files. Add trusted absolute project paths when you need workspace tools. |

Register the local HTTP server as `mcp-cloud-bridge` **before** running setup. For clients using `mcpServers`, merge this entry into the existing configuration. Leave out the authorization header for now.

```json
{
  "mcpServers": {
    "mcp-cloud-bridge": {
      "url": "http://127.0.0.1:18765/local/mcp"
    }
  }
}
```

```sh
npm run setup-auth
npm run check-auth
```

[Setup](./scripts/setup-auth.mjs) generates provider secrets, writes per-client Bearer headers into recognized settings with matching entries and restricts file permissions. It refuses to overwrite conflicting headers. If no client matches on a fresh install, configure the header manually as `Authorization: Bearer <value of localTokens.default>`. Local tokens grant administrative access. Keep them on the machine.

### 3. Publish only the remote route

1. Create a named Cloudflare Tunnel and route the dedicated hostname to it. Install `cloudflared` on `PATH` or in `bin/`. Keep the tunnel stopped while configuring access.
2. Run `npm run waf`. Review `cloudflared/waf-rules.json` and deploy the rules for your zone. The generator only previews changes. For API deployment, set `CLOUDFLARE_ZONE_ID` and a scoped `CLOUDFLARE_API_TOKEN` with Zone WAF Edit, then run `npm run waf -- --apply`.
3. Copy [the tunnel template](./docs/cloudflare-tunnel.example.yml) to `cloudflared/config.yml`. Set the tunnel UUID, credentials file, hostname and exact path for each enabled provider using its generated secret. Forward matching paths to `http://127.0.0.1:18766` and keep the final 404 rule. Protect the entire URL as a credential.
4. Start the bridge and tunnel with the command for your OS. These examples use a tunnel named `mcp-cloud-bridge`.

| Platform | Start both services |
|---|---|
| Windows | `pwsh -File ./deploy/windows/start-local.ps1 -TunnelName mcp-cloud-bridge` |
| Linux or macOS | `TUNNEL_NAME=mcp-cloud-bridge sh deploy/unix/start-local.sh` |

`npm start` runs the bridge alone. If you manage your own reverse proxy in trusted proxy mode, it must connect over loopback, preserve the configured host and overwrite `CF-Connecting-IP` with the verified client IP. `X-Forwarded-For` alone is insufficient.

### 4. Send a first task

1. Register `https://bridge.example.com/provider_a/<secret>/mcp` with the cloud runtime using your hostname and provider secret. Follow the [cloud agent instructions](./docs/cloud-agent-prompt.md) to subscribe to `local_task.created` and `local_task.cancelled`. The `local_task.control` event is optional.
2. Reconnect your local client. Call `bridge_subscriptions` and check for an active creation subscription for your provider.
3. Call `bridge_dispatch` with the arguments below. This example assumes a read-only caller and sends no workspace.

```json
{
  "caller_mode": "readonly",
  "prompt": "Reply with exactly BRIDGE_OK."
}
```

Pass the returned `task_id` and `wait_seconds: 60` to `bridge_result`. Repeat while pending. Look for `status: completed`, `policy_ok: true` and `BRIDGE_OK` in `raw_result`. Expect `verification_ok: null` because this task has no acceptance criteria. If delivery fails, check `bridge_status` and the subscription before retrying with `bridge_redeliver`.

## Upgrading to v1.2.1

1. Finish active work. Verify the old process by its executable, entry point, start time and ports before stopping it. The new scripts require an instance record to stop a live process. Back up `config.json`, `data/`, custom egress lists, certificates and tunnel settings with the services stopped.
2. Extract into a fresh directory. Carry over your settings and state, including any external database or retained workspace copies. Compare your configuration with the [example](./config.example.json). Keep existing provider names and secrets so routes and subscriptions still match. The new sample names are placeholders. An empty `allowedWorkspaceRoots` permits only tasks without workspaces.
3. Run `npm run check-auth`. Review any pending changes before using `npm run setup-auth`. Restart with your usual launcher and refresh both MCP tool lists. Update the [local delegation instructions](./skills/cloud-subagent-bridge/SKILL.md) and [remote worker prompt](./docs/cloud-agent-prompt.md).
4. Check for `bridge_dispatch_group` locally and `shared_publish`, `shared_read`, `shared_list` and `send_message` remotely. Verify active subscriptions before sending work. Existing unexpired creation and cancellation subscriptions remain usable.

## Delegating permissions

The local main agent sets the top-level `caller_mode` on every `bridge_dispatch`, `bridge_followup` and `bridge_dispatch_group` request. Choose it from the agent's **current** access. The bridge enforces the declaration and server configuration. It cannot inspect the caller's sandbox.

| Main agent access | `caller_mode` | Default for an allowed workspace |
|---|---|---|
| Read-only or unknown | `readonly` | Read files |
| Write access confined to the workspace | `write` | Read and edit files |
| Unrestricted, unsandboxed access | `full` | Read, edit and run commands if enabled by policy |

Honor narrower user instructions with `mode` on a task or group member. Setting `write_subdir` disables automatic shell access. Without `caller_mode` or an explicit grant, new tasks default to read-only and followups inherit prior permissions. Older clients can send the effective `mode` directly.

**Commands run with the bridge account's OS permissions.** A worktree or snapshot separates edits. It does not confine a process to that copy. Use only trusted workspaces and workers for command execution.

## Task groups and acceptance

### Dispatch and monitor a group

This `bridge_dispatch_group` example assumes an unrestricted main agent and an allowed Python project. Replace the path and test command to match your project. Only `build` can run commands. The read-only `audit` can run alongside it. Once both pass, `review` reads the notes they published.

```json
{
  "workspace": "/path/to/project",
  "caller_mode": "full",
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
    {"key": "audit", "mode": "readonly", "prompt": "Review the existing tests and publish gaps as cache/gaps."},
    {"key": "review", "mode": "readonly", "depends_on": ["build", "audit"], "prompt": "Compare cache/api with cache/gaps using shared_read."}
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

An empty `allowedWebhookHosts` blocks subscriptions and delivery. Each provider has its own route, secret, subscriptions and task scope. Rebuild and redeploy the WAF rules when CIDRs change, then restart the bridge. To rotate a secret, run `npm run rotate-secret -- --provider provider_a`. Check the synchronized tunnel route, restart both services, update the remote connector URL and subscribe again.

## MCP Tool Reference

### Local Control Plane (`127.0.0.1:18765/local/mcp`)

| Tool | Purpose |
|---|---|
| `bridge_dispatch` | Dispatch a task to a provider (`caller_mode`, optional `mode`, optional `workspace`, `write_subdir`, `attachments`, `model`, `reasoning_effort`, `session_id`) |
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
| `bridge_subscriptions` | Inspect active MCP Event subscriptions, expiration (`refresh_before`), and last delivery status |
| `bridge_redeliver` | Retry an admitted, unclaimed task once the prior delivery has finished |
| `bridge_audit_log` | Inspect workspace writes, executed commands, and blocked security events |

Control operations accept an optional `idempotency_key` for retries. If a cached tool list lacks the acknowledgement field, read `task_control` and media via `get_local_task` using the original `claim_id` or the issued `submit_token`. After processing, send a progress note starting with `ACK 8 ` followed by the status. Replace 8 with the returned `ack_through`.

### Remote agent tools (`127.0.0.1:18766/<provider>/<secret>/mcp`)

| Access | Events and tools |
|---|---|
| MCP Events | `events/list`, `events/subscribe`, `events/unsubscribe` |
| Task lifecycle | `get_local_task`, `get_task_control`, `update_task_progress`, `submit_task_result` |
| Group membership | `shared_publish`, `shared_read`, `shared_list`, `send_message` |
| Read | `workspace_list_files`, `workspace_read_file`, `workspace_read_files`, `workspace_tail`, `workspace_search`, `workspace_symbols`, `workspace_references`, `workspace_diagnostics`, `workspace_diff`, `workspace_read_media` |
| Write | `workspace_write_file`, `workspace_edit_file`, `workspace_apply_patch`, `workspace_delete_file`, `workspace_write_media` |
| Execute | `workspace_run_command`, `workspace_exec_start`, `workspace_exec_list`, `workspace_exec_poll`, `workspace_exec_read`, `workspace_exec_input`, `workspace_exec_stop` |

## Task claims and maintenance

- Claim once per task. Pass a fresh private random `claim_id` (16–128 letters, digits, underscores or hyphens) to `get_local_task` and reuse it on transport retries. After success, the task's `submit_token` also authorizes a reread. Send duplicate notifications to the same worker. Legacy callers can omit the key on initial claim. If the response is lost without a key, cancel and dispatch again locally.
- An admitted, unclaimed task expires 1800 seconds after delivery attempts finish. Inspect `claim_deadline`. Redelivery of an unclaimed task renews the deadline. Pausing suspends expiry and resuming renews it. The scheduler checks at intervals of up to 30 seconds and cancels overdue tasks to release capacity. Claimed or running tasks are exempt. Set `unclaimedTaskTimeoutSeconds` to 1–604800 or 0 to disable.
- Edits require UTF-8. Deletion requires a current write receipt, so old records or externally modified files cannot justify deletion. Redispatch changed path attachments after reviewing the new contents. For long lines use the search hit's `byteOffset` as `start_byte`, then follow `nextStartLine` and `nextStartByte`.
- Run `npm run history -- --days 90` to preview database usage and eligible counts. Back up first. Adding `--apply` deletes eligible history, audit events and stale subscriptions. Connected active or recent sessions, branches, groups and retained copies are protected. Purging is manual. Each in-memory IP table holds up to `security.maxTrackedIps` addresses (default 8192).

Use `attachments` on dispatch or followup to pass images, PDFs and audio. Default limits are 10 MiB per media file and 24 MiB per HTTP request body.

## Security and troubleshooting

Read [SECURITY.md](./SECURITY.md) for the threat model. Restrict the control port to trusted local clients. If you use a TUN or Fake-IP proxy, route `cloudflared` and `argotunnel.com` traffic directly. For an unexpected 404, check the hostname, provider egress and tunnel path without logging the secret.

## License

[MIT](./LICENSE)
