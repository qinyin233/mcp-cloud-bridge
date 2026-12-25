import { acceptanceSchema, acceptanceAttempts } from './acceptance.mjs';
import { isolationTools, runIsolationTool, restoreIsolations } from './isolation.mjs';
import { sharingTools, runSharingTool } from './sharing.mjs';
import { createScheduler, groupTasks, groupStatus } from './scheduler.mjs';
import { isolationSchema, enqueue } from './dispatch.mjs';
import { activeCommandCount, stopCommandTrees } from './exec.mjs';
import { continuationPlan } from './continuation.mjs';
import { appendEvent } from './control.mjs';

const str = { type: 'string', minLength: 1 };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const ids = { type: 'array', items: str, uniqueItems: true, maxItems: 64 };
function schemas(base, prefix) {
  const callerMode = {
    type: 'string', enum: ['readonly', 'write', 'full'],
    description: 'Set this on each local dispatch from the main agent’s current permissions. Use full for unsandboxed full access, write for workspace-only writes and readonly for read-only or unknown access. A workspace task inherits that grant unless narrowed by mode, write scope or server policy.',
  };
  const additions = { isolation: isolationSchema, acceptance: acceptanceSchema, caller_mode: callerMode };
  const updated = base.map((t) =>
    [prefix + '_dispatch', prefix + '_followup'].includes(t.name)
      ? { ...t, inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties, ...additions } } }
      : t,
  );
  const properties = updated.find((t) => t.name === prefix + '_dispatch').inputSchema.properties;
  const { parent_task_id, session_id, continuation_mode, wait_seconds, provider, caller_mode, ...fields } = properties;
  const { prompt, attachments, metadata, context, acceptance, ...defaults } = fields;
  const member = obj(
    { ...fields, key: { type: 'string', pattern: '^[a-zA-Z][a-zA-Z0-9_-]{0,47}$' }, depends_on: ids },
    ['key', 'prompt'],
  );
  const group = { group_id: str };
  const selection = {
    ...group,
    task_ids: ids,
    exclude_task_ids: ids,
    wait_seconds: { type: 'number', minimum: 0, maximum: 60 },
  };
  const tools = [
    [
      'dispatch_group',
      'Dispatch 1–64 tasks. Each key is unique. depends_on holds member keys. Dependencies must finish with policy and acceptance checks passed. Set caller_mode from the main agent’s current permissions. Members inherit group defaults.',
      obj(
        {
          ...defaults,
          caller_mode,
          provider,
          max_parallel: { type: 'integer', minimum: 1, maximum: 64 },
          tasks: { type: 'array', items: member, minItems: 1, maxItems: 64 },
        },
        ['tasks'],
      ),
    ],
    ['group_status', 'Inspect group members, queue reasons and completion counts.', obj(group, ['group_id'])],
    [
      'group_cancel',
      'Cancel every unfinished member, including waiting tasks. Completed work is preserved.',
      obj({ ...group, reason: str }, ['group_id']),
    ],
    [
      'wait_any',
      'Wait up to 60s for any terminal member. Provide group_id or task_ids. Exclude previously returned IDs with exclude_task_ids.',
      obj(selection),
    ],
    [
      'wait_all',
      'Fallback only. Wait quietly for group_id or task_ids (one ID is valid). Use wait_seconds=45. On timed_out renew pending IDs without narrating progress. Inspect blocked_task_ids before retrying. Read dot_result once per finished task.',
      obj(selection),
    ],
    [
      'acceptance_attempts',
      'Retrieve verbatim submissions, repair rounds and verification evidence for one task.',
      obj({ task_id: str }, ['task_id']),
    ],
  ].map(([action, description, inputSchema]) => ({ name: prefix + '_' + action, description, inputSchema }));
  return [...updated, ...tools, ...sharingTools(prefix), ...isolationTools(prefix)];
}

