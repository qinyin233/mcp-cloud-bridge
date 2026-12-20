import path from 'node:path';
import { principalFor } from './identity.mjs';
import { cancelTaskCommands } from './exec.mjs';
import { deriveSuggestedTaskName } from './mcp-remote.mjs';
import { deliverWebhookEvent, getAllowedWebhookHosts } from './webhooks.mjs';
import {
  isPathInside,
  validateDispatchAttachments,
  validateWorkspaceRoot,
  validateWriteSubdir,
} from './workspace.mjs';

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_WAIT_SECONDS = 60;

function buildLocalTools(config) {
  const providerList = Array.isArray(config?.configuredProviders) && config.configuredProviders.length > 0
    ? config.configuredProviders
    : undefined;
  return [
    {
      name: 'bridge_dispatch',
      description:
        'Dispatch a task to a configured remote cloud AI agent provider (waking it via signed MCP Events webhook) and retrieve its verbatim result. The calling local agent autonomously chooses the workspace capability tier via mode ("readonly" | "write" | "full") or allow_write/allow_exec using least privilege.',
      inputSchema: {
        type: 'object',
        properties: {
          provider: {
            type: 'string',
            ...(providerList ? { enum: providerList } : {}),
            description: `Remote provider slug (defaults to "${config?.defaultProvider || 'default'}", inherited within the same session).`,
          },
          prompt: {
            type: 'string',
            description: 'Full task instruction for the remote agent or subagent.',
          },
          workspace: {
            type: 'string',
            description: 'Optional absolute local directory path bound to this task.',
          },
          mode: {
            type: 'string',
            enum: ['readonly', 'write', 'full'],
            description:
              'High-level capability preset decided by the local agent: "readonly" (research/audit, default), "write" (file read+write, no shell), "full" (file read+write + local shell command execution). Explicit allow_write/allow_exec override mode.',
          },
          allow_write: {
            type: 'boolean',
            description: 'Override whether file creation/editing inside workspace is permitted for this task (defaults from mode, or false).',
          },
          allow_exec: {
            type: 'boolean',
            description: 'Override whether local command execution inside workspace via workspace_run_command is permitted (defaults from mode, or false).',
          },
          write_subdir: {
            type: 'string',
            description:
              'Optional relative subdirectory inside workspace to confine writes (e.g., "out/worker-1", "out/worker-2" when running concurrent writable tasks against the same workspace) while keeping the full workspace readable.',
          },
          session_id: {
            type: 'string',
            description: 'Optional logical session ID to group multi-turn tasks (auto-generated if omitted). Same session turns are serialized; distinct sessions run in parallel.',
          },
          parent_task_id: {
            type: 'string',
            description: 'Optional previous task_id to continue from (inherits session_id and auto-builds a checkpoint for two-layer continuation).',
          },
          continuation_mode: {
            type: 'string',
            enum: ['prefer_reuse', 'require_reuse', 'fresh'],
            description:
              'Continuation strategy when continuing a session/parent_task_id: "prefer_reuse" (default: reuse original remote worker if reachable, else resume from checkpoint), "require_reuse" (fail instead of replacing worker), or "fresh".',
          },
          attachments: {
            type: 'array',
            description:
              'Optional multimodal attachments (images, PDFs, audio) delivered directly to the remote agent in get_local_task. Each item is either a workspace relative path string, {rel_path}, or {filename, mime_type, data_base64}.',
            items: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    rel_path: { type: 'string' },
                    filename: { type: 'string' },
                    mime_type: { type: 'string' },
                    data_base64: { type: 'string' },
                  },
                  additionalProperties: false,
                },
              ],
            },
          },
          context: {
            type: 'string',
            description: 'Optional extra text context (snippets, error logs, constraints) fetched via get_local_task.',
          },
          metadata: {
            type: 'object',
            description: 'Optional arbitrary JSON metadata attached to the task.',
          },
          model: {
            type: 'string',
            description: 'Optional required remote model identifier (default "auto" = remote agent default).',
          },
          reasoning_effort: {
            type: 'string',
            description: 'Optional required reasoning effort (default "auto" = remote agent default).',
          },
          channel: {
            type: 'string',
            description: 'Optional routing channel matching subscription arguments.channel.',
          },
          wait_seconds: {
            type: 'number',
            minimum: 0,
            maximum: 60,
            description: 'Optional seconds to wait for immediate completion (0 = return immediately; max 60).',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'bridge_followup',
      description:
        'Continue an existing remote agent session with a new turn (new task_id + new submit_token; never overwrites prior task results). Enforces same-session serialization, prefers reusing the original remote worker/subagent by recorded subagent_name (Layer 1), and automatically supplies a token-free SQLite checkpoint fallback if the original worker expired (Layer 2).',
      inputSchema: {
        type: 'object',
        properties: {
          parent_task_id: {
            type: 'string',
            description: 'Previous task_id to follow up on (provide parent_task_id or session_id).',
          },
          session_id: {
            type: 'string',
            description: 'Logical session_id to continue (automatically picks its latest task if parent_task_id is omitted).',
          },
          prompt: {
            type: 'string',
            description: 'Follow-up instruction for the next turn.',
          },
          continuation_mode: {
            type: 'string',
            enum: ['prefer_reuse', 'require_reuse'],
            description: 'Default "prefer_reuse" (fallback to checkpoint if original worker is gone); "require_reuse" fails if original worker is unavailable.',
          },
          context: { type: 'string' },
          mode: { type: 'string', enum: ['readonly', 'write', 'full'] },
          allow_write: { type: 'boolean' },
          allow_exec: { type: 'boolean' },
          write_subdir: { type: 'string' },
          attachments: {
            type: 'array',
            description: 'Optional multimodal attachments for this follow-up turn.',
            items: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    rel_path: { type: 'string' },
                    filename: { type: 'string' },
                    mime_type: { type: 'string' },
                    data_base64: { type: 'string' },
                  },
                  additionalProperties: false,
                },
              ],
            },
          },
          metadata: { type: 'object' },
          model: { type: 'string' },
          reasoning_effort: { type: 'string' },
          channel: { type: 'string' },
          wait_seconds: { type: 'number', minimum: 0, maximum: 60 },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'bridge_cancel',
      description:
        'Soft circuit-breaker: immediately mark a non-terminal task as cancelled, cut off all workspace read/write/exec/result permissions for that task, terminate any running local command process tree, and emit local_task.cancelled to subscribers.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          reason: { type: 'string', description: 'Optional cancellation reason recorded in audit log.' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'bridge_status',
      description:
        'Check whether the remote agent has claimed the task, progress updates, webhook delivery results, workspace writes/commands performed so far, and whether a final result is ready.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'bridge_result',
      description:
        'Fetch the verbatim result returned by the remote agent along with all workspace write and command audit entries. Supports optional wait_seconds long-polling (up to 60s).',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          wait_seconds: {
            type: 'number',
            minimum: 0,
            maximum: 60,
            description: 'Wait up to N seconds if task is still running (default 0, max 60).',
          },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'bridge_list_tasks',
      description: 'List recent tasks dispatched through mcp-cloud-bridge.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20.' },
          status: {
            type: 'string',
            enum: ['queued', 'dispatched', 'claimed', 'running', 'completed', 'failed', 'cancelled'],
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'bridge_subscriptions',
      description:
        'Inspect active remote MCP Event subscriptions, refreshBefore expiration times, and last webhook delivery status.',
      inputSchema: {
        type: 'object',
        properties: {
          include_inactive: { type: 'boolean', description: 'Default false.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'bridge_redeliver',
      description:
        'Re-send the local_task.created webhook for a non-terminal task if the previous webhook push failed or was missed.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'bridge_audit_log',
      description:
        'Inspect the local audit log of remote workspace file writes, executed commands, and blocked security events (failed auth, IP bans, denied reads/writes/execs, webhook policy blocks, and path escapes).',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Optional filter by task_id.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
        },
        additionalProperties: false,
      },
    },
  ];
}

