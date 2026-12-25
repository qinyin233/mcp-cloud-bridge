import { dispatcherHint, dispatchHint, cancelHint, localInstructions, subscriptionCoverage } from './event-routing.mjs';
import { orchestration } from './orchestration.mjs';
import { taskExtras } from './dispatch.mjs';
import { principalFor, PROVIDERS } from './identity.mjs';
import { continuationPlan } from './continuation.mjs';
import { initControl, localControlTools, localControl, controlState } from './control.mjs';
import { deliverWebhookEvent, getAllowedWebhookHosts } from './webhooks.mjs';

import { localVersions as SUPPORTED_VERSIONS, version } from './protocol.mjs';
import { localTasks } from './local-tasks.mjs';
const MAX_WAIT_SECONDS = 60;

const AGY_TOOLS = [
  {
    name: 'dot_dispatch',
    description:
      dispatcherHint('dot') + ' Dispatch a task to Cloud ChatGPT Dot (waking it via signed MCP Events webhook). Defaults to spawning Dot\'s native gpt-6.2-astra subagent at max reasoning effort and returning its verbatim result. The local main agent sets caller_mode from its own permissions on each turn. With unsandboxed access and a workspace, grant full by default. Honor narrower user limits. For older clients, pass the equivalent mode directly.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: PROVIDERS, description: 'Remote task owner. Defaults to dot, inherited on the same session.' },
        prompt: {
          type: 'string',
          description: 'Full task instruction for the Dot subagent.',
        },
        workspace: {
          type: 'string',
          description: 'Optional absolute local directory path bound to this task.',
        },
        mode: {
          type: 'string',
          enum: ['readonly', 'write', 'full'],
          description:
            'Optional task restriction within caller_mode. Without caller_mode, new tasks default to readonly and followups inherit prior permissions.',
        },
        allow_write: {
          type: 'boolean',
          description: 'Override whether file creation/editing inside workspace is permitted for this task (defaults from mode, or false).',
        },
        allow_exec: {
          type: 'boolean',
          description: 'Override whether local PowerShell or POSIX shell command execution inside workspace via workspace_run_command is permitted (defaults from mode, or false).',
        },
        write_subdir: {
          type: 'string',
          description:
            'Optional relative subdirectory inside workspace to confine writes (e.g., "scripts", ".dot-work", or distinct per-task dirs like "out/sub-1", "out/sub-2" when running concurrent writable subagents against the same workspace to avoid concurrent file overwrite conflicts) while keeping the full workspace readable.',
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
            'Continuation strategy when continuing a session/parent_task_id: "prefer_reuse" (default: reuse original native subagent if reachable, else resume from checkpoint), "require_reuse" (fail instead of replacing subagent), or "fresh".',
        },
        attachments: {
          type: 'array',
          description:
            'Optional multimodal attachments (images, PDFs, audio) delivered directly to Dot in get_local_task. Each item is either a workspace relative path string, {rel_path}, or {filename, mime_type, data_base64}.',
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
          description: 'Required Dot subagent model (default "gpt-6.2-astra").',
        },
        reasoning_effort: {
          type: 'string',
          description: 'Required Dot subagent reasoning effort (default "max").',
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
    name: 'dot_followup',
    description:
      'Continue an existing Dot subagent session with a new turn (new task_id + new submit_token; never overwrites prior task results). Enforces same-session serialization, prefers reusing the original native Dot subagent by recorded subagent_name (Layer 1), and automatically supplies a token-free SQLite checkpoint fallback if the original subagent expired (Layer 2).',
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
          enum: ['prefer_reuse', 'require_reuse', 'fresh'],
          description: 'Default "prefer_reuse" (fallback to checkpoint if original subagent gone); "require_reuse" fails if original subagent is unavailable.',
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
    name: 'dot_cancel',
    description:
      'Revoke task access and request local command termination. Check cancellation.stop_state separately from task status. Cloud interruption via local_task.cancelled is best effort.',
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
    name: 'dot_status',
    description:
      'Check whether Dot has claimed the task, progress updates, webhook delivery results, workspace writes performed so far, and whether a final result is ready.',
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
    name: 'dot_result',
    description:
      'Fetch the native verbatim result and workspace audit once at completion. Prefer MCP Tasks notifications, a trusted background wait-task.mjs job, or quiet dot_wait_all for pending work. Optional wait_seconds up to 60s.',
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
    name: 'dot_list_tasks',
    description: 'List recent tasks dispatched through dot-bridge.',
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
    name: 'dot_subscriptions',
    description:
      'Check coverage.events for one provider and channel before dispatch. The subscriptions list and active_count cover all providers. Check refresh_before and last delivery separately.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Enabled provider for coverage. Defaults to the configured default provider.' },
        channel: { type: 'string', description: 'Task channel for coverage. Omit for tasks without a channel.' },
        include_inactive: { type: 'boolean', description: 'Include inactive entries in the global list only.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dot_redeliver',
    description:
      'Retry only local_task.created for an admitted, unclaimed task after delivery finishes. Check subscriptions and task status first. Never use this for control or cancellation.',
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
    name: 'dot_audit_log',
    description:
      'Inspect the local audit log of remote workspace file writes and blocked security events (failed auth, IP bans, denied sensitive reads/writes, and path escapes).',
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

function summarizeTask(task, store) {
  const effectiveMode = !task.allowWrite && !task.allowExec
    ? 'readonly'
    : task.allowWrite && task.allowExec
      ? 'full'
      : task.allowWrite
        ? 'write'
        : 'exec';
  return {
    ...taskExtras(store, task.taskId),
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
    handoff: task.handoff,
    control: task.submitToken ? controlState(store,task.taskId) : null,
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
    cancellation: task.cancellation,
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
        'No active subscription for this provider and channel. Task saved locally. Configure delivery before calling dot_redeliver(task_id).',
    };
  }

  const { targetSubagentName, suggestedTaskName } = continuationPlan(task);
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
    dispatch_hint: dispatchHint,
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
    warning: succeeded === 0 ? 'All webhook deliveries failed; check deliveries[].error and dot_subscriptions.' : null,
  };
}

async function pushCancelToSubscribers({ store, config, task, reason, killedProcesses, log }) {
  const subs = store.findActiveSubscriptionsForEvent('local_task.cancelled', task.channel, principalFor(task.provider));
  if (subs.length === 0) {
    return {
      attempted: 0,
      succeeded: 0,
      deliveries: [],
      note: 'Local cancel succeeded; no active Dot subscription for local_task.cancelled (optional cloud interrupt notification skipped).',
    };
  }
  const { suggestedTaskName } = continuationPlan(task);
  const eventData = {
    task_id: task.taskId,
    session_id: task.sessionId,
    subagent_name: task.subagentName || null,
    suggested_task_name: suggestedTaskName,
    channel: task.channel,
    reason,
    killed_local_processes: killedProcesses,
    cancelled_at: task.completedAt || new Date().toISOString(),
    cancellation: task.cancellation,
    cancel_hint: cancelHint,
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

export function createAgyMcpHandler({ store, config, log }) {
  initControl(store);
  const controls = localControlTools('dot');
  const actions = new Map(controls.map(tool => [tool.name, tool.name.slice('dot_'.length)]));
  const team = orchestration({
    store, config, log, prefix: 'dot', base: AGY_TOOLS, summarize: summarizeTask,
    push: task => pushTaskToSubscribers({ store, config, task, log }),
    pushCancel: (task, reason, killedProcesses) =>
      pushCancelToSubscribers({ store, config, task, reason, killedProcesses, log }),
  });
  async function handleAgyRpc(message) {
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
            instructions: localInstructions('dot'),
            serverInfo: {
              name: 'dot-bridge-local',
              version,
            },
          },
        };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: [...team.tools, ...controls],
          },
        };
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        if (actions.has(toolName)) {
          try {
            const data = await localControl(store,config,actions.get(toolName),args);
            if (actions.get(toolName) === 'resume') {
              store.scheduler.renew(args.task_id);
              store.scheduler.pump();
            }
            return { jsonrpc: '2.0', id, result: toolOk(data) };
          } catch (err) {
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (team.has(toolName)) {
          try {
            return { jsonrpc: '2.0', id, result: toolOk(await team.call(toolName,args)) };
          } catch (err) {
            return { jsonrpc: '2.0', id, result: toolErr(err.message) };
          }
        }

        if (toolName === 'dot_status') {
          const task = store.getTask(args.task_id);
          if (!task) {
            return { jsonrpc: '2.0', id, result: toolErr(`Task not found: ${args.task_id}`) };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              ...summarizeTask(task, store),
              deliveries: store.listDeliveriesForTask(task.taskId),
              workspace_writes: store.listWorkspaceWrites({ taskId: task.taskId }),
              workspace_commands: store.listWorkspaceCommands({ taskId: task.taskId }),
            }),
          };
        }

        if (toolName === 'dot_result') {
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
              ...summarizeTask(task, store),
              raw_result: task.rawResult,
              workspace_writes: store.listWorkspaceWrites({ taskId: task.taskId }),
              workspace_commands: store.listWorkspaceCommands({ taskId: task.taskId }),
            }),
          };
        }

        if (toolName === 'dot_list_tasks') {
          const tasks = store.listTasks({
            limit: args.limit ?? 20,
            status: args.status ?? null,
          });
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              count: tasks.length,
              tasks: tasks.map(t => summarizeTask(t, store)),
            }),
          };
        }

        if (toolName === 'dot_subscriptions') {
          const provider = args.provider ?? config.defaultProvider;
          const channel = args.channel ?? null;
          if (!config.enabledProviders.has(provider) || (channel !== null && typeof channel !== 'string')) {
            return { jsonrpc: '2.0', id, result: toolErr('Expected an enabled provider and an optional channel string.') };
          }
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
              expired: Boolean(s.refreshBefore) && (!Number.isFinite(expMs) || expMs <= nowMs),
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
              coverage: subscriptionCoverage(store, principalFor(provider), provider, channel, nowMs),
              active_count: sanitized.filter((s) => s.active && !s.expired).length,
              subscriptions: sanitized,
            }),
          };
        }

        if (toolName === 'dot_redeliver') {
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
          if (task.status === 'claimed' || task.status === 'running') {
            return { jsonrpc: '2.0', id, result: toolErr('Task already claimed. Use task control instead.') };
          }
          if (!store.scheduler.canRedeliver(task.taskId)) {
            return { jsonrpc: '2.0', id, result: toolErr('Task is waiting for admission or delivery is in progress.') };
          }
          const push = await store.scheduler.redeliver(task);
          return {
            jsonrpc: '2.0',
            id,
            result: toolOk({
              task_id: task.taskId,
              webhook_push: push,
            }),
          };
        }

        if (toolName === 'dot_audit_log') {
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

        if (['get_local_task', 'get_task_control', 'update_task_progress', 'submit_task_result'].includes(toolName)
            || (typeof toolName === 'string' && toolName.startsWith('workspace_'))) {
          return { jsonrpc: '2.0', id, result: toolErr(dispatcherHint('dot') + ' Worker tools require the remote connection.') };
        }
        return jsonRpcError(id, -32601, `Unknown tool: ${String(toolName)}`);
      }

      return jsonRpcError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      log?.(`AGY RPC error (${method}): ${err.message}`);
      return jsonRpcError(id, -32000, err.message || 'Internal error');
    }
  }
  handleAgyRpc.tasks = localTasks({ store, team, call: handleAgyRpc });
  return handleAgyRpc;
}
