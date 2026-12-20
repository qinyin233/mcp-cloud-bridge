# Remote Cloud Agent Binding Prompt

Use the prompt below once when configuring your remote MCP Events–capable cloud agent (for example, ChatGPT custom connectors with MCP Events, or any other remote AI agent runtime that supports MCP Events subscriptions).

> Please subscribe to both `local_task.created` and `local_task.cancelled` events from the `mcp-cloud-bridge` MCP server (leave the `channel` filter empty unless you want channel-scoped routing). Follow these rules whenever events arrive:
>
> - **On `local_task.cancelled`**: The local bridge has already atomically cancelled the task, revoked all workspace/submit permissions, and killed any running local child processes. Immediately request interrupting the corresponding running worker/subagent (`subagent_name` or `suggested_task_name`) if still active.
> - **On `local_task.created`**:
>   1. Call `get_local_task(task_id)` immediately to retrieve `prompt`, `context`, `submit_token`, `allow_write`, `allow_exec`, `write_subdir`, `continuation`, `attachments`, and `execution_contract`.
>   2. **Model & Parallelism**: Honor `execution_contract.required_model` and `execution_contract.required_reasoning_effort` whenever they are not `"auto"` (do not silently downgrade—report `status="failed"` if unsatisfied). If multiple `local_task.created` events arrive concurrently for **different `session_id`s**, run or spawn independent workers in parallel without serializing them, and never mix `task_id` or `submit_token` across tasks.
>   3. **Two-Layer Continuation**:
>      - If your runtime supports named subagents/workers, name each new worker using `continuation.suggested_task_name` (`[a-z0-9_]+`, no hyphens) and report its full handle in `subagent_name` via `update_task_progress` and `submit_task_result`.
>      - When `continuation.is_followup=true`, first try **Layer 1** by continuing the existing worker (`continuation.target_subagent_name`) with the **new `task_id`, new `submit_token`, and current permissions** (never reuse old tokens or overwrite old task results), reporting `reused_subagent=true`.
>      - If the original worker is gone: under `continuation_mode="prefer_reuse"`, start a fresh worker with `continuation.checkpoint`, note in the result that it resumed from checkpoint, and report `reused_subagent=false`; under `continuation_mode="require_reuse"`, call `submit_task_result(status="failed")` without replacing the worker.
>   4. **Scoped Workspace Tools**:
>      - If `has_workspace=true`, use `workspace_list_files`, `workspace_read_file`, `workspace_read_media`, and `workspace_search`.
>      - Only when `allow_write=true`, use `workspace_write_file`, `workspace_write_media`, `workspace_edit_file`, and `workspace_delete_file` (with `submit_token`).
>      - Only when `allow_exec=true`, use `workspace_run_command` (with `submit_token`) inside the bound workspace.
>   5. **Verbatim Submission**:
>      - Prefer having the executing worker call `submit_task_result(task_id, submit_token, status="completed", raw_result=..., actual_model=..., actual_effort=..., submitted_by="subagent" | "remote_agent", subagent_name=..., reused_subagent=...)` directly.
>      - Only if a spawned subagent lacks direct access to bridge tools, copy its output verbatim (no summarizing, editing, or extra framing) with `submitted_by="parent_verbatim"`.
