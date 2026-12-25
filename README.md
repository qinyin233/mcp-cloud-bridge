# dot-bridge-mcp · 1.5.3

**English** | [简体中文](./README.zh-CN.md) · [Install](#quick-start) · [Choose a model](#choose-a-model-and-reasoning-effort) · [Upgrade from v1.2.2](#upgrade-from-v122) · [Agent guide](#agent-guide) · [Local skill](./skills/dot-subagents/SKILL.md) · [Cloud subscription prompt](./docs/cloud-agent-prompt.md) · [Security](./SECURITY.md)

Delegate a task from local Codex or another MCP client to **ChatGPT Dot**. Dot uses a native subagent and returns its original reply, progress and verification evidence. The local service uses Node.js and SQLite with no third-party npm dependencies. The package is `dot-bridge-mcp`. The [GitHub repository](https://github.com/qinyin233/mcp-cloud-bridge) retains its original name.

| Where the conversation runs | Connection | What it can do |
|---|---|---|
| Local main agent | `http://127.0.0.1:18765/agy/mcp` with its own Bearer token | Check `dot_subscriptions`, create work with `dot_dispatch` and read `dot_result`. Dispatch returns the new `task_id`. |
| Cloud Dot | `https://bridge.example.com/dot/<bridgeSecret>/mcp` through a tunnel to port `18766` | Receive events, claim with `get_local_task`, work within the grant and call `submit_task_result`. |

**Codex says it needs a task ID or cannot find the dispatch tool?** Search all connected servers for `dot_dispatch`, including names with a server prefix. Seeing only `get_local_task`, `workspace_*` and `submit_task_result` indicates that only the worker tools have been discovered. [Connect the local dispatcher](#2-connect-local-codex) and reload Codex. No existing task ID or separate dispatch CLI is needed. Never add the local Bearer token to the public connector.

**[Version 1.5.3](https://github.com/qinyin233/mcp-cloud-bridge/releases/tag/v1.5.3)** updates the local skill to honor the model and effort you select. If you already use the 1.5.2 source, update any installed copy of the [skill](./skills/dot-subagents/SKILL.md) and review the [cloud instructions](./docs/cloud-agent-prompt.md). Keep your existing configuration and subscriptions.

## Upgrade from v1.2.2

**Use a fresh directory.** Version 1.2.2 used different routes, client registrations, provider settings and subscription identities. Its configuration and subscriptions are incompatible with this setup. Preserve the running directory, client settings and database. Do not extract over the old install or point the new process at its database. Finish or cancel active work and verify process shutdown before reusing ports. To test side by side, isolate both ports, client profile, database, tunnel and hostname. Check environment overrides such as `DOT_BRIDGE_CONFIG` and `DOT_BRIDGE_DB` first.

Follow the installation below to generate new credentials, review grants, configure fresh ingress and WAF rules and subscribe again. Refresh both tool lists. Verify the first task before retiring the old deployment and its credentials.

## How it works

```mermaid
flowchart LR
    Client["Local MCP client"] -->|"Bearer · 18765"| Bridge["Local bridge"]
    Bridge -->|"Signed HTTPS event"| Cloud["ChatGPT Dot"]
    Cloud -->|"Remote MCP over HTTPS"| Edge["WAF"]
    Edge -->|"Tunnel"| Proxy["cloudflared"]
    Proxy -->|"Provider route · 18766"| Bridge
    Bridge <--> State["SQLite and workspace tools"]
```

**Check provider support first.** Automatic wake-up requires a remote runtime that can subscribe to MCP Events (`2026-07-28`) and receive signed HTTPS callbacks. Remote tool access alone does not guarantee this. The tunnel connects out from your machine, but the remote MCP URL is publicly addressable. Keep both listeners on loopback and **never forward the local control port `18765`**.

## Quick start

### 1. Test a clean copy

Use **Node.js 22.22.1 or later**, npm and Git on Windows, Linux or macOS. On Windows install PowerShell 7 (`pwsh`). Run the commands from a new, private working directory. Check the reported package and version against this guide. There is no build or dependency install step.

Download `dot-bridge-mcp-1.5.3.zip` or `dot-bridge-mcp-1.5.3.tar.gz` from [GitHub Releases](https://github.com/qinyin233/mcp-cloud-bridge/releases/tag/v1.5.3). Compare the archive's SHA-256 digest with `SHA256SUMS.txt` and extract it. If you downloaded an archive, skip the `git clone` line and start with `cd`.

```sh
git clone --branch v1.5.3 https://github.com/qinyin233/mcp-cloud-bridge.git dot-bridge-mcp-1.5.3
cd dot-bridge-mcp-1.5.3
node --version
npm pkg get name version
npm test
```

For cloud use, you also need a dedicated hostname in a Cloudflare zone you manage, `cloudflared` and a Dot account with MCP Events, signed HTTPS callbacks and native subagents. Choose a [model and reasoning effort](#choose-a-model-and-reasoning-effort) available in your Dot runtime. A remote MCP connection alone does not establish event support.

### 2. Connect local Codex

Run these commands **on the machine running Codex**, from the bridge project, with the intended Codex profile. For a different local client, see [other clients](#other-local-clients).

```sh
npm run setup-codex
npm run check-codex
npm start
```

`setup-codex` initializes a missing `config.json` from [the template](./config.example.json), generates credentials and registers the local HTTP server with its own Authorization header in `CODEX_HOME/config.toml` (default `~/.codex/config.toml`). It reuses a matching unambiguous alias or creates `[mcp_servers.dot-bridge]`. It may tighten permissions on the entire settings file. Back up settings privately. For an isolated migration, set the profile and ports before setup. Keep `DOT_BRIDGE_CONFIG`, `DOT_BRIDGE_LOCAL_PORT` and other overrides consistent between commands and processes.

`check-codex` checks files only. Leave `npm start` running in the foreground. It starts the bridge alone. In a second terminal in the same directory with the same environment, run the live check.

```sh
npm run check-codex -- --live
```

Look for `dot-bridge-local OK`, `dot_dispatch` and `dot_subscriptions`. The probe initializes the loopback server and lists tools without creating a task or testing cloud delivery. Reconnect Codex or start a new session. Search for both tools. Then stop the foreground server with **Ctrl+C** before starting the managed pair in step 4.

| Symptom | Next check |
|---|---|
| Setup reports an ambiguous, disabled or conflicting entry | Check the active profile. Keep one enabled local registration with the correct URL. Resolve any existing header or tool filter deliberately. Rename a conflicting worker registration first. Keep the local token off the remote URL. |
| Configuration passes but the live probe fails | Verify the running instance, profile, local port and config file. Restart after changing credentials. Check for an older process on the port. |
| Live probe passes but the conversation only sees worker tools | Reload the client's MCP configuration, inspect any disabled tools or workspace restrictions and open a fresh conversation. A successful server check cannot reload an existing conversation. |
| No task wakes up | Check `dot_subscriptions` for the task's provider and channel, then inspect `dot_status`. Follow the [event guide](#routing-three-events) before retrying. |

The optional [dot-subagents skill](./skills/dot-subagents/SKILL.md) teaches the main agent how to use the tools. Copy its directory into the client's skills directory if desired. It cannot register an MCP connection by itself.

### Other local clients

For clients using `mcpServers`, merge the entry below into existing settings. Leave headers out for setup. VS Code uses `servers`. For a first install without Codex, the general setup command can also initialize `config.json`.

```json
{
  "mcpServers": {
    "dot-bridge": {
      "url": "http://127.0.0.1:18765/agy/mcp"
    }
  }
}
```

```sh
npm run setup-auth
npm run check-auth
```

[Setup](./scripts/setup-auth.mjs) processes recognized matching clients, generates individual Bearer headers and restricts settings permissions. Confirm the expected client appears in the check output. Missing entries are skipped. For a manually managed client use a **distinct** `localTokens` entry as `Authorization: Bearer <local token>` in the local client's protected HTTP settings. Restart the service and reconnect. Each token grants administrative access.

### 3. Prepare the public route with the tunnel stopped

Edit `config.json` privately. Keep `host` on loopback. Set `publicBaseUrl` to your dedicated HTTPS origin and `security.expectedPublicHost` to its hostname alone. Replace `bridge.example.com` everywhere below. Keep `allowedWorkspaceRoots: []` for the first task. Later add only the absolute paths of trusted projects. To disable writes and commands globally set **both** `allowWorkspaceWrite` and `allowCommandExec` to `false`. Restart after changes.

Install `cloudflared` on `PATH` for the following commands. Create a locally managed tunnel. If you already have a dedicated one, use its existing name and UUID and skip creation. Keep both services stopped while setting up access.

```sh
cloudflared tunnel login
cloudflared tunnel create dot-bridge
npm run waf
```

`npm run waf` **only generates** `cloudflared/waf-rules.json`. Inspect the provider ranges in [deploy/egress.json](./deploy/egress.json) and the generated hostname and paths. Deploy every expression as a **Block** rule before any Skip rules and verify the active rules. They cover **all paths on this hostname**. As an alternative, supply `CLOUDFLARE_ZONE_ID` and a zone-scoped `CLOUDFLARE_API_TOKEN` with Zone WAF Edit in a separate trusted shell, run `npm run waf -- --apply` and check the verification result. Remove those credentials from the service environment.

Copy [the tunnel template](./docs/cloudflare-tunnel.example.yml) without replacing an existing configuration file.

```sh
node -e "const fs=require('node:fs'); fs.copyFileSync('docs/cloudflare-tunnel.example.yml','cloudflared/config.yml',fs.constants.COPYFILE_EXCL)"
```

Edit `cloudflared/config.yml`. Replace the UUID, the absolute path of the credentials JSON from tunnel creation (forward slashes work on Windows), the hostname and `REPLACE_WITH_BRIDGE_SECRET` with the generated `config.json` field `bridgeSecret`. Keep the exact path anchors, `http://127.0.0.1:18766` and the final 404 rule. Treat the file and the full URL as credentials. Restrict file access to the service account. Never forward port `18765` or the entire hostname to Node.

Validate the file, then route your dedicated hostname after replacing the example in the second command. Skip DNS creation if the hostname already points to this tunnel.

```sh
cloudflared tunnel --config cloudflared/config.yml ingress validate
cloudflared tunnel route dns dot-bridge bridge.example.com
```

### 4. Start and check the services

Run the start and status commands for your OS in order. The launchers use the `dot-bridge` tunnel by default. Change `-TunnelName` or `TUNNEL_NAME` if necessary. Without `cloudflared/config.yml` the bridge can run locally but Dot cannot call it through this tunnel.

| Action | Windows PowerShell | Linux or macOS |
|---|---|---|
| Start | `pwsh -File ./deploy/windows/start-local.ps1 -TunnelName dot-bridge` | `TUNNEL_NAME=dot-bridge sh deploy/unix/start-local.sh` |
| Status | `pwsh -File ./deploy/windows/status-local.ps1` | `sh deploy/unix/status-local.sh` |
| Stop | `pwsh -File ./deploy/windows/stop-local.ps1` | `sh deploy/unix/stop-local.sh` |

Check both processes. For Codex repeat `npm run check-codex -- --live`. A local check alone cannot prove cloud access. Public requests from an unapproved IP may receive 404 by design.

### 5. Bind Dot and send a first task

1. In cloud Dot register a remote MCP connector named `dot-bridge`. Enter `https://bridge.example.com/dot/<bridgeSecret>/mcp` using your own hostname and secret, with no angle brackets. Enter the URL only in the connector's private settings. The local Bearer header stays on the local client.
2. Refresh Dot's tools and paste the [complete subscription instructions](./docs/cloud-agent-prompt.md) into **cloud Dot**. Subscribe to `local_task.created`, `local_task.control` and `local_task.cancelled` with no channel filters. Confirm the claim tool has `claim_id` and `submit_token`.
3. In the **local** conversation call `dot_subscriptions` with `{"provider":"dot"}`. Look for one active match per event under `coverage.events`. Resolve missing or overlapping routes before relying on them. Then call `dot_dispatch` using the following arguments for a read-only caller with no workspace.

```json
{
  "provider": "dot",
  "caller_mode": "readonly",
  "mode": "readonly",
  "prompt": "Reply with exactly DOT_OK."
}
```

Pass the returned `task_id` and `wait_seconds: 60` to `dot_result`. Repeat while pending. Check `status: completed`, `policy_ok: true`, the actual model and effort, `submitted_by` and the exact `DOT_OK` reply in `raw_result`. Expect `verification_ok: null` without acceptance criteria. This tests creation and submission. Verify live control and cancellation separately with a disposable task.

## Choose a model and reasoning effort

For a request like “use 6.2 Sol at max”, pass both fields directly to `dot_dispatch`. A model name in the prompt alone does not set the execution contract. This example assumes a local agent with full permissions delegating a read-only task without a workspace.

```json
{
  "caller_mode": "full",
  "mode": "readonly",
  "model": "gpt-6.2-sol",
  "reasoning_effort": "max",
  "prompt": "Calculate 79 × 83 + 17."
}
```

| Call | How the bridge selects each field |
|---|---|
| `dot_dispatch` | Explicit values override the configured defaults. The shipped Dot defaults are `gpt-6.2-astra` and `max`. |
| `dot_dispatch_group` | Set group defaults at the top level. Each member can override `model`, `reasoning_effort` or both. |
| `dot_followup` | Omitted fields inherit the parent task’s settings. Use `continuation_mode="fresh"` to switch workers when needed. If `require_reuse` conflicts with the new settings, report failure. |

Check `required_model` and `required_effort` in the dispatch response. The worker must follow `execution_contract.required_model` and `execution_contract.required_reasoning_effort` or report failure. Compare `actual_model` and `actual_effort` in `dot_result` with the request. A task can be `completed` with `policy_ok=false`. Read `policy_warning` before accepting the result. A match verifies consistency with the worker’s report. It cannot independently prove which model the platform ran.

## Agent guide

The local agent dispatches work, guides it and checks the result. The cloud worker claims, runs and submits it. Check whether a turn is still active before creating another. Set top-level `caller_mode` from the local agent's current permissions on each dispatch, group and followup.

**Asked to delegate?** Search all connected tools for `dot_dispatch`, including server-prefixed names. It creates the `task_id`. If you find only `get_local_task`, `workspace_*` and `submit_task_result`, you have the cloud worker tools. [Connect the local client](#2-connect-local-codex) before dispatching. Keep dispatch privileges off the public route. Never switch to a direct commit, push or release without authorization.

| Situation | Local agent | Cloud worker |
|---|---|---|
| New work or dependent tasks | Use `dot_dispatch` or `dot_dispatch_group`. Save task and group IDs. | Start only admitted tasks you successfully claim. Different sessions can run in parallel. |
| Change requirements or add context mid-turn | Use `dot_steer` for new requirements or `dot_message` for text and attachments. | Read and acknowledge the update on the same worker with the current ID and token. |
| Suspend or resume | Use `dot_pause` with optional `stop_running: true`, then `dot_resume`. | Save progress and poll while paused. Check which commands need restarting after resume. |
| Share findings or alert a peer | Use `dot_shared_publish` for a record or `dot_send_message` for a specific member. | Publishing sends no wake-up. A direct message can wake a claimed or running member. Other recipients read it at claim. |
| Wait or verify | Use `dot_result` for one task. For groups, use `dot_wait_any` or `dot_wait_all`, then fetch individual results. | Wait for or stop outstanding commands. On `repair: true`, fix, retest and resubmit in the same turn. |
| Continue a finished turn | Use `dot_followup` with a parent task or session. | Follow `continuation` to reuse or replace the worker. Even a reused worker must switch to the new task ID, token and permissions. |
| Terminate work | Use `dot_cancel` or `dot_group_cancel`. | Interrupt only a worker still assigned to the cancelled task. A matching name alone is insufficient. |

### Routing three events

On the cloud side, discover events via `events/list`. Use a separate `events/subscribe` call per event for the same provider and `channel` filter. Omitting the channel matches all channels. Avoid overlapping subscriptions. Renew each before its `refreshBefore`.

Before dispatch, call `dot_subscriptions` for the intended `provider` and `channel`. Omitting both checks the default provider for a task without a channel. Read the effective count for each event in `coverage.events` and follow `coverage.guidance`. The global `active_count` can include unrelated subscriptions. On versions without `coverage`, check `principal`, `event_name`, `arguments.channel`, `active` and `refresh_before` on each entry in `subscriptions`. Zero matches means no wake-up for that event. Multiple matches can duplicate notifications.

- **`local_task.created`** wakes a new task or turn. Deduplicate by provider and `task_id`. Save a private random `claim_id` before claiming and reuse it on network retries. Route duplicates to the existing worker. If the creation subscription is missing, restore it and check `dot_status`. Use `dot_redeliver` only for an admitted, unclaimed task once delivery has finished. It retries creation only.
- **`local_task.control`** prompts the existing worker to fetch updates. If it arrives before creation, read updates at claim. Even when notifications are missing or delayed, poll `get_task_control` at milestones, before writes and before submission. Follow the returned `paused` state and ordered messages. Pause and resume notifications can arrive out of order.
- **`local_task.cancelled`** asks the cloud to stop the matching turn. Remember closed task IDs and ignore late notifications. Cancellation before admission, dependency failure and claim expiry can pass without a callback. Check the local status and result. There is no separate completion event.

**Claim retries.** Start with `get_local_task(task_id, claim_id)` and reuse the same private key on retries. Once claimed, an active task also accepts `get_local_task(task_id, submit_token)` for rereads. Never send both credentials together. Older clients can still claim once with only the task ID.

During a test run the local agent pauses work, adds an attachment and resumes. Even if the resume notification arrives first, wake only the original worker. Call `get_task_control(task_id, submit_token)` and process its top-level `messages` and attached media in order. Other tools can return the same fields under `task_control`. After processing a page, pass its non-null `ack_through` as `ack_control_id` on the next poll or `update_task_progress`. Continue while `more` is true. Never substitute the notification's `control_id` or `latest_id`. The local agent checks `acknowledged` in `dot_progress`. Webhook delivery alone does not confirm processing.

### When can I reuse a cancelled task’s workspace?

`status: cancelled` means the bridge revoked the worker’s access at `cancellation.revoked_at`. A command already running on the host may still be exiting. Check `cancellation.stop_state` in the cancellation response or call `dot_status`. For a group, check each member.

| `stop_state` | What to do |
|---|---|
| `no_commands` | No tracked commands were running. Review any files the task already changed. |
| `stopping` | Wait and check again. A wait call can return as soon as access is revoked. |
| `stopped` | The tracked commands closed and the process tree termination requests succeeded. See `commands_stopped_at` for the confirmation time. |
| `unconfirmed` | Check again and verify local processes before reusing the workspace. A late confirmation can still arrive. |

The bridge reports `unconfirmed` if shutdown takes longer than five seconds or confirmation is unavailable, including for older records. `commands_targeted` and the legacy `killed_processes` count commands targeted for termination. Verify cloud interruption separately.

## Delegating permissions

The local main agent sets the top-level `caller_mode` on every `dot_dispatch`, `dot_followup` and `dot_dispatch_group` request. Choose it from the agent's **current** access. The bridge enforces the declaration and server configuration. It cannot inspect the caller's sandbox.

| Main agent access | `caller_mode` | Default for an allowed workspace |
|---|---|---|
| Read-only or unknown | `readonly` | Read files |
| Write access confined to the workspace | `write` | Read and edit files |
| Unrestricted, unsandboxed access | `full` | Read, edit and run commands if enabled by policy |

Honor narrower user instructions with `mode` on a task or group member. Setting `write_subdir` disables automatic shell access. Without `caller_mode` or an explicit grant, new tasks default to read-only and followups inherit prior permissions. Older clients can send the effective `mode` directly.

**Commands run with the bridge account's OS permissions.** A worktree or snapshot separates edits. It does not confine a process to that copy. Use only trusted workspaces and workers for command execution.

## Task groups and acceptance

### Dispatch and monitor a group

This `dot_dispatch_group` example assumes an unrestricted main agent and an allowed Python project. Replace the path and test command to match your project. Only `build` can run commands. The read-only `audit` can run alongside it. Once both pass, `review` reads the notes they published.

```json
{
  "workspace": "<absolute path to authorized project>",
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
- `maxConcurrentTasks` defaults to 6 per provider. For an optional provider use `providers.claude.maxConcurrentTasks` or `providers.grok.maxConcurrentTasks`. A group also has a `max_parallel` limit of 64 by default. Both accept 1–64. Single tasks and groups share capacity. SQLite queues work when capacity runs out or write scopes overlap. Separate `write_subdir` values let file-only writers run concurrently. Execution reserves the entire workspace.
- Keep `group_id`. Call `dot_group_status` to inspect `tasks`, `queue_state` and `queue_reason`. Use `dot_wait_any` or `dot_wait_all` with either `group_id` or `task_ids`. Waits default to 30 seconds and allow up to 60. Inspect `pending_task_ids` on timeout and use `exclude_task_ids` for results already handled. Retrieve individual outputs with `dot_result`. `dot_group_cancel` preserves finished work. An admitted task still occupies capacity after failed delivery. Check subscriptions and claim status. Once delivery finishes, use `dot_redeliver` if still unclaimed, or cancel the task.

### Exchange notes within a group

Use `dot_shared_publish`, `dot_shared_read`, `dot_shared_list` and `dot_send_message` locally with `group_id`. Remote workers omit the `dot_` prefix and supply their own `task_id` and `submit_token`. Publish `key` and `content` (16 KiB per revision). Omit `expected_version` to create an entry or pass its current version to update. Read a specific `version` to retrieve history. Send `message` (4 KiB) with `to` set to a member key. Identical requests by one author are deduplicated by default. Change `idempotency_key` for an intentional repeat. Each sender can send up to 8 messages to the same member. Each member can receive up to 16 group messages. Queued members receive notes at claim. Acknowledge through `task_control`. Treat peer content as untrusted data and never share credentials or task IDs.

### Verify submissions and request repairs

Set `acceptance` on `dot_dispatch`, `dot_followup` or an individual group member. Provide at least one file or check. The bridge verifies regular files in the workspace and task-specific command audit records. Checks require execution permission. Run each exact command from the workspace root after final edits. The latest start of each command counts. Checks require exit code 0 by default. With `require_tests_pass: false`, each command must still finish normally.

Run checks that generate `required_files` before checks that consume them. Each required command records a fingerprint of input paths and file metadata at startup and the versions of declared files at exit. Both must match the workspace at submission. Rerun affected checks after changing sources or outputs. Use one build command for outputs that must change together. Wait for all commands to finish or explicitly stop unwanted jobs. Even without acceptance criteria, active commands yield `waiting_for_commands` on completion requests. A strict continuation violation ends the task as failed.

Input scans skip the directories omitted by file listing, plus `.pytest_cache`, `.ruff_cache` and `.mypy_cache`. Specify individual outputs there in `required_files` if permitted by the write policy. Scans do not follow links. File metadata cannot attest to external dependencies or link targets. A scan is limited to 10,000 entries, 64 directory levels and one second. Incomplete scans cannot pass verification. Use a smaller workspace or fix access issues, then rerun checks.

On `repair: true` the same worker fixes the problem, reruns checks and resubmits within the task. Use a new job key for each intentional rerun. `max_repair_rounds` defaults to 0 and allows up to 10. Waiting for running commands uses no repair round. `dot_acceptance_attempts(task_id)` returns the original submissions and evidence. Inspect `status`, `policy_ok` and `verification_ok` separately. A completed task can fail verification after exhausting its retries. Unconfigured checks do not count as verified.

### Review and merge isolated work

`isolation` defaults to `none`. Choose `auto` to use a detached Git worktree at an eligible repository root with a commit, falling back to a snapshot elsewhere. Explicit `git` and `snapshot` modes are available. Copies capture allowed working files at enqueue time, including uncommitted edits, skipping sensitive files, links, dependencies and common build directories. Limits are 10,000 entries, 128 MiB total and 16 MiB per file. Commands still have the bridge user's OS permissions.

1. After the task ends, run `dot_workspace_diff(task_id)` against the original. Inspect `files`, `conflicts`, preview truncation and `skipped`. A review supports up to 500 changed files.
2. Apply authorized, reviewed changes with `dot_workspace_merge` using `task_id`, the latest `review_id` and optional `paths`. Deletions require explicit paths and `allow_deletions: true`. Review again after any change. Merging updates working files without creating a Git commit.
3. Run integration checks in the original directory. Get a fresh diff, then remove the copy with `dot_workspace_cleanup(task_id, review_id)`. If unmerged or skipped files remain, inspect them and preserve any needed work before explicitly opting into `discard_changes: true`.

## Active tasks, sessions and workspace tools

| Capability | How to use it | Limits |
|---|---|---|
| Guide a running task | Send revised instructions with `dot_steer` or add text and media with `dot_message`. Track acknowledgements via `dot_progress`. | `dot_pause` blocks new workspace reads, edits, job launches and submission. Existing commands continue unless `stop_running: true`. `dot_resume` cannot restart stopped commands. |
| Continue or branch | Use `dot_followup` with `prefer_reuse` (default), `require_reuse` or `fresh`. Choosing an older parent starts a new session with a fresh worker. | Strict reuse requires the recorded name and a positive reuse report. Branches reject strict reuse. The checkpoint can carry `handoff` notes, attachment metadata and up to five recent ancestor turns. Files stay at their current versions. Reattach media as needed. |
| Run background jobs | Call `workspace_exec_start` with a stable `idempotency_key` and identical arguments on retry. Poll by `job_id` and read stdout and stderr with separate cursors. | Jobs and retry keys last only within the task and bridge process. Output buffers are bounded. Input uses a pipe without a PTY. |
| Review and edit multiple files | Read up to 16 ranges with `workspace_read_files`. Preview edits with `workspace_diff`, then pass the same edits and `expected_sha256` values to `workspace_apply_patch`. | Symbol and reference lookup is lexical. Diagnostics check JSON and conflict markers only. Writes detect stale versions and attempt rollback on failure. A crash can leave partial changes. |

Follow the [remote agent instructions](./docs/cloud-agent-prompt.md). Process and acknowledge steering before edits or new commands. Clear all pending controls before submission.

## Dot and optional providers

Dot is always configured through `bridgeSecret` and is the default provider. The subscription principal for Dot is `dot-path-secret`. `providers.claude` and `providers.grok` are disabled on setup. Their route support does not establish compatibility with a particular cloud product. Confirm MCP Events, callback verification and the native execution contract before enabling either.

For an optional provider, retain its own generated secret, set its `enabled` flag, verify the corresponding ranges in `deploy/egress.json` and explicitly set `security.allowedWebhookHosts` for that provider. Empty lists block callbacks. Add a separate exact `/<provider>/<secret>/mcp` ingress path, regenerate and publish the WAF rules, restart and subscribe for that provider. Use `provider` on local dispatch. Keep grants, routes and credentials separate.

For rotation, stop both processes and run `npm run rotate-secret` for Dot or `npm run rotate-secret -- --provider claude` or `npm run rotate-secret -- --provider grok`. Verify the updated exact path in the private tunnel file before restarting. Update the affected connector URL, refresh its tools and verify or renew subscriptions. Recheck its event coverage and send a new smoke task.

Review outbound ranges regularly. `pwsh -File ./deploy/windows/refresh-egress.ps1` refreshes Dot and Grok ranges. Review Claude ranges separately. After changes, review and republish WAF rules and restart the service.

## MCP Tool Reference

### Local Control Plane (`127.0.0.1:18765/agy/mcp`)

| Tool | Purpose |
|---|---|
| `dot_dispatch` | Dispatch a task to a provider (`caller_mode`, optional `mode`, optional `workspace`, `write_subdir`, `attachments`, `model`, `reasoning_effort`, `session_id`) |
| `dot_dispatch_group`, `dot_group_status`, `dot_group_cancel` | Dispatch and manage a dependency graph for one provider |
| `dot_wait_any`, `dot_wait_all` | Wait for one or all selected tasks to finish |
| `dot_shared_publish`, `dot_shared_read`, `dot_shared_list`, `dot_send_message` | Share versioned notes or contact a group member |
| `dot_workspace_diff`, `dot_workspace_merge`, `dot_workspace_cleanup` | Review, merge or remove an isolated workspace |
| `dot_acceptance_attempts` | Fetch submission history and verification evidence |
| `dot_followup` | Continue the latest turn or branch from an earlier `parent_task_id` with a checkpoint |
| `dot_steer`, `dot_message` | Change direction or supplement an active turn without dispatching another task |
| `dot_pause`, `dot_resume` | Pause and restore workspace access with unchanged permissions. Monitoring and stopping jobs remain available |
| `dot_progress` | Read the timeline. Pass `next_id` as the next `after_id` and optionally wait up to 30 seconds |
| `dot_cancel` | Revoke access, request local command shutdown and attempt a `local_task.cancelled` notification. Check `cancellation.stop_state`. |
| `dot_status` | Inspect task state, progress heartbeat, webhook deliveries, writes, and commands |
| `dot_result` | Long-poll (`wait_seconds` up to 60s) and fetch verbatim `raw_result` + write/command audit trail |
| `dot_list_tasks` | List recent tasks filtered by status/limit |
| `dot_subscriptions` | Check `coverage.events` for a provider and channel, subscription expiry (`refresh_before`) and last delivery status |
| `dot_redeliver` | Retry an admitted, unclaimed task once the prior delivery has finished |
| `dot_audit_log` | Inspect workspace writes, executed commands, and blocked security events |

For control retries, repeat the same `idempotency_key` and request. If `ack_control_id` is missing, process the messages and media first, then send an `update_task_progress` note starting with `ACK 8 ` followed by your status. Replace 8 with the processed `ack_through`. If `get_task_control` is also missing, reread `get_local_task` with the original `claim_id` or issued `submit_token`. Refresh the cloud tool list if neither field is available.

### Remote agent tools (`127.0.0.1:18766/dot/<bridgeSecret>/mcp`)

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

Read [SECURITY.md](./SECURITY.md) for the threat model. Restrict the control port to trusted local clients. If you use a TUN or Fake-IP proxy, route the tunnel process and its DNS lookups directly. For an unexpected 404, check the hostname, provider egress and tunnel path without logging the secret.

## License

[MIT](./LICENSE)
