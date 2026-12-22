import { remoteSharingTools, runSharingTool, sharingSummary } from './sharing.mjs';
import { beginAcceptanceCheck, acceptanceInfo } from './acceptance.mjs';
import { dependencies } from './scheduler.mjs';
import { submit } from './submission.mjs';
import { continuationPlan, HANDOFF_SCHEMA } from './continuation.mjs';
import { controlEvent, controlTool, includeControls, controlGate, recordProgress, appendEvent, pollControl, controlInstruction } from './control.mjs';
import { jobTools, runJobTool } from './jobs.mjs';
import { explorationTools, explorationAccess, runExploration } from './exploration.mjs';
import { writeReceipt } from './workspace-version.mjs';
import { timingSafeEqualStr } from './db.mjs';
import { principalFor } from './identity.mjs';
import { detectCommandShell, runWorkspaceCommand } from './exec.mjs';
import {
  deriveSubscriptionId,
  getAllowedWebhookHosts,
  verifyWebhookChallenge,
} from './webhooks.mjs';
import {
  mediaToMcpContentBlock,
  workspaceDeleteFile,
  workspaceEditFile,
  workspaceListFiles,
  workspaceReadFile,
  workspaceReadMedia,
  workspaceSearch,
  workspaceWriteFile,
  workspaceWriteMedia,
} from './workspace.mjs';

import { remoteVersions as SUPPORTED_VERSIONS, version } from './protocol.mjs';

const EVENT_DEFINITIONS = [
  controlEvent,
  {
    name: 'local_task.created',
    description:
      'Emitted whenever a local Agent dispatches a new task (or follow-up turn) for a remote cloud agent or subagent to execute.',
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: {
        channel: {
          type: 'string',
          description: 'Optional channel filter. Omit or leave empty to receive all local tasks.',
        },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        session_id: { type: 'string' },
        parent_task_id: { type: 'string' },
        suggested_task_name: { type: 'string' },
        target_subagent_name: { type: 'string' },
        continuation_mode: { type: 'string' },
        channel: { type: 'string' },
        has_workspace: { type: 'boolean' },
        has_attachments: { type: 'boolean' },
        allow_write: { type: 'boolean' },
        allow_exec: { type: 'boolean' },
        write_subdir: { type: 'string' },
        required_model: { type: 'string' },
        required_effort: { type: 'string' },
        created_at: { type: 'string' },
        dispatch_hint: { type: 'string' },
      },
      required: ['task_id', 'has_workspace', 'allow_write', 'required_model', 'required_effort', 'created_at'],
    },
  },
  {
    name: 'local_task.cancelled',
    description:
      'Emitted immediately after the local bridge atomically cancels a task, cuts off workspace access, and terminates local child processes—allowing the remote orchestrator to request interrupting any running worker or subagent.',
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: {
        channel: {
          type: 'string',
          description: 'Optional channel filter. Omit or leave empty to receive all cancellation events.',
        },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        session_id: { type: 'string' },
        subagent_name: { type: 'string' },
        suggested_task_name: { type: 'string' },
        channel: { type: 'string' },
        reason: { type: 'string' },
        killed_local_processes: { type: 'integer' },
        cancelled_at: { type: 'string' },
        cancel_hint: { type: 'string' },
      },
      required: ['task_id', 'cancelled_at'],
    },
  },
];

const SUPPORTED_EVENT_NAMES = new Set(EVENT_DEFINITIONS.map((e) => e.name));

export { deriveSuggestedTaskName } from './continuation.mjs';
const jobNames = new Set(jobTools.map(t => t.name));