function toolOk(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    isError: false,
  };
}

function toolErr(message) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message }, null, 2) }],
    isError: true,
  };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function summarizeTask(task) {
  const effectiveMode = !task.allowWrite && !task.allowExec
    ? 'readonly'
    : task.allowWrite && task.allowExec
      ? 'full'
      : task.allowWrite
        ? 'write'
        : 'exec';
  return {
    task_id: task.taskId,
    provider: task.provider,
    session_id: task.sessionId,
    parent_task_id: task.parentTaskId,
    status: task.status,
    channel: task.channel,
    has_workspace: Boolean(task.workspace),
    workspace: task.workspace,
    mode: effectiveMode,
    allow_write: task.allowWrite,
    allow_exec: task.allowExec,
    write_subdir: task.writeSubdir,
    continuation_mode: task.continuationMode,
    subagent_name: task.subagentName,
    reused_subagent: task.reusedSubagent,
    attachment_count: Array.isArray(task.attachments) ? task.attachments.length : 0,
    required_model: task.requiredModel,
    required_effort: task.requiredEffort,
    progress_note: task.progressNote,
    actual_model: task.actualModel,
    actual_effort: task.actualEffort,
    submitted_by: task.submittedBy,
    policy_ok: task.policyOk,
    policy_warning: task.policyWarning,
    has_result: typeof task.rawResult === 'string' && task.rawResult.length > 0,
    error: task.error,
    created_at: task.createdAt,
    claimed_at: task.claimedAt,
    completed_at: task.completedAt,
    updated_at: task.updatedAt,
  };
}

