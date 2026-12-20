---
name: cloud-subagent-bridge
description: Delegate deep reasoning, codebase audits, multimodal analysis, or autonomous engineering/testing tasks to a remote cloud AI agent via the local mcp-cloud-bridge MCP server and retrieve its verbatim output.
---

# Using Remote Cloud Agents (`mcp-cloud-bridge`)

Use this workflow whenever a local task benefits from delegating to a configured remote cloud AI agent (or multi-provider cloud workers) via `mcp-cloud-bridge`.

## Prerequisites
- The local `mcp-cloud-bridge` service must be running (`127.0.0.1:18765/local/mcp` for local clients; `127.0.0.1:18766/<provider>/<secret>/mcp` exposed only through your tunnel/reverse proxy).
- Call `bridge_subscriptions` if you are unsure whether the target provider currently has an active, non-expired `local_task.created` subscription.

## Least-Privilege Capability Presets (`mode`)
Autonomously choose the workspace permission tier from task intent using least privilege:

| Task Type | `mode` Preset | Equivalent Flags | When to Use |
|---|---|---|---|
| **Research / Audit / Review** | `"readonly"` (default) | `allow_write: false, allow_exec: false` | Codebase exploration, root-cause diagnosis, PR/architecture review, multimodal inspection, pure Q&A. |
| **Scoped Authoring** | `"write"` | `allow_write: true, allow_exec: false` | Writing docs, reports, patches, or scripts without executing shell commands. Set `write_subdir` to confine writes. |
| **Full Engineering / Build / Test** | `"full"` | `allow_write: true, allow_exec: true` | Greenfield project creation, dependency setup, implementing features/fixes, and running tests/builds via `workspace_run_command`. |

- Explicit `allow_write` and `allow_exec` override `mode`.
- **Concurrent writes**: When running multiple writable remote tasks against the same workspace in parallel, always assign each task a distinct `write_subdir` (e.g., `"out/worker-1"`, `"out/worker-2"`).
- **Safety boundary**: Grant `mode: "full"` (`allow_exec: true`) only on trusted workspaces—keep untrusted third-party repositories in `"readonly"` mode to mitigate indirect prompt injection.

## Two-Layer Session Continuation (`bridge_followup`)
- Every `bridge_dispatch` belongs to a `session_id`. Turns within the **same `session_id` are serialized**; **different `session_id`s run in parallel**.
- Call `bridge_followup(parent_task_id=..., prompt=...)` (or `session_id=...`) to continue prior work:
  - **Layer 1 (Native Worker Reuse)**: Reuses the recorded remote worker handle (`subagent_name`) with a fresh `task_id` and `submit_token` (never overwrites prior results).
  - **Layer 2 (Checkpoint Fallback)**: Under default `continuation_mode: "prefer_reuse"`, if the remote worker handle has expired, the bridge supplies a token-free SQLite checkpoint so a fresh worker can resume seamlessly (`reused_subagent: false`).
  - Use `continuation_mode: "require_reuse"` only when failing is preferable to switching remote sessions.

## Multimodal Transfer & Cancellation
- **Multimodal**: Pass `attachments` on `bridge_dispatch` / `bridge_followup` (workspace relative paths or base64 objects); remote agents can also call `workspace_read_media` / `workspace_write_media` (up to 10 MiB per file).
- **Cancellation**: Call `bridge_cancel(task_id, reason)` to atomically revoke task permissions, terminate any running local child process tree, and emit a signed `local_task.cancelled` event.

## Dispatch & Retrieval Flow
1. Call `bridge_dispatch` (with `provider` if non-default, `prompt`, optional `workspace`, `mode`, `model`/`reasoning_effort`, and `wait_seconds: 0` or `15`).
2. Long-poll `bridge_result(task_id, wait_seconds: 60)` until `status` is `"completed"`, `"failed"`, or `"cancelled"`.
3. Inspect `policy_ok`, `policy_warning`, `reused_subagent`, `workspace_writes`, and `workspace_commands`, and surface any warnings transparently.