const REMOTE_TOOLS = [
  controlTool, ...jobTools, ...explorationTools, ...remoteSharingTools,
  {
    name: 'get_local_task',
    description:
      'Claim and fetch the full prompt, optional context, submit_token, and execution_contract for a local_task.created event. Call this first when woken up by local_task.created.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID received in the local_task.created webhook payload.' },
        claim_id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{16,128}$',
          description: 'Generate a private random key per worker before claiming. Reuse it only to recover the same claim.' },
        submit_token: { type: 'string', description: 'For re-reading an existing claim instead of using claim_id.' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_task_progress',
    description:
      'Optional progress heartbeat to report that a remote agent or subagent is actively working on this task.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        submit_token: { type: 'string', description: 'submit_token returned by get_local_task.' },
        note: { type: 'string', description: 'Short status update (e.g., "Worker started; running tests").' },
        handoff: HANDOFF_SCHEMA,
        ack_control_id: { type:'integer', minimum:1 },
        actual_model: { type: 'string' },
        actual_effort: { type: 'string' },
        subagent_name: {
          type: 'string',
          description: 'Optional remote subagent/session handle spawned or reused for this task so subsequent bridge_followup turns can locate it.',
        },
      },
      required: ['task_id', 'submit_token', 'note'],
      additionalProperties: false,
    },
  },
  {
    name: 'submit_task_result',
    description:
      'Submit the final output back to the local agent. Write-once on completion: once completed, subsequent overwrites are rejected to preserve verbatim output.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        handoff: HANDOFF_SCHEMA,
        task_id: { type: 'string' },
        submit_token: { type: 'string', description: 'submit_token returned by get_local_task.' },
        status: {
          type: 'string',
          enum: ['completed', 'failed'],
          description: 'Use "failed" if the requested model/effort or task execution could not be satisfied; never silently downgrade.',
        },
        raw_result: {
          type: 'string',
          description: 'Verbatim, unmodified final output (required when status="completed").',
        },
        actual_model: {
          type: 'string',
          description: 'Actual model used by the remote agent or subagent (required if a specific required_model was requested).',
        },
        actual_effort: {
          type: 'string',
          description: 'Actual reasoning effort used (required if a specific required_reasoning_effort was requested).',
        },
        submitted_by: {
          type: 'string',
          enum: ['subagent', 'remote_agent', 'parent_verbatim'],
          description: 'Use "subagent" when a spawned subagent submits directly, "remote_agent" when the primary remote agent executes and submits directly, or "parent_verbatim" when an orchestrator forwards a subagent output verbatim.',
        },
        subagent_name: {
          type: 'string',
          description: 'Optional remote subagent/session handle that produced this result (saved to enable Layer-1 session reuse on follow-ups).',
        },
        reused_subagent: {
          type: 'boolean',
          description: 'For follow-up tasks: true if the original remote session/subagent continued the session, false if a fresh worker resumed from checkpoint.',
        },
        error: {
          type: 'string',
          description: 'Error details when status="failed".',
        },
      },
      required: ['task_id', 'submit_token', 'status', 'submitted_by'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_list_files',
    description:
      'Read-only: list files and directories inside the workspace explicitly bound to task_id. Automatically excludes .git, node_modules, virtualenvs, and secret files.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        rel_dir: { type: 'string', description: 'Relative subdirectory inside workspace (default ".").' },
        max_depth: { type: 'integer', minimum: 1, maximum: 8, description: 'Directory recursion depth (default 3).' },
        max_entries: { type: 'integer', minimum: 1, maximum: 1000, description: 'Max entries returned (default 1000).' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_read_file',
    description:
      'Read-only: read a text file (with 1-based line numbers) inside the workspace explicitly bound to task_id. Blocks path traversal, symlinks outside workspace, binary files, and sensitive credential files.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        rel_path: { type: 'string', description: 'Relative file path inside workspace.' },
        start_line: { type: 'integer', minimum: 1, description: '1-based start line (default 1).' },
        start_byte: { type: 'integer', minimum: 0, description: 'Zero-based UTF-8 byte offset on start_line. Use nextStartByte with nextStartLine, or byteOffset from search.' },
        end_line: { type: 'integer', minimum: 1, description: '1-based end line (inclusive, capped at 1500 lines per call).' },
      },
      required: ['task_id', 'rel_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_search',
    description:
      'Read-only: search text or regex across source files inside the workspace explicitly bound to task_id.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        query: { type: 'string', description: 'Substring or regex pattern to search for.' },
        rel_dir: { type: 'string', description: 'Optional relative directory to narrow search (default ".").' },
        glob: { type: 'string', description: 'Optional glob filter (e.g., "*.ts", "src/**/*.py").' },
        case_sensitive: { type: 'boolean', description: 'Default false.' },
        regex: { type: 'boolean', description: 'Treat query as RegExp (default false).' },
        cursor: { type: 'string', description: 'Pass nextCursor from an incomplete search.' },
        max_matches: { type: 'integer', minimum: 1, maximum: 500, description: 'Max matching lines returned (default 500).' },
      },
      required: ['task_id', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_write_file',
    description:
      'Write a UTF-8 text/script file inside the workspace bound to task_id. Only enabled when the task was explicitly dispatched with allow_write=true. Requires submit_token. Blocks protected dirs (.git/.vscode/.agents/etc.), secret files, symlinks, and executable binaries.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        submit_token: { type: 'string', description: 'submit_token returned by get_local_task.' },
        rel_path: { type: 'string', description: 'Relative file path inside workspace (and inside write_subdir if configured).' },
        content: { type: 'string', description: 'UTF-8 file content to write.' },
        overwrite: {
          type: 'boolean',
          description: 'Set true to overwrite an existing file (default false to prevent accidental clobbering).',
        },
      },
      required: ['task_id', 'submit_token', 'rel_path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_edit_file',
    description:
      'Apply a targeted exact-match text replacement to an existing UTF-8 file inside the workspace bound to task_id. Only enabled when allow_write=true. Requires submit_token.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        submit_token: { type: 'string', description: 'submit_token returned by get_local_task.' },
        rel_path: { type: 'string', description: 'Relative file path inside workspace.' },
        old_text: { type: 'string', description: 'Exact text snippet to replace.' },
        new_text: { type: 'string', description: 'Replacement text.' },
        replace_all: {
          type: 'boolean',
          description: 'Replace all occurrences (default false: requires unique match).',
        },
      },
      required: ['task_id', 'submit_token', 'rel_path', 'old_text', 'new_text'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_delete_file',
    description:
      'Delete a temporary file created during the current task_id. Pre-existing user files cannot be deleted remotely. Only enabled when allow_write=true. Requires submit_token.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        submit_token: { type: 'string', description: 'submit_token returned by get_local_task.' },
        rel_path: { type: 'string', description: 'Relative path of a file previously created by this task.' },
      },
      required: ['task_id', 'submit_token', 'rel_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_run_command',
    description:
      'Execute a local Windows PowerShell (or POSIX sh) command inside the workspace bound to task_id (e.g., create .venv via uv/python, install dependencies, run pytest/scripts). Only enabled when the task was explicitly dispatched with allow_exec=true. Requires submit_token. Runs with scrubbed environment variables, cwd confined to workspace, process-tree timeout cleanup, output size cap, and full audit logging.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        submit_token: { type: 'string', description: 'submit_token returned by get_local_task.' },
        command: {
          type: 'string',
          description: 'Command string to run (prefers PowerShell 7 pwsh on Windows with &&/|| support, falling back to Windows PowerShell 5.1; POSIX sh on Linux/macOS). Check execution_contract.command_exec_access for the active shell.',
        },
        rel_cwd: {
          type: 'string',
          description: 'Optional relative subdirectory inside workspace to use as working directory (default ".").',
        },
        timeout_seconds: {
          type: 'number',
          minimum: 1,
          maximum: 900,
          description: 'Optional command timeout in seconds (default 120, max 900).',
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional extra non-sensitive environment variables to set for this command.',
        },
      },
      required: ['task_id', 'submit_token', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_read_media',
    description:
      'Read-only multimodal tool: read an image (.png/.jpg/.webp/.gif/.bmp), audio (.wav/.mp3/.ogg/.m4a/.flac), PDF (.pdf), SVG, or video (.mp4/.webm) inside the workspace bound to task_id and return native MCP image/audio/resource content blocks alongside metadata.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        rel_path: { type: 'string', description: 'Relative path to the media file inside workspace.' },
      },
      required: ['task_id', 'rel_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'workspace_write_media',
    description:
      'Write a base64-encoded safe media file (.png/.jpg/.webp/.gif/.bmp/.svg/.pdf/.wav/.mp3/.ogg/.m4a/.flac/.mp4/.webm) inside the workspace bound to task_id. Only enabled when allow_write=true. Requires submit_token. Confined to write_subdir if set.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        submit_token: { type: 'string', description: 'submit_token returned by get_local_task.' },
        rel_path: { type: 'string', description: 'Relative media file path inside workspace (and write_subdir if configured).' },
        data_base64: { type: 'string', description: 'Base64-encoded binary content (raw base64 or data URL).' },
        overwrite: { type: 'boolean', description: 'Set true to overwrite an existing file (default false).' },
      },
      required: ['task_id', 'submit_token', 'rel_path', 'data_base64'],
      additionalProperties: false,
    },
  },
];