async function pushTaskToSubscribers({ store, config, task, log }) {
  const subs = store.findActiveSubscriptionsForEvent('local_task.created', task.channel, principalFor(task.provider));
  if (subs.length === 0) {
    return {
      attempted: 0,
      succeeded: 0,
      deliveries: [],
      warning:
        'No active subscription for this provider and channel. Task saved locally. Configure remote event delivery before calling bridge_redeliver(task_id).',
    };
  }

  const targetSubagentName = task.checkpoint?.target_subagent_name || null;
  const suggestedTaskName = deriveSuggestedTaskName(task.sessionId, task.taskId);
  const isFollowup = Boolean(task.parentTaskId || (task.checkpoint && task.checkpoint.turn_count > 0));
  const eventData = {
    task_id: task.taskId,
    session_id: task.sessionId,
    parent_task_id: task.parentTaskId,
    suggested_task_name: suggestedTaskName,
    target_subagent_name: targetSubagentName,
    continuation_mode: task.continuationMode,
    channel: task.channel,
    has_workspace: Boolean(task.workspace),
    has_attachments: Array.isArray(task.attachments) && task.attachments.length > 0,
    allow_write: Boolean(task.allowWrite && config.allowWorkspaceWrite !== false),
    allow_exec: Boolean(task.allowExec && config.allowCommandExec !== false),
    write_subdir: task.writeSubdir,
    required_model: task.requiredModel,
    required_effort: task.requiredEffort,
    created_at: task.createdAt,
    dispatch_hint: isFollowup
      ? `Follow-up in session "${task.sessionId}" (${task.continuationMode || 'prefer_reuse'}, target_subagent_name=${targetSubagentName || suggestedTaskName}). Call get_local_task("${task.taskId}"), prefer continuing the existing remote worker with NEW task_id/submit_token if reachable (else start "${suggestedTaskName}" from checkpoint per continuation_mode), never overwrite old task results, and submit verbatim output via submit_task_result.`
      : `Call get_local_task("${task.taskId}"), execute or delegate to a remote worker named "${suggestedTaskName}" matching execution_contract (run multiple tasks in parallel across different sessions; never mix task_id/submit_token; report subagent_name when applicable), and submit verbatim output via submit_task_result.`,
  };

  const allowedHosts = getAllowedWebhookHosts(config, task.provider);
  const results = [];
  for (const sub of subs) {
    const outcome = await deliverWebhookEvent({
      subscription: sub,
      eventName: 'local_task.created',
      data: eventData,
      cursor: null,
      timeoutMs: config.webhookTimeoutMs,
      maxRetries: config.webhookMaxRetries,
      allowLocalWebhook: config.allowLocalWebhook,
      allowedHosts,
      provider: task.provider,
    });
    if (outcome.blocked) {
      store.recordSecurityEvent({
        eventType: 'webhook_denied',
        clientIp: 'local',
        taskId: task.taskId,
        detail: `deliver(${task.provider}, ${sub.id}): ${outcome.error}`,
      });
    }
    store.recordDelivery({
      eventId: outcome.eventId,
      taskId: task.taskId,
      subscriptionId: sub.id,
      httpStatus: outcome.httpStatus,
      ok: outcome.ok,
      attempts: outcome.attempts,
      error: outcome.error,
    });
    results.push({
      subscription_id: sub.id,
      event_id: outcome.eventId,
      ok: outcome.ok,
      http_status: outcome.httpStatus,
      attempts: outcome.attempts,
      error: outcome.error,
    });
  }

  const succeeded = results.filter((r) => r.ok).length;
  if (succeeded > 0) {
    store.markTaskDispatched(task.taskId);
  }
  log?.(`Webhook push for ${task.taskId}: ${succeeded}/${results.length} succeeded`);

  return {
    attempted: results.length,
    succeeded,
    deliveries: results,
    warning: succeeded === 0 ? 'All webhook deliveries failed; check deliveries[].error and bridge_subscriptions.' : null,
  };
}

