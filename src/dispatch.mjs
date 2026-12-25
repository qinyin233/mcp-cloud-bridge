import { validateWorkspaceRoot, validateWriteSubdir, validateDispatchAttachments } from './workspace.mjs';
import { normalizeAcceptance, saveAcceptance, acceptanceInfo } from './acceptance.mjs';
import { prepareIsolation, discardIsolation, isolationInfo } from './isolation.mjs';
import { appendEvent } from './control.mjs';
import { randomUUID } from 'node:crypto';

export const isolationSchema = {
  type: 'string',
  enum: ['none', 'auto', 'git', 'snapshot'],
  description:
    'Optional private copy. auto uses a worktree at a Git root and a snapshot otherwise. Review and merge separately.',
};

const memberPattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const commonKeys = [
  'workspace',
  'mode',
  'allow_write',
  'allow_exec',
  'write_subdir',
  'model',
  'reasoning_effort',
  'channel',
  'isolation',
];
export function parallelLimit(n) {
  if (!Number.isInteger(n) || n < 1 || n > 64) throw Error('Concurrency must be an integer from 1 to 64.');
  return n;
}

function normalizeGroup(args) {
  const groupFields = new Set([...commonKeys, 'provider', 'caller_mode', 'tasks', 'max_parallel']);
  const memberFields = new Set([
    ...commonKeys,
    'key',
    'depends_on',
    'prompt',
    'context',
    'metadata',
    'attachments',
    'acceptance',
  ]);
  for (const field of Object.keys(args))
    if (!groupFields.has(field)) throw Error('Unexpected group field: ' + field);
  if (!Array.isArray(args.tasks) || !args.tasks.length || args.tasks.length > 64)
    throw Error('Specify 1–64 group members.');
  const members = new Map();
  for (const item of args.tasks) {
    if (
      typeof item?.key !== 'string' ||
      !memberPattern.test(item.key) ||
      /(?:stk_|whsec_)[a-z0-9_-]+|task_[a-f0-9]{32}/i.test(item.key) ||
      members.has(item.key)
    )
      throw Error('Duplicate or invalid member key. Use a letter followed by up to 47 letters, digits, _ or -.');
    const deps = item.depends_on ?? [];
    if (!Array.isArray(deps) || deps.some((d) => typeof d !== 'string') || new Set(deps).size !== deps.length)
      throw Error('depends_on must contain unique member keys.');
    if (['session_id', 'parent_task_id', 'provider', 'wait_seconds'].some((k) => k in item))
      throw Error('Group members start independent sessions and inherit one group provider.');
    const inherited = Object.fromEntries(commonKeys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
    for (const field of Object.keys(item))
      if (!memberFields.has(field)) throw Error('Unexpected member field: ' + field);
    // A role on the member replaces the group role, including inherited flags.
    const memberMode = item.mode ?? item.metadata?.mode;
    if (memberMode !== undefined) {
      delete inherited.allow_write;
      delete inherited.allow_exec;
      inherited.mode = memberMode;
    }
    if (
      (item.allow_write ?? item.metadata?.allow_write) === false ||
      String(memberMode).trim().toLowerCase() === 'readonly'
    )
      delete inherited.write_subdir;
    members.set(item.key, { ...inherited, ...item, caller_mode: args.caller_mode, provider: args.provider, depends_on: deps });
  }
  const visiting = new Set(),
    seen = new Set();
  function visit(key) {
    if (seen.has(key)) return;
    if (!members.has(key)) throw Error('Unknown dependency: ' + key);
    if (visiting.has(key)) throw Error('Dependency cycle at ' + key);
    visiting.add(key);
    for (const dep of members.get(key).depends_on) visit(dep);
    visiting.delete(key);
    seen.add(key);
  }
  for (const key of members.keys()) visit(key);
  return [...members.values()];
}

function plan(store, config, args, followup) {
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw Error('prompt must be a non-empty string.');
  let sessionId = args.session_id ? String(args.session_id).trim() : null;
  const parent = args.parent_task_id
    ? store.getTask(String(args.parent_task_id).trim())
    : store.getLatestTaskInSession(sessionId);
  if (args.parent_task_id && !parent) throw Error('parent_task_id not found: ' + args.parent_task_id);
  if (followup && !parent)
    throw Error('A followup requires an existing parent_task_id or a session_id with prior tasks.');
  if (parent?.sessionId && sessionId && sessionId !== parent.sessionId)
    throw Error('session_id does not match parent_task_id.');
  sessionId = parent?.sessionId || sessionId;
  const provider =
    args.provider === undefined
      ? (parent?.provider ?? config.defaultProvider ?? config.enabledProviders.keys().next().value)
      : args.provider;
  if (!config.enabledProviders.has(provider)) throw Error('Unknown or disabled provider.');
  if (parent && parent.provider !== provider) throw Error('Cannot change provider within a task session.');
  const branch = Boolean(parent && sessionId && store.getLatestTaskInSession(sessionId)?.taskId !== parent.taskId);
  if (branch) sessionId = null;
  const existing = sessionId && store.findActiveTaskInSession(sessionId);
  if (existing)
    throw Error(
      'Session already has an active task (' + existing.taskId + '). Wait for it to finish or cancel it first.',
    );
  const requested = String(args.continuation_mode || 'prefer_reuse')
    .trim()
    .toLowerCase();
  if (parent && !['prefer_reuse', 'require_reuse', 'fresh'].includes(requested))
    throw Error('Invalid continuation_mode.');
  if (branch && requested === 'require_reuse')
    throw Error('Cannot require reuse when branching from an earlier turn.');

  const input = args.workspace === undefined ? parent?.workspace : args.workspace;
  let workspace = null;
  if (input != null && String(input).trim()) {
    try {
      workspace = validateWorkspaceRoot(String(input), config);
    } catch (err) {
      throw Error('Invalid workspace: ' + err.message);
    }
  }
  const metadata = args.metadata && typeof args.metadata === 'object' ? args.metadata : {};
  for (const key of ['allow_write', 'allow_exec'])
    for (const val of [args[key], metadata[key]])
      if (val !== undefined && typeof val !== 'boolean') throw Error(key + ' must be boolean.');
  const mode = String(args.mode ?? metadata.mode ?? '')
    .trim()
    .toLowerCase();
  if (mode && !['readonly', 'write', 'full'].includes(mode))
    throw Error('Invalid mode. Expected "readonly", "write", or "full".');
  // The authenticated local caller knows its own sandbox. The HTTP server's
  // account, remote model, task text and metadata cannot supply this ceiling.
  const caller = args.caller_mode;
  if (caller !== undefined && !['readonly','write','full'].includes(caller))
    throw Error('Invalid caller_mode. Expected readonly, write, or full.');
  const inherited = followup && parent;
  const automatic = caller !== undefined && !mode;
  const scope = args.write_subdir === undefined && inherited ? parent.writeSubdir : args.write_subdir;
  const defaultWrite = automatic
    ? Boolean(workspace && caller !== 'readonly' && config.allowWorkspaceWrite !== false)
    : mode ? mode !== 'readonly' : Boolean(inherited && parent.allowWrite);
  const allowWrite = args.allow_write ?? metadata.allow_write ?? defaultWrite;
  const defaultExec = automatic
    ? Boolean(allowWrite && caller === 'full' && !scope && config.allowCommandExec !== false)
    : mode ? mode === 'full' : Boolean(inherited && parent.allowExec);
  const allowExec = args.allow_exec ?? metadata.allow_exec ?? defaultExec;
  if (caller !== undefined) {
    if ((caller === 'readonly' && (allowWrite || allowExec)) || (caller !== 'full' && allowExec))
      throw Error('Requested permissions exceed caller_mode.');
    if ((mode === 'readonly' && (allowWrite || allowExec)) || (mode === 'write' && allowExec))
      throw Error('Explicit flags conflict with the requested restricted mode.');
    if (allowExec && (!allowWrite || scope))
      throw Error('Shell access cannot enforce read-only or subdirectory restrictions.');
  }
  if ((allowWrite || allowExec) && !workspace)
    throw Error('allow_write=true or allow_exec=true requires a valid workspace directory.');
  if (allowWrite && config.allowWorkspaceWrite === false)
    throw Error('allowWorkspaceWrite is disabled globally in config.json.');
  if (allowExec && config.allowCommandExec === false)
    throw Error('allowCommandExec is disabled globally in config.json.');
  const subdir = allowWrite ? scope : args.write_subdir;
  if (subdir && (!workspace || !allowWrite))
    throw Error('write_subdir requires both workspace and allow_write=true.');
  let writeSubdir,
    attachments = [];
  try {
    writeSubdir = validateWriteSubdir(workspace, subdir, config);
  } catch (err) {
    throw Error('Invalid write_subdir: ' + err.message);
  }
  const media = args.attachments === undefined ? metadata.attachments : args.attachments;
  if (media !== undefined) {
    try {
      attachments = validateDispatchAttachments(media, workspace, config);
    } catch (err) {
      throw Error('Invalid attachments: ' + err.message);
    }
  }
  const isolation = args.isolation ?? 'none';
  if (!isolationSchema.enum.includes(isolation) || (!workspace && isolation !== 'none'))
    throw Error('Invalid isolation or missing workspace.');
  const acceptance = normalizeAcceptance(args.acceptance, { workspace, allowExec, config });
  const defaults = config.providers?.[provider] || {};
  return {
    branch,
    acceptance,
    isolation,
    task: {
      provider,
      prompt: args.prompt,
      context: typeof args.context === 'string' ? args.context : null,
      workspace,
      allowWrite,
      allowExec,
      writeSubdir,
      sessionId,
      parentTaskId: parent?.taskId ?? null,
      continuationMode: parent ? (branch ? 'fresh' : requested) : null,
      checkpoint: parent ? store.buildSessionCheckpoint(parent.sessionId, parent.taskId, provider) : null,
      attachments,
      metadata,
      requiredModel:
        args.model || (followup && parent.requiredModel) || defaults.defaultModel || config.defaultModel || 'auto',
      requiredEffort:
        args.reasoning_effort ||
        (followup && parent.requiredEffort) ||
        defaults.defaultReasoningEffort ||
        config.defaultReasoningEffort ||
        'auto',
      channel:
        args.channel === undefined
          ? followup
            ? parent.channel
            : null
          : args.channel
            ? String(args.channel)
            : null,
    },
  };
}

// The complete graph must be valid before any member can be delivered.
export function enqueue(store, config, args, action, taskClient) {
  const group = action === 'dispatch_group';
  if (!group && args.depends_on !== undefined) throw Error('Use dispatch_group to specify depends_on.');
  const members = group ? normalizeGroup(args) : [args];
  const plans = members.map((m) => plan(store, config, m, action === 'followup'));
  const groupId = group ? 'group_' + randomUUID().replaceAll('-', '') : null;
  const isolated = [],
    tasks = [];
  let isolatedBytes = 0,
    isolatedFiles = 0;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    if (group)
      store.db
        .prepare('INSERT INTO task_groups(group_id,provider,max_parallel,created_at) VALUES(?,?,?,?)')
        .run(groupId, plans[0].task.provider, parallelLimit(args.max_parallel ?? 64), new Date().toISOString());
    for (const [index, p] of plans.entries()) {
      let task = store.createTask(p.task);
      const taskId = task.taskId;
      if (p.isolation !== 'none') {
        const copy = prepareIsolation({
          store,
          config,
          taskId,
          workspace: task.workspace,
          mode: p.isolation,
          writeSubdir: task.writeSubdir,
        });
        isolated.push(taskId);
        isolatedBytes += copy.bytes;
        isolatedFiles += copy.files;
        if (isolatedBytes > 512 * 1024 * 1024 || isolatedFiles > 40000)
          throw Error('Group copies exceed 512 MiB or 40,000 files.');
        store.db.prepare('UPDATE tasks SET workspace=? WHERE task_id=?').run(copy.workspace, taskId);
        task = store.getTask(taskId);
      }
      if (p.acceptance) saveAcceptance(store, taskId, p.acceptance);
      store.db.prepare("INSERT INTO task_queue(task_id,state) VALUES(?,'waiting')").run(taskId);
      if (group)
        store.db
          .prepare('INSERT INTO task_group_members(group_id,member_key,task_id,depends_json) VALUES(?,?,?,?)')
          .run(groupId, members[index].key, taskId, JSON.stringify(members[index].depends_on));
      appendEvent(store, taskId, 'created', {
        parent_task_id: task.parentTaskId,
        branch: p.branch,
        ...(group ? { group_id: groupId, member_key: members[index].key } : {}),
      });
      tasks.push(task);
    }
    // A Tasks handle belongs to the authenticated local client. Persist it
    // in the same transaction as the work, before any webhook can be sent.
    if (taskClient) {
      store.db.prepare('INSERT INTO local_task_handles(handle,client,anchor_id) VALUES(?,?,?)')
        .run(groupId ?? tasks[0].taskId, taskClient, tasks[0].taskId);
    }
    store.db.exec('COMMIT');
    return { groupId, tasks, branch: plans[0].branch };
  } catch (error) {
    const failures = [];
    for (const taskId of isolated.reverse())
      try {
        discardIsolation(store, taskId);
      } catch (e) {
        failures.push(e.message);
      }
    store.db.exec('ROLLBACK');
    if (failures.length) throw Error(error.message + '; isolation cleanup: ' + failures.join(', '));
    throw error;
  }
}

export function taskExtras(store, taskId) {
  const row = store.db
    .prepare(
      `SELECT q.state,q.reason,q.admitted_ms,m.group_id,m.member_key,m.depends_json,t.status
    FROM task_queue q JOIN tasks t USING(task_id) LEFT JOIN task_group_members m USING(task_id) WHERE task_id=?`,
    )
    .get(taskId);
  const isolation = isolationInfo(store, taskId);
  return {
    ...(row?.group_id
      ? { group_id: row.group_id, member_key: row.member_key, depends_on: JSON.parse(row.depends_json) }
      : {}),
    ...(['queued','dispatched'].includes(row?.status) && row.state === 'ready' ?
      { claim_deadline: store.scheduler?.claimDeadline(row.admitted_ms) ?? null } : {}),
    ...(row?.status === 'queued'
      ? {
          queue_state: row.state,
          queue_reason: row.reason ?? (row.state === 'ready' ? 'delivery_unconfirmed' : null),
        }
      : {}),
    ...(isolation ? { isolation } : {}),
    verification_ok: null,
    ...acceptanceInfo(store, taskId),
  };
}