function toolOk(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    isError: false,
  };
}

function toolErr(message, details = undefined) {
  const payload = details ? { error: message, ...details } : { error: message };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError: true,
  };
}

function jsonRpcError(id, code, message, data = undefined) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error: err };
}

function getActiveWorkspaceForTask(store, taskId) {
  const task = store.getTask(taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  if (!task.workspace) {
    throw new Error('This task does not have a local workspace attached.');
  }
  if (!task.submitToken || !['claimed', 'running'].includes(task.status)) {
    throw new Error(`Workspace access is closed because task is already ${task.status}.`);
  }
  return task;
}

function createAuditedError(message) {
  const err = new Error(message);
  err.auditRecorded = true;
  return err;
}

function isReadSecurityError(err) {
  const msg = String(err?.message || '');
  return msg.startsWith('Access denied:') || msg.startsWith('Path must be relative');
}

function getWritableTask(store, config, taskId, submitToken, clientIp) {
  if (config.allowWorkspaceWrite === false) {
    store.recordSecurityEvent({
      eventType: 'write_blocked_global',
      clientIp,
      taskId,
      detail: 'Workspace writes disabled globally in config.json.',
    });
    throw createAuditedError('Workspace writing is globally disabled by server configuration.');
  }
  const task = getActiveWorkspaceForTask(store, taskId);
  if (!task.allowWrite) {
    store.recordSecurityEvent({
      eventType: 'write_blocked_task_readonly',
      clientIp,
      taskId,
      detail: 'Attempted write on a read-only task (allow_write=false).',
    });
    throw createAuditedError('Write denied: this task was dispatched as read-only (allow_write=false).');
  }
  if (!timingSafeEqualStr(task.submitToken, submitToken)) {
    store.recordSecurityEvent({
      eventType: 'write_blocked_bad_token',
      clientIp,
      taskId,
      detail: 'Invalid submit_token supplied to workspace write tool.',
    });
    throw createAuditedError('Write denied: invalid submit_token.');
  }
  return task;
}

function getExecutableTask(store, config, taskId, submitToken, clientIp) {
  if (config.allowCommandExec === false) {
    store.recordSecurityEvent({
      eventType: 'exec_blocked_global',
      clientIp,
      taskId,
      detail: 'Command execution disabled globally in config.json.',
    });
    throw createAuditedError('Command execution is globally disabled by server configuration.');
  }
  const task = getActiveWorkspaceForTask(store, taskId);
  if (!task.allowExec) {
    store.recordSecurityEvent({
      eventType: 'exec_blocked_task_noexec',
      clientIp,
      taskId,
      detail: 'Attempted command execution on a task without allow_exec=true.',
    });
    throw createAuditedError('Execution denied: this task was dispatched with allow_exec=false.');
  }
  if (!timingSafeEqualStr(task.submitToken, submitToken)) {
    store.recordSecurityEvent({
      eventType: 'exec_blocked_bad_token',
      clientIp,
      taskId,
      detail: 'Invalid submit_token supplied to workspace_run_command.',
    });
    throw createAuditedError('Execution denied: invalid submit_token.');
  }
  return task;
}

export function createRemoteMcpHandler({ store, config, log }) {
  return includeControls(store, async function handleRemoteRpc(message, { provider, clientIp = null } = {}) {
    if (!config.enabledProviders.has(provider)) return jsonRpcError(message?.id, -32600, 'Unknown provider.');
    const principal = principalFor(provider);
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return jsonRpcError(message?.id, -32600, 'Invalid JSON-RPC 2.0 request.');
    }

    const { id, method, params = {} } = message;
    const isNotification = id === undefined;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    try {
      if (method === 'ping') {
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'server/discover') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resultType: 'complete',
            supportedVersions: SUPPORTED_VERSIONS,
            capabilities: {
              tools: { listChanged: false },
              events: {},
            },
            serverInfo: {
              name: 'mcp-cloud-bridge-remote',
              version,
            },
          },
        };
      }

      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_VERSIONS[0];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              events: {},
            },
            serverInfo: {
              name: 'mcp-cloud-bridge-remote',
              version,
            },
            instructions:
              'When woken by local_task.created, call get_local_task(task_id), execute the task (or delegate to a native subagent matching execution_contract), use scoped workspace tools when allowed, and submit the verbatim result via submit_task_result. When multiple local_task.created events arrive concurrently for different sessions, execute or spawn independent workers in parallel without serializing them and never mix task_id or submit_token across tasks.',
          },
        };
      }

      if (method === 'events/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            events: EVENT_DEFINITIONS,
          },
        };
      }

      if (method === 'events/subscribe') {
        const eventName = params?.name || params?.eventType;
        if (!SUPPORTED_EVENT_NAMES.has(eventName)) {
          return jsonRpcError(id, -32602, `Unknown event name: ${String(eventName)}`);
        }

        const delivery = params?.delivery || {};
        const mode = delivery.mode || 'webhook';
        if (mode !== 'webhook') {
          return jsonRpcError(id, -32602, `Unsupported delivery mode "${mode}"; only "webhook" is supported.`);
        }

        const callbackUrl = delivery.url || params?.callbackUrl;
        const secret = delivery.secret || params?.secret;
        if (!callbackUrl || !secret) {
          return jsonRpcError(id, -32602, 'events/subscribe requires delivery.url and delivery.secret.');
        }

        const argumentsObj = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const subId = deriveSubscriptionId({
          principal,
          callbackUrl,
          eventName,
          argumentsObj,
        });

        try {
          await verifyWebhookChallenge({
            callbackUrl,
            secret,
            subscriptionId: subId,
            timeoutMs: config.webhookTimeoutMs,
            allowLocalWebhook: config.allowLocalWebhook,
            allowedHosts: getAllowedWebhookHosts(config, provider),
            provider,
          });
        } catch (err) {
          if (err?.webhookPolicyBlocked) {
            store.recordSecurityEvent({
              eventType: 'webhook_denied',
              clientIp,
              detail: `events/subscribe(${provider}): ${err.message}`,
            });
            return jsonRpcError(id, -32602, err.message);
          }
          throw err;
        }

        const ttlHours = Math.max(1, Number(config.subscriptionTtlHours) || 168);
        const refreshBefore = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();
        const cursor = params?.cursor ?? null;

        store.upsertSubscription({
          id: subId,
          principal,
          eventName,
          argumentsObj,
          callbackUrl,
          secret,
          refreshBefore,
          cursor,
        });

        log?.(`Subscription active: ${subId} (${eventName}) refreshBefore=${refreshBefore}`);

        return {
          jsonrpc: '2.0',
          id,
          result: {
            id: subId,
            refreshBefore,
            cursor,
            truncated: false,
          },
        };
      }

      if (method === 'events/unsubscribe') {
        const subId = params?.id || params?.subscriptionId || null;
        const eventName = params?.name || null;
        const callbackUrl = params?.delivery?.url || params?.callbackUrl || null;
        const argumentsObj = params?.arguments && typeof params.arguments === 'object' ? params.arguments : null;

        let targetId = subId;
        if (!targetId && eventName && callbackUrl) {
          targetId = deriveSubscriptionId({
            principal,
            callbackUrl,
            eventName,
            argumentsObj: argumentsObj || {},
          });
        }

        const outcome = store.deactivateSubscription({
          principal,
          id: targetId,
          eventName,
          callbackUrl,
          argumentsObj,
        });

        log?.(`Unsubscribed: ${targetId || eventName || 'unknown'} (changes=${outcome.changes})`);

        return {
          jsonrpc: '2.0',
          id,
          result: {},
        };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: REMOTE_TOOLS,
          },
        };
      }

      if (method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: [] } };
      }

      if (method === 'resources/templates/list') {
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      }

      if (method === 'prompts/list') {
        return { jsonrpc: '2.0', id, result: { prompts: [] } };
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

        // The authenticated route is the only source of identity. Do not trust a
        // provider supplied in JSON-RPC arguments, metadata or a subscription filter.
        const owner = typeof args.task_id === 'string' && store.taskProvider(args.task_id);
        if (owner !== provider) {
          return { jsonrpc: '2.0', id, result: toolErr('Task unavailable.') };
        }
        const blocked = controlGate(store,args.task_id,toolName);
        if (blocked) return { jsonrpc:'2.0', id, result:toolErr(blocked) };
        if (remoteSharingTools.some(t => t.name === toolName)) {
          try {
            const task = store.getTask(args.task_id);
            if (!task) throw Error('Task unavailable.');
            const data = await runSharingTool(toolName,args,{store,config,task});
            return { jsonrpc:'2.0', id, result:toolOk(data) };
          } catch (err) {
            return { jsonrpc:'2.0', id, result:toolErr(err.message) };
          }
        }
        if (toolName === 'get_task_control') {
          try {
            const {data,blocks} = await pollControl(store,args);
            const result = toolOk(data);
            result.content.push(...blocks);
            return { jsonrpc:'2.0',id,result };
          } catch (err) {
            return { jsonrpc:'2.0',id,result:toolErr(err.message) };
          }
        }
        if (jobNames.has(toolName) || Object.hasOwn(explorationAccess, toolName)) {
          const job = jobNames.has(toolName);
          try {
            const task = job
              ? getExecutableTask(store,config,args.task_id,args.submit_token,clientIp)
              : explorationAccess[toolName] === 'write'
                ? getWritableTask(store,config,args.task_id,args.submit_token,clientIp)
                : getActiveWorkspaceForTask(store,args.task_id);
            const run = job ? runJobTool : runExploration;
            const data = await run(toolName,args,{task,store,config,clientIp});
            return { jsonrpc:'2.0',id,result:toolOk(data) };
          } catch (err) {
            if (!err.auditRecorded) store.recordSecurityEvent({
              eventType:job?'exec_denied':(explorationAccess[toolName]==='write'?'write_denied':'read_denied'),
              clientIp,taskId:args.task_id,detail:toolName+' rejected',
            });
            return { jsonrpc:'2.0',id,result:toolErr(err.message) };
          }
        }
        if (toolName === 'get_local_task') {
          const firstClaim = ['queued','dispatched'].includes(store.getTask(args.task_id)?.status);
          const task = store.claimTask(args.task_id, provider, args);
          if (task && firstClaim) appendEvent(store,task.taskId,'claimed');
          if (!task) return { jsonrpc: '2.0', id, result: toolErr('Task is closed. If already claimed, retry only with the original claim_id or submit_token.') };
          const hasWorkspace = Boolean(task.workspace);
          const writeEnabled = hasWorkspace && task.allowWrite && config.allowWorkspaceWrite !== false;
          const execEnabled = hasWorkspace && task.allowExec && config.allowCommandExec !== false;
          const workspaceTools = [];
          if (hasWorkspace) {
            for (const [name,access] of Object.entries(explorationAccess)) {
              if (access==='read' || writeEnabled) workspaceTools.push(name);
            }
            workspaceTools.push('workspace_list_files', 'workspace_read_file', 'workspace_read_media', 'workspace_search');
            if (writeEnabled) {
              workspaceTools.push('workspace_write_file', 'workspace_write_media', 'workspace_edit_file', 'workspace_delete_file');
            }
            if (execEnabled) {
              workspaceTools.push('workspace_run_command', ...jobNames);
            }
          }

          const { isFollowup, suggestedTaskName, targetSubagentName, continuationMode, instruction } = continuationPlan(task);

          const attachmentBlocks = [];
          const attachmentMeta = [];
          for (const att of (task.attachments || [])) {
            try {
              if (att.source === 'workspace' && hasWorkspace && att.rel_path) {
                const media = workspaceReadMedia(task.workspace, { relPath: att.rel_path }, config);
                if (media.sha256 !== att.sha256)
                  throw new Error('Attachment changed after dispatch. Ask the local client to review and dispatch it again.');
                attachmentMeta.push({
                  filename: att.filename,
                  rel_path: media.path,
                  mime_type: media.mimeType,
                  kind: media.kind,
                  bytes: media.bytes,
                  sha256: media.sha256,
                });
                attachmentBlocks.push(mediaToMcpContentBlock({
                  kind: media.kind,
                  mimeType: media.mimeType,
                  dataBase64: media.dataBase64,
                  pathOrName: media.path,
                }));
              } else if (att.source === 'inline' && att.data_base64) {
                attachmentMeta.push({
                  filename: att.filename,
                  rel_path: null,
                  mime_type: att.mime_type,
                  kind: att.kind,
                  bytes: att.bytes,
                  sha256: att.sha256,
                });
                attachmentBlocks.push(mediaToMcpContentBlock({
                  kind: att.kind,
                  mimeType: att.mime_type,
                  dataBase64: att.data_base64,
                  pathOrName: att.filename,
                }));
              }
            } catch (err) {
              attachmentMeta.push({
                filename: att.filename || att.rel_path || 'unknown',
                error: err.message,
              });
            }
          }

          const payload = {
            task_id: task.taskId,
            provider,
            session_id: task.sessionId,
            parent_task_id: task.parentTaskId,
            status: task.status,
            channel: task.channel,
            prompt: task.prompt,
            context: task.context,
            metadata: task.metadata,
            group: sharingSummary(store,task.taskId),
            depends_on: dependencies(store,task.taskId).map(d=>d.member_key),
            ...acceptanceInfo(store,task.taskId),
            has_workspace: hasWorkspace,
            allow_write: writeEnabled,
            allow_exec: execEnabled,
            write_subdir: writeEnabled ? task.writeSubdir : null,
            submit_token: task.submitToken,
            attachments: attachmentMeta,
            continuation: {
              is_followup: isFollowup,
              session_id: task.sessionId,
              parent_task_id: task.parentTaskId,
              continuation_mode: continuationMode,
              suggested_task_name: suggestedTaskName,
              target_subagent_name: targetSubagentName,
              checkpoint: task.checkpoint,
              instruction,
            },
            execution_contract: {
              control: controlInstruction,
              dependencies: 'depends_on controls execution order. Private copies are taken at dispatch. Do not assume that upstream edits have been merged. Read shared entries for peer findings.',
              verification: 'Run required_checks exactly from the workspace root after final edits, generators first. Verify required_files. Wait for all commands or stop unwanted jobs before completion, even without criteria. On waiting_for_commands wait or stop, then resubmit. On repair=true follow the repair instruction on this task. Report a failure if blocked. Do not end before accepted=true.',
              required_model: task.requiredModel,
              required_reasoning_effort: task.requiredEffort,
              forbid_silent_downgrade: task.requiredModel !== 'auto' || task.requiredEffort !== 'auto',
              return_mode: 'verbatim',
              report_subagent_name: true,
              preferred_submission:
                'Execute the task directly (submitted_by="remote_agent") or delegate to a native subagent matching required_model/required_reasoning_effort (submitted_by="subagent"), passing prompt, context, task_id, and submit_token unchanged. Include subagent_name and (for follow-ups) reused_subagent when applicable.',
              fallback_submission:
                'If a spawned subagent cannot call bridge MCP tools directly, the orchestrator MUST copy the subagent output verbatim (zero edits, zero summaries, zero extra framing) into raw_result with submitted_by="parent_verbatim".',
              failure_policy:
                'If unable to satisfy a specific required_model or required_reasoning_effort (when not "auto"), call submit_task_result with status="failed" and explain why instead of silently downgrading.',
              concurrency_policy:
                'When multiple local_task.created events arrive concurrently for DIFFERENT sessions, run or spawn independent workers in parallel immediately—do NOT queue or serialize them—and NEVER mix task_id or submit_token across tasks. Turns within the SAME session_id are serialized.',
              workspace_access: !hasWorkspace
                ? 'none'
                : writeEnabled
                  ? (task.writeSubdir ? `read-workspace + write-subdir(${task.writeSubdir})` : 'read-write-workspace')
                  : 'read-only-workspace',
              command_exec_access: execEnabled
                ? `enabled (${detectCommandShell().label} inside workspace)`
                : 'disabled',
              workspace_tools: workspaceTools,
            },
          };

          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }, ...attachmentBlocks],
              isError: false,
            },
          };
        }

        if (toolName === 'update_task_progress') {
          let res;
          try { res = recordProgress(store,args); }
          catch(err) { return {jsonrpc:'2.0',id,result:toolErr(err.message)}; }
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({ ok: true, task_id: args.task_id, status: res.task.status, subagent_name: res.task.subagentName, handoff: res.task.handoff }),
          };
        }

        if (toolName === 'submit_task_result') {
          try {
            return { jsonrpc:'2.0', id, result:toolOk(await submit({store,config,args})) };
          } catch (err) {
            return { jsonrpc:'2.0', id, result:toolErr(err.message,err.details) };
          }
        }

        if (toolName === 'workspace_list_files') {
          try {
            const task = getActiveWorkspaceForTask(store, args.task_id);
            const data = workspaceListFiles(
              task.workspace,
              {
                relDir: args.rel_dir ?? '.',
                maxDepth: args.max_depth ?? 3,
                maxEntries: args.max_entries ?? null,
              },
              config
            );
            return { jsonrpc: '2.0', id, result: toolOk(data) };
          } catch (err) {
            if (isReadSecurityError(err)) {
              store.recordSecurityEvent({
                eventType: 'read_denied',
                clientIp,
                taskId: args.task_id ?? null,
                detail: `workspace_list_files(${args.rel_dir ?? '.'}): ${err.message}`,
              });
            }
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (toolName === 'workspace_read_file') {
          try {
            const task = getActiveWorkspaceForTask(store, args.task_id);
            const data = workspaceReadFile(
              task.workspace,
              {
                relPath: args.rel_path,
                startLine: args.start_line ?? 1,
                startByte: args.start_byte ?? 0,
                endLine: args.end_line ?? null,
              },
              config
            );
            return { jsonrpc: '2.0', id, result: toolOk(data) };
          } catch (err) {
            if (isReadSecurityError(err)) {
              store.recordSecurityEvent({
                eventType: 'read_denied',
                clientIp,
                taskId: args.task_id ?? null,
                detail: `workspace_read_file(${args.rel_path ?? ''}): ${err.message}`,
              });
            }
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (toolName === 'workspace_search') {
          try {
            const task = getActiveWorkspaceForTask(store, args.task_id);
            const data = workspaceSearch(
              task.workspace,
              {
                query: args.query,
                relDir: args.rel_dir ?? '.',
                glob: args.glob ?? null,
                caseSensitive: Boolean(args.case_sensitive),
                regex: Boolean(args.regex),
                maxMatches: args.max_matches ?? null,
                cursor: args.cursor,
              },
              config
            );
            return { jsonrpc: '2.0', id, result: toolOk(data) };
          } catch (err) {
            if (isReadSecurityError(err)) {
              store.recordSecurityEvent({
                eventType: 'read_denied',
                clientIp,
                taskId: args.task_id ?? null,
                detail: `workspace_search(${args.rel_dir ?? '.'}): ${err.message}`,
              });
            }
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (toolName === 'workspace_write_file') {
          try {
            const task = getWritableTask(store, config, args.task_id, args.submit_token, clientIp);
            const stats = store.getWorkspaceWriteStats(task.taskId);
            const res = workspaceWriteFile(
              task.workspace,
              {
                relPath: args.rel_path,
                content: args.content,
                overwrite: Boolean(args.overwrite),
                writeSubdir: task.writeSubdir,
                currentWriteCount: stats.count,
                currentTotalBytes: stats.totalBytes,
              },
              config
            );
            store.recordWorkspaceWrite({
              taskId: task.taskId,
              action: res.created ? 'create' : 'overwrite',
              relPath: res.path,
              createdNew: res.created,
              bytes: res.bytes,
              sha256: res.sha256,
              receipt: res[writeReceipt],
            });
            return { jsonrpc: '2.0', id, result: toolOk(res) };
          } catch (err) {
            if (!err?.auditRecorded) {
              store.recordSecurityEvent({
                eventType: 'write_denied',
                clientIp,
                taskId: args.task_id ?? null,
                detail: `workspace_write_file(${args.rel_path ?? ''}): ${err.message}`,
              });
            }
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (toolName === 'workspace_edit_file') {
          try {
            const task = getWritableTask(store, config, args.task_id, args.submit_token, clientIp);
            const stats = store.getWorkspaceWriteStats(task.taskId);
            const res = workspaceEditFile(
              task.workspace,
              {
                relPath: args.rel_path,
                oldText: args.old_text,
                newText: args.new_text,
                replaceAll: Boolean(args.replace_all),
                writeSubdir: task.writeSubdir,
                currentWriteCount: stats.count,
                currentTotalBytes: stats.totalBytes,
              },
              config
            );
            store.recordWorkspaceWrite({
              taskId: task.taskId,
              action: 'edit',
              relPath: res.path,
              createdNew: false,
              bytes: res.bytes,
              sha256: res.sha256,
              receipt: res[writeReceipt],
            });
            return { jsonrpc: '2.0', id, result: toolOk(res) };
          } catch (err) {
            if (!err?.auditRecorded) {
              store.recordSecurityEvent({
                eventType: 'write_denied',
                clientIp,
                taskId: args.task_id ?? null,
                detail: `workspace_edit_file(${args.rel_path ?? ''}): ${err.message}`,
              });
            }
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (toolName === 'workspace_delete_file') {
          try {
            const task = getWritableTask(store, config, args.task_id, args.submit_token, clientIp);
            const res = workspaceDeleteFile(
              task.workspace,
              {
                relPath: args.rel_path,
                writeSubdir: task.writeSubdir,
                lookupOwner: (rel) => store.getTaskOwnedFile(task.taskId, rel),
              },
              config
            );
            store.recordWorkspaceWrite({
              taskId: task.taskId,
              action: 'delete',
              relPath: res.path,
              createdNew: false,
              bytes: 0,
              sha256: null,
            });
            return { jsonrpc: '2.0', id, result: toolOk(res) };
          } catch (err) {
            if (!err?.auditRecorded) {
              store.recordSecurityEvent({
                eventType: 'write_denied',
                clientIp,
                taskId: args.task_id ?? null,
                detail: `workspace_delete_file(${args.rel_path ?? ''}): ${err.message}`,
              });
            }
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (toolName === 'workspace_run_command') {
          try {
            const task = getExecutableTask(store, config, args.task_id, args.submit_token, clientIp);
            const currentCount = store.getWorkspaceCommandCount(task.taskId);
            const finishCheck = beginAcceptanceCheck(store, task, config, args.command);
            const res = await runWorkspaceCommand(
              task.workspace,
              {
                taskId: task.taskId,
                command: args.command,
                relCwd: args.rel_cwd ?? '.',
                timeoutSeconds: args.timeout_seconds ?? null,
                env: args.env ?? null,
                currentCommandCount: currentCount,
                redactSecrets: [task.submitToken],
              },
              config
            );
            if (!store.getTask(task.taskId)?.submitToken) {
              res.stdout = '';
              res.stderr = '';
              res.cancelled = true;
            }
            store.recordWorkspaceCommand({
              writeVersion: finishCheck?.(),
              taskId: task.taskId,
              relCwd: res.cwd,
              command: res.command,
              exitCode: res.exit_code,
              timedOut: res.timed_out,
              durationMs: res.duration_ms,
              stdoutPreview: res.stdout,
              stderrPreview: res.stderr,
            });
            return { jsonrpc: '2.0', id, result: toolOk(res) };
          } catch (err) {
            if (!err?.auditRecorded) {
              store.recordSecurityEvent({
                eventType: 'exec_denied',
                clientIp,
                taskId: args.task_id ?? null,
                detail: `workspace_run_command(${String(args.command ?? '').slice(0, 160)}): ${err.message}`,
              });
            }
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (toolName === 'workspace_read_media') {
          try {
            const task = getActiveWorkspaceForTask(store, args.task_id);
            const media = workspaceReadMedia(task.workspace, { relPath: args.rel_path }, config);
            const meta = {
              path: media.path,
              mime_type: media.mimeType,
              kind: media.kind,
              bytes: media.bytes,
              sha256: media.sha256,
              ...(media.mimeType === 'application/pdf'
                ? {
                    note: 'PDF returned as raw MCP resource blob. If PDF pages are not rendered directly in your runtime, extract text or render page PNGs via workspace_run_command (when allow_exec=true) and inspect them with workspace_read_media.',
                  }
                : {}),
            };
            const block = mediaToMcpContentBlock({
              kind: media.kind,
              mimeType: media.mimeType,
              dataBase64: media.dataBase64,
              pathOrName: media.path,
            });
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(meta, null, 2) }, block],
                isError: false,
              },
            };
          } catch (err) {
            if (isReadSecurityError(err)) {
              store.recordSecurityEvent({
                eventType: 'read_denied',
                clientIp,
                taskId: args.task_id ?? null,
                detail: `workspace_read_media(${args.rel_path ?? ''}): ${err.message}`,
              });
            }
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (toolName === 'workspace_write_media') {
          try {
            const task = getWritableTask(store, config, args.task_id, args.submit_token, clientIp);
            const stats = store.getWorkspaceWriteStats(task.taskId);
            const res = workspaceWriteMedia(
              task.workspace,
              {
                relPath: args.rel_path,
                dataBase64: args.data_base64,
                overwrite: Boolean(args.overwrite),
                writeSubdir: task.writeSubdir,
                currentWriteCount: stats.count,
                currentTotalBytes: stats.totalBytes,
              },
              config
            );
            store.recordWorkspaceWrite({
              taskId: task.taskId,
              action: res.created ? 'create_media' : 'overwrite_media',
              relPath: res.path,
              createdNew: res.created,
              bytes: res.bytes,
              sha256: res.sha256,
              receipt: res[writeReceipt],
            });
            return { jsonrpc: '2.0', id, result: toolOk(res) };
          } catch (err) {
            if (!err?.auditRecorded) {
              store.recordSecurityEvent({
                eventType: 'write_denied',
                clientIp,
                taskId: args.task_id ?? null,
                detail: `workspace_write_media(${args.rel_path ?? ''}): ${err.message}`,
              });
            }
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        return jsonRpcError(id, -32601, `Unknown tool: ${String(toolName)}`);
      }

      return jsonRpcError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      log?.(`Remote RPC error (${method}): ${err.message}`);
      return jsonRpcError(id, -32000, err.message || 'Internal error');
    }
  });
}