async function pushCancelToSubscribers({ store, config, task, reason, killedProcesses, log }) {
  const subs = store.findActiveSubscriptionsForEvent('local_task.cancelled', task.channel, principalFor(task.provider));
  if (subs.length === 0) {
    return {
      attempted: 0,
      succeeded: 0,
      deliveries: [],
      note: 'Local cancel succeeded; no active remote subscription for local_task.cancelled (optional cloud interrupt notification skipped).',
    };
  }
  const suggestedTaskName = deriveSuggestedTaskName(task.sessionId, task.taskId);
  const eventData = {
    task_id: task.taskId,
    session_id: task.sessionId,
    subagent_name: task.subagentName || null,
    suggested_task_name: suggestedTaskName,
    channel: task.channel,
    reason,
    killed_local_processes: killedProcesses,
    cancelled_at: task.completedAt || new Date().toISOString(),
    cancel_hint: `Task "${task.taskId}" was atomically cancelled locally (all workspace/submit permissions revoked). Request interrupting native subagent "${task.subagentName || suggestedTaskName}" if still running.`,
  };
  const allowedHosts = getAllowedWebhookHosts(config, task.provider);
  const results = [];
  for (const sub of subs) {
    const outcome = await deliverWebhookEvent({
      subscription: sub,
      eventName: 'local_task.cancelled',
      data: eventData,
      cursor: null,
      timeoutMs: config.webhookTimeoutMs,
      maxRetries: config.webhookMaxRetries,
      allowLocalWebhook: config.allowLocalWebhook,
      allowedHosts,
      provider: task.provider,
    });
    if (outcome.blocked) {
      store.recordSecurityEvent({
        eventType: 'webhook_denied',
        clientIp: 'local',
        taskId: task.taskId,
        detail: `deliver_cancel(${task.provider}, ${sub.id}): ${outcome.error}`,
      });
    }
    store.recordDelivery({
      eventId: outcome.eventId,
      taskId: task.taskId,
      subscriptionId: sub.id,
      httpStatus: outcome.httpStatus,
      ok: outcome.ok,
      attempts: outcome.attempts,
      error: outcome.error,
    });
    results.push({
      subscription_id: sub.id,
      event_id: outcome.eventId,
      ok: outcome.ok,
      http_status: outcome.httpStatus,
      attempts: outcome.attempts,
      error: outcome.error,
    });
  }
  const succeeded = results.filter((r) => r.ok).length;
  log?.(`Cancel webhook push for ${task.taskId}: ${succeeded}/${results.length} succeeded`);
  return { attempted: results.length, succeeded, deliveries: results };
}