export function orchestration({ store, config, prefix, base, push, pushCancel, summarize, log }) {
  restoreIsolations(store, config);
  const scheduler = (store.scheduler ??= createScheduler({ store, config, push, log }));
  const tools = schemas(base, prefix);
  const handlers = new Set([
    'dispatch',
    'followup',
    'cancel',
    ...tools.slice(base.length).map((t) => t.name.slice(prefix.length + 1)),
  ]);
  const status = (id) => groupStatus(store, id, summarize);

  // A slow OS stop must not delay the cloud interrupt indefinitely. Keep the
  // writer reservation until all registered commands close, even after a timeout.
  async function stopAfterRevocation(task) {
    const id = task.taskId;
    const pending = stopCommandTrees(id).then(({ targeted, confirmed }) => {
      if (store.db.isOpen === false) return;
      try {
        if (task.cancellation.commands_targeted) {
          store.recordCommandStop(id, confirmed && targeted === task.cancellation.commands_targeted);
        }
      } finally {
        scheduler.release(id);
      }
    });
    let timer;
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 5000); });
      if (await Promise.race([pending, timeout]) === 'timeout') store.recordCommandStop(id, false);
    } finally {
      clearTimeout(timer);
    }
    return store.getTask(id);
  }

  function cancel(tasks, reason, groupId) {
    const cancelled = [];
    const now = new Date().toISOString();
    store.db.exec('BEGIN IMMEDIATE');
    try {
      for (const task of tasks) {
        if (!task.submitToken) continue;
        const wasWaiting = store.db
          .prepare("SELECT 1 FROM task_queue WHERE task_id=? AND state='waiting'")
          .get(task.taskId);
        const res = store.cancelTask(task.taskId, reason, {
          commands: activeCommandCount(task.taskId), deferNotify: true,
        });
        if (!res.ok) throw Error(res.error);
        appendEvent(store, task.taskId, 'cancelled', { reason });
        cancelled.push({ task: res.task, wasWaiting });
      }
      if (cancelled.length && groupId)
        store.db.prepare('UPDATE task_groups SET cancelled_at=? WHERE group_id=?').run(now, groupId);
      store.db.exec('COMMIT');
    } catch (e) {
      store.db.exec('ROLLBACK');
      throw e;
    }
    // Revoke the entire group before the first asynchronous process stop.
    for (const item of cancelled) if (!item.wasWaiting) scheduler.lock(item.task);
    for (const { task } of cancelled) store._notifyTaskDone(task.taskId, task);
    return Promise.all(
      cancelled.map(async ({ task: revoked, wasWaiting }) => {
        const task = await stopAfterRevocation(revoked);
        const targeted = task.cancellation.commands_targeted;
        store.recordSecurityEvent({
          eventType: 'task_cancelled',
          clientIp: '127.0.0.1',
          taskId: task.taskId,
          detail: 'Cancelled by local agent (commands_targeted=' + targeted +
            ', stop_state=' + task.cancellation.stop_state + '): ' + reason,
        });
        const notification = wasWaiting
          ? { attempted: 0, succeeded: 0, deliveries: [] }
          : await pushCancel(task, reason, targeted);
        return {
          cancelled: true,
          killed_processes: targeted, // Legacy count of commands targeted, not individual processes.
          cancel_webhook_push: notification,
          ...summarize(task, store),
        };
      }),
    );
  }

  async function call(name, args, taskClient) {
    const action = name.slice(prefix.length + 1);
    if (action.startsWith('workspace_')) return runIsolationTool(name, args, { store, config });
    if (action.startsWith('shared_') || action === 'send_message')
      return runSharingTool(name, args, { store, config });
    if (action === 'acceptance_attempts') {
      if (typeof args.task_id !== 'string' || !store.taskProvider(args.task_id)) throw Error('Unknown task.');
      return { task_id: args.task_id, attempts: acceptanceAttempts(store, args.task_id) };
    }
    if (action === 'group_status') return status(args.group_id);
    if (action === 'wait_any' || action === 'wait_all')
      return scheduler.wait(args, action === 'wait_all', summarize);
    if (action === 'cancel' || action === 'group_cancel') {
      const reason =
        typeof args.reason === 'string' && args.reason.trim()
          ? args.reason.trim().slice(0, 500)
          : 'Cancelled by local agent.';
      if (action === 'cancel') {
        const task = store.getTask(args.task_id);
        if (!task) throw Error('Task not found.');
        if (!task.submitToken) throw Error('Task is already terminal (' + task.status + ').');
        return (await cancel([task], reason))[0];
      }
      const cancelled = await cancel(groupTasks(store, args.group_id), reason, args.group_id);
      return { ...status(args.group_id), cancelled: cancelled.map((t) => t.task_id) };
    }
    const { tasks, groupId, branch } = enqueue(store, config, args, action, taskClient);
    const sends = scheduler.pump();
    // Native Tasks clients can subscribe while delivery is still in flight.
    if (taskClient) return groupId ?? tasks[0].taskId;
    const deliveries = await Promise.all(
      tasks.map((t) => sends.get(t.taskId) ?? { waiting: true, attempted: 0, succeeded: 0, deliveries: [] }),
    );
    if (groupId)
      return { ...status(groupId), webhook_push: tasks.map((t, i) => ({ task_id: t.taskId, ...deliveries[i] })) };
    const task = tasks[0],
      push = deliveries[0];
    const waitSec = Math.max(0, Math.min(Number(args.wait_seconds) || 0, 60));
    const finalTask =
      waitSec > 0 && (push.succeeded > 0 || push.waiting)
        ? await store.waitForTask(task.taskId, waitSec * 1000)
        : store.getTask(task.taskId);
    const payload = { ...summarize(finalTask, store), webhook_push: push };
    if (task.parentTaskId) {
      payload.target_subagent_name = continuationPlan(task).targetSubagentName;
      payload.branched = branch;
    }
    if (payload.queue_reason === 'provider_capacity')
      payload.slot_capacity_warning =
        'Queued at ' + scheduler.capacity(task.provider) + ' concurrent native subagent slots.';
    if (payload.queue_reason?.startsWith('write_conflict:'))
      payload.concurrent_write_warning =
        'Queued behind a conflicting writer. Use disjoint write_subdir values such as out/sub-1 and out/sub-2, or isolated copies.';
    if (finalTask.status === 'completed')
      Object.assign(payload, {
        raw_result: finalTask.rawResult,
        workspace_writes: store.listWorkspaceWrites({ taskId: task.taskId }),
        workspace_commands: store.listWorkspaceCommands({ taskId: task.taskId }),
      });
    return payload;
  }
  return {
    tools,
    has: (name) =>
      typeof name === 'string' && name.startsWith(prefix + '_') && handlers.has(name.slice(prefix.length + 1)),
    call,
  };
}