export function createLocalMcpHandler({ store, config, log }) {
  const localTools = buildLocalTools(config);
  return async function handleLocalRpc(message) {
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

      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_VERSIONS.includes(requested)
          ? requested
          : '2025-03-26';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'mcp-cloud-bridge-local',
              version: '1.0.0',
            },
          },
        };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: localTools,
          },
        };
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

        if (toolName === 'bridge_dispatch' || toolName === 'bridge_followup') {
          if (!args.prompt || typeof args.prompt !== 'string' || args.prompt.trim() === '') {
            return { jsonrpc: '2.0', id, result: toolErr('prompt must be a non-empty string.') };
          }

          const isFollowupCall = toolName === 'bridge_followup';
          let parentTask = null;
          let resolvedSessionId = args.session_id ? String(args.session_id).trim() : null;

          if (args.parent_task_id) {
            parentTask = store.getTask(String(args.parent_task_id).trim());
            if (!parentTask) {
              return { jsonrpc: '2.0', id, result: toolErr(`parent_task_id not found: ${args.parent_task_id}`) };
            }
            if (resolvedSessionId && parentTask.sessionId && resolvedSessionId !== parentTask.sessionId) {
              return {
                jsonrpc: '2.0',
                id,
                result: toolErr(`session_id ("${resolvedSessionId}") does not match parent_task_id's session ("${parentTask.sessionId}").`),
              };
            }
            resolvedSessionId = parentTask.sessionId || resolvedSessionId;
          } else if (resolvedSessionId) {
            parentTask = store.getLatestTaskInSession(resolvedSessionId);
          }

          const provider = args.provider === undefined
            ? (parentTask?.provider ?? config.defaultProvider)
            : args.provider;
          if (!config.enabledProviders.has(provider)) {
            return { jsonrpc: '2.0', id, result: toolErr('Unknown or disabled provider.') };
          }
          if (parentTask && provider !== parentTask.provider) {
            return { jsonrpc: '2.0', id, result: toolErr('Cannot change provider within a task session.') };
          }
          if (isFollowupCall && !parentTask) {
            return {
              jsonrpc: '2.0',
              id,
              result: toolErr('bridge_followup requires an existing parent_task_id or a session_id with prior tasks.'),
            };
          }

          if (resolvedSessionId) {
            const activeInSession = store.findActiveTaskInSession(resolvedSessionId);
            if (activeInSession) {
              return {
                jsonrpc: '2.0',
                id,
                result: toolErr(
                  `Session "${resolvedSessionId}" already has an active task (${activeInSession.taskId}, status=${activeInSession.status}). Wait for it to finish or call bridge_cancel before dispatching another turn in the same session.`
                ),
              };
            }
          }

          let validatedWorkspace = null;
          const workspaceInput = args.workspace !== undefined
            ? args.workspace
            : (parentTask ? parentTask.workspace : null);
          if (workspaceInput !== undefined && workspaceInput !== null && String(workspaceInput).trim() !== '') {
            try {
              validatedWorkspace = validateWorkspaceRoot(String(workspaceInput), config);
            } catch (err) {
              return { jsonrpc: '2.0', id, result: toolErr(`Invalid workspace: ${err.message}`) };
            }
          }

          for (const key of ['allow_write', 'allow_exec']) {
            for (const value of [args[key], args.metadata?.[key]]) {
              if (value !== undefined && typeof value !== 'boolean') {
                return { jsonrpc: '2.0', id, result: toolErr(key + ' must be boolean.') };
              }
            }
          }
          const rawMode = args.mode !== undefined
            ? args.mode
            : (args.metadata && typeof args.metadata === 'object' ? args.metadata.mode : undefined);
          let modeWriteDefault = parentTask && isFollowupCall ? parentTask.allowWrite : false;
          let modeExecDefault = parentTask && isFollowupCall ? parentTask.allowExec : false;
          if (rawMode !== undefined && rawMode !== null && String(rawMode).trim() !== '') {
            const normalizedMode = String(rawMode).trim().toLowerCase();
            if (normalizedMode === 'readonly') {
              modeWriteDefault = false;
              modeExecDefault = false;
            } else if (normalizedMode === 'write') {
              modeWriteDefault = true;
              modeExecDefault = false;
            } else if (normalizedMode === 'full') {
              modeWriteDefault = true;
              modeExecDefault = true;
            } else {
              return {
                jsonrpc: '2.0',
                id,
                result: toolErr(`Invalid mode "${rawMode}". Expected "readonly", "write", or "full".`),
              };
            }
          }

          const metaAllowWrite = args.metadata && typeof args.metadata === 'object' && args.metadata.allow_write !== undefined
            ? Boolean(args.metadata.allow_write)
            : undefined;
          const allowWrite = args.allow_write !== undefined
            ? Boolean(args.allow_write)
            : (metaAllowWrite !== undefined ? metaAllowWrite : modeWriteDefault);
          if (allowWrite && !validatedWorkspace) {
            return { jsonrpc: '2.0', id, result: toolErr('allow_write=true (or mode="write"/"full") requires a valid workspace directory.') };
          }
          if (allowWrite && config.allowWorkspaceWrite === false) {
            return { jsonrpc: '2.0', id, result: toolErr('allowWorkspaceWrite is disabled globally in config.json.') };
          }

          const metaAllowExec = args.metadata && typeof args.metadata === 'object' && args.metadata.allow_exec !== undefined
            ? Boolean(args.metadata.allow_exec)
            : undefined;
          const allowExec = args.allow_exec !== undefined
            ? Boolean(args.allow_exec)
            : (metaAllowExec !== undefined ? metaAllowExec : modeExecDefault);
          if (allowExec && !validatedWorkspace) {
            return { jsonrpc: '2.0', id, result: toolErr('allow_exec=true (or mode="full") requires a valid workspace directory.') };
          }
          if (allowExec && config.allowCommandExec === false) {
            return { jsonrpc: '2.0', id, result: toolErr('allowCommandExec is disabled globally in config.json.') };
          }

          let validatedSubdir = null;
          const subdirInput = args.write_subdir !== undefined
            ? args.write_subdir
            : (parentTask && isFollowupCall && allowWrite ? parentTask.writeSubdir : null);
          if (subdirInput !== undefined && subdirInput !== null && String(subdirInput).trim() !== '') {
            if (!validatedWorkspace || !allowWrite) {
              return {
                jsonrpc: '2.0',
                id,
                result: toolErr('write_subdir requires both workspace and allow_write=true.'),
              };
            }
            try {
              validatedSubdir = validateWriteSubdir(validatedWorkspace, String(subdirInput), config);
            } catch (err) {
              return { jsonrpc: '2.0', id, result: toolErr(`Invalid write_subdir: ${err.message}`) };
            }
          }

          let normalizedAttachments = [];
          const rawAttachments = args.attachments !== undefined
            ? args.attachments
            : (args.metadata && typeof args.metadata === 'object' ? args.metadata.attachments : undefined);
          if (rawAttachments !== undefined) {
            try {
              normalizedAttachments = validateDispatchAttachments(rawAttachments, validatedWorkspace, config);
            } catch (err) {
              return { jsonrpc: '2.0', id, result: toolErr(`Invalid attachments: ${err.message}`) };
            }
          }

          let continuationMode = null;
          let checkpoint = null;
          if (parentTask) {
            const requestedCont = args.continuation_mode
              ? String(args.continuation_mode).trim().toLowerCase()
              : 'prefer_reuse';
            if (!['prefer_reuse', 'require_reuse', 'fresh'].includes(requestedCont)) {
              return {
                jsonrpc: '2.0',
                id,
                result: toolErr(`Invalid continuation_mode "${args.continuation_mode}".`),
              };
            }
            continuationMode = requestedCont;
            checkpoint = store.buildSessionCheckpoint(resolvedSessionId);
          }

          const activeTasks = store
            .listTasks({ limit: 50 })
            .filter((t) => !['completed', 'failed', 'cancelled'].includes(t.status));
          const slotCapacityWarning = activeTasks.length >= 6
            ? `Currently ${activeTasks.length} active non-terminal task(s). Some remote agent runtimes cap concurrent subagent slots; consider waiting for running tasks to finish or cancelling stale tasks.`
            : null;

          let concurrentWriteWarning = null;
          if (allowWrite && validatedWorkspace) {
            const newRoot = validatedSubdir ? path.resolve(validatedWorkspace, validatedSubdir) : validatedWorkspace;
            const overlapping = activeTasks.filter(
              (t) =>
                t.allowWrite &&
                t.workspace &&
                (() => {
                  const existingRoot = t.writeSubdir ? path.resolve(t.workspace, t.writeSubdir) : t.workspace;
                  return isPathInside(existingRoot, newRoot) || isPathInside(newRoot, existingRoot);
                })()
            );
            if (overlapping.length > 0) {
              const ids = overlapping.map((t) => `${t.taskId}(${t.writeSubdir || '.'})`).join(', ');
              concurrentWriteWarning =
                `Concurrent writable task(s) overlap this write scope: ${ids}. Assign distinct write_subdir values (e.g., "out/sub-1", "out/sub-2") to prevent concurrent file overwrite conflicts.`;
            }
          }

          const providerDefaults = config.providers?.[provider] || {};
          const task = store.createTask({
            provider,
            prompt: args.prompt,
            context: typeof args.context === 'string' ? args.context : null,
            workspace: validatedWorkspace,
            allowWrite,
            allowExec,
            writeSubdir: validatedSubdir,
            sessionId: resolvedSessionId,
            parentTaskId: parentTask ? parentTask.taskId : null,
            continuationMode,
            checkpoint,
            attachments: normalizedAttachments,
            metadata: args.metadata && typeof args.metadata === 'object' ? args.metadata : {},
            requiredModel: args.model || (parentTask && isFollowupCall ? parentTask.requiredModel : null) || providerDefaults.defaultModel || config.defaultModel || 'auto',
            requiredEffort: args.reasoning_effort || (parentTask && isFollowupCall ? parentTask.requiredEffort : null) || providerDefaults.defaultReasoningEffort || config.defaultReasoningEffort || 'auto',
            channel: args.channel !== undefined
              ? (args.channel ? String(args.channel) : null)
              : (parentTask && isFollowupCall ? parentTask.channel : null),
          });

          const push = await pushTaskToSubscribers({ store, config, task, log });

          const waitSec = Math.max(0, Math.min(Number(args.wait_seconds) || 0, MAX_WAIT_SECONDS));
          const finalTask = waitSec > 0 && push.succeeded > 0
            ? await store.waitForTask(task.taskId, waitSec * 1000)
            : store.getTask(task.taskId);

          const payload = {
            ...summarizeTask(finalTask),
            webhook_push: push,
          };
          if (checkpoint) {
            payload.target_subagent_name = checkpoint.target_subagent_name;
          }
          if (concurrentWriteWarning) {
            payload.concurrent_write_warning = concurrentWriteWarning;
          }
          if (slotCapacityWarning) {
            payload.slot_capacity_warning = slotCapacityWarning;
          }
          if (finalTask.status === 'completed') {
            payload.raw_result = finalTask.rawResult;
            payload.workspace_writes = store.listWorkspaceWrites({ taskId: finalTask.taskId });
            payload.workspace_commands = store.listWorkspaceCommands({ taskId: finalTask.taskId });
          }
          return { jsonrpc: '2.0', id, result: toolOk(payload) };
        }

        if (toolName === 'bridge_cancel') {
          const reason = typeof args.reason === 'string' && args.reason.trim() !== ''
            ? args.reason.trim()
            : 'Cancelled by local agent.';
          const res = store.cancelTask(args.task_id, reason);
          if (!res.ok) {
            return { jsonrpc: '2.0', id, result: toolErr(res.error) };
          }
          const killedProcesses = await cancelTaskCommands(args.task_id);
          store.recordSecurityEvent({
            eventType: 'task_cancelled',
            clientIp: '127.0.0.1',
            taskId: args.task_id,
            detail: `Soft circuit-breaker cancelled task (killed_processes=${killedProcesses}): ${reason}`,
          });
          const cancelPush = await pushCancelToSubscribers({
            store,
            config,
            task: res.task,
            reason,
            killedProcesses,
            log,
          });
          log?.(`Cancelled task ${args.task_id} (killed_processes=${killedProcesses}): ${reason}`);
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              cancelled: true,
              killed_processes: killedProcesses,
              cancel_webhook_push: cancelPush,
              ...summarizeTask(res.task),
            }),
          };
        }

        if (toolName === 'bridge_status') {
          const task = store.getTask(args.task_id);
          if (!task) {
            return { jsonrpc: '2.0', id, result: toolErr(`Task not found: ${args.task_id}`) };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              ...summarizeTask(task),
              deliveries: store.listDeliveriesForTask(task.taskId),
              workspace_writes: store.listWorkspaceWrites({ taskId: task.taskId }),
              workspace_commands: store.listWorkspaceCommands({ taskId: task.taskId }),
            }),
          };
        }

        if (toolName === 'bridge_result') {
          const existing = store.getTask(args.task_id);
          if (!existing) {
            return { jsonrpc: '2.0', id, result: toolErr(`Task not found: ${args.task_id}`) };
          }
          const waitSec = Math.max(0, Math.min(Number(args.wait_seconds) || 0, MAX_WAIT_SECONDS));
          const task = waitSec > 0
            ? await store.waitForTask(args.task_id, waitSec * 1000)
            : existing;

          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              ...summarizeTask(task),
              raw_result: task.rawResult,
              workspace_writes: store.listWorkspaceWrites({ taskId: task.taskId }),
              workspace_commands: store.listWorkspaceCommands({ taskId: task.taskId }),
            }),
          };
        }

        if (toolName === 'bridge_list_tasks') {
          const tasks = store.listTasks({
            limit: args.limit ?? 20,
            status: args.status ?? null,
          });
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              count: tasks.length,
              tasks: tasks.map(summarizeTask),
            }),
          };
        }

        if (toolName === 'bridge_subscriptions') {
          const subs = store.listSubscriptions({ includeInactive: Boolean(args.include_inactive) });
          const nowMs = Date.now();
          const sanitized = subs.map((s) => {
            let callbackHost = 'unknown';
            try {
              callbackHost = new URL(s.callbackUrl).host;
            } catch {
              // ignore
            }
            const expMs = s.refreshBefore ? Date.parse(s.refreshBefore) : NaN;
            const remainingMinutes = Number.isNaN(expMs) ? null : Math.round((expMs - nowMs) / 60000);
            return {
              id: s.id,
              principal: s.principal,
              event_name: s.eventName,
              arguments: s.arguments,
              callback_host: callbackHost,
              active: s.active,
              expired: remainingMinutes !== null ? remainingMinutes < 0 : false,
              refresh_before: s.refreshBefore,
              remaining_minutes: remainingMinutes,
              last_delivery_at: s.lastDeliveryAt,
              last_delivery_status: s.lastDeliveryStatus,
              last_delivery_error: s.lastDeliveryError,
              updated_at: s.updatedAt,
            };
          });
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              active_count: sanitized.filter((s) => s.active && !s.expired).length,
              subscriptions: sanitized,
            }),
          };
        }

        if (toolName === 'bridge_redeliver') {
          const task = store.getTask(args.task_id);
          if (!task) {
            return { jsonrpc: '2.0', id, result: toolErr(`Task not found: ${args.task_id}`) };
          }
          if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
            return {
              jsonrpc: '2.0',
              id,
              result: toolErr(`Cannot redeliver terminal task (${task.status}).`),
            };
          }
          const push = await pushTaskToSubscribers({ store, config, task, log });
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              task_id: task.taskId,
              webhook_push: push,
            }),
          };
        }

        if (toolName === 'bridge_audit_log') {
          const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200));
          const taskId = args.task_id || null;
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              workspace_writes: store.listWorkspaceWrites({ taskId, limit }),
              workspace_commands: store.listWorkspaceCommands({ taskId, limit }),
              security_events: store.listSecurityEvents({ taskId, limit }),
            }),
          };
        }

        return jsonRpcError(id, -32601, `Unknown tool: ${String(toolName)}`);
      }

      return jsonRpcError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      log?.(`Local RPC error (${method}): ${err.message}`);
      return jsonRpcError(id, -32000, err.message || 'Internal error');
    }
  };
}
