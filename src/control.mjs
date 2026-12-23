import { controlHint } from './event-routing.mjs';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { timingSafeEqualStr } from './db.mjs';
import { cancelTaskCommands } from './exec.mjs';
import { principalFor } from './identity.mjs';
import { deliverWebhookEvent, getAllowedWebhookHosts } from './webhooks.mjs';
import { validateDispatchAttachments, workspaceReadMedia, mediaToMcpContentBlock } from './workspace.mjs';

const id = { type: 'string', minLength: 1 };
const requestKey = {
  type: 'string',
  minLength: 1,
  maxLength: 128,
  description: 'Reuse an identical request key to prevent duplicate control messages on retry.',
};
const cursor = { type: 'integer', minimum: 0 };
const wait = { type: 'integer', minimum: 0, maximum: 30 };
const text = { ...id, maxLength: 8192 };
const attachments = {
  type: 'array',
  items: {
    oneOf: [
      { type: 'string' },
      { type: 'object', properties: { rel_path: id, filename: id, mime_type: id, data_base64: id } },
    ],
  },
};
const schema = (properties, required = []) => ({
  type: 'object',
  properties: { task_id: id, ...properties },
  required: ['task_id', ...required],
  additionalProperties: false,
});

export function localControlTools(prefix) {
  return [
    [
      'steer',
      'Revise instructions in this active turn. Worker must acknowledge before editing, starting jobs or submitting.',
      schema({ message: text, idempotency_key: requestKey }, ['message']),
    ],
    [
      'message',
      'Send supplementary text or media to the active worker without creating a new turn.',
      schema({ message: text, attachments, idempotency_key: requestKey }),
    ],
    [
      'pause',
      'Pause workspace access and submission. Existing commands continue unless stop_running=true (irreversible).',
      schema({ reason: text, idempotency_key: requestKey, stop_running: { type: 'boolean' } }),
    ],
    [
      'resume',
      'Resume a paused task with the same permissions. Stopped commands are never restarted.',
      schema({ message: text, idempotency_key: requestKey }),
    ],
    [
      'progress',
      'Read the timeline using next_id as the next after_id. Check acknowledged separately from delivered. A successful webhook alone does not prove the worker read a message.',
      schema({ after_id: cursor, wait_seconds: wait, limit: { type: 'integer', minimum: 1, maximum: 100 } }),
    ],
  ].map(([action, description, inputSchema]) => ({ name: prefix + '_' + action, description, inputSchema }));
}
export const controlTool = {
  name: 'get_task_control',
  description:
    'Read top-level messages and media in order. After processing this page, pass ack_through as ack_control_id on the next poll. Drain more=true. When paused, poll with wait_seconds up to 30.',
  inputSchema: schema({ submit_token: id, ack_control_id: cursor, wait_seconds: wait }, ['submit_token']),
};
export const controlEvent = {
  name: 'local_task.control',
  description: controlHint,
  delivery: ['webhook'],
  inputSchema: {
    type: 'object',
    properties: { channel: { type: 'string', description: 'Omit or leave empty for all channels.' } },
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    properties: {
      task_id: id,
      control_id: cursor,
      control_hint: id,
      action: id,
      channel: { type: ['string', 'null'] },
      subagent_name: { type: ['string', 'null'] },
      session_id: { type: ['string', 'null'] },
    },
    required: ['task_id', 'control_id', 'action'],
  },
};
export const controlInstruction = [
  'Inspect task_control in tool replies. Call get_task_control(task_id, submit_token) at milestones, on local_task.control and before submission, even without notifications.',
  'Poll results contain top-level messages, more, paused and ack_through. Process messages and media in order. Only then pass ack_through as ack_control_id to the next poll or update_task_progress. Never acknowledge a webhook control_id or latest_id directly. Drain more=true before continuing.',
  'Honor steering before changes and acknowledge all controls before submitting. While paused report a checkpoint and poll with wait_seconds=25 until resumed. Never spawn on control.',
  'For legacy clients, reread with get_local_task using submit_token or the original claim_id if supported. Without ack_control_id, begin the progress note with ACK <ack_through> followed by a space and status.',
].join(' ');

const buses = new WeakMap();
const done = (t) => !t || ['completed', 'failed', 'cancelled'].includes(t.status);
const safeDuringPause = new Set([
  'get_local_task',
  'update_task_progress',
  'get_task_control',
  'workspace_exec_list',
  'workspace_exec_poll',
  'workspace_exec_stop',
  'workspace_exec_read',
]);
const changes = new Set([
  'shared_publish',
  'send_message',
  'workspace_write_file',
  'workspace_write_media',
  'workspace_delete_file',
  'workspace_edit_file',
  'workspace_apply_patch',
  'workspace_run_command',
  'workspace_exec_start',
  'workspace_exec_input',
]);
const actionTypes = ['steer', 'message', 'pause', 'resume'];

export function initControl(store) {
  if (buses.has(store)) return;
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS task_timeline (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(task_id),
      kind TEXT NOT NULL, detail TEXT NOT NULL, media TEXT, created_at TEXT NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 0, acknowledged INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS task_control_requests (
      task_id TEXT NOT NULL REFERENCES tasks(task_id),
      request_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
      control_id INTEGER NOT NULL REFERENCES task_timeline(id),
      PRIMARY KEY(task_id,request_key)
    );
    CREATE INDEX IF NOT EXISTS timeline_task ON task_timeline(task_id,id);
  `);
  buses.set(store, new EventEmitter());
}

export function appendEvent(store, taskId, kind, detail = {}, media = null) {
  const result = store.db
    .prepare('INSERT INTO task_timeline(task_id,kind,detail,media,created_at) VALUES(?,?,?,?,?)')
    .run(
      taskId,
      kind,
      JSON.stringify(detail),
      media?.length ? JSON.stringify(media) : null,
      new Date().toISOString(),
    );
  if (['completed', 'cancelled', 'failed'].includes(kind)) {
    store.db.prepare('UPDATE task_timeline SET media=NULL WHERE task_id=? AND media IS NOT NULL').run(taskId);
  }
  buses.get(store).emit(taskId);
  return Number(result.lastInsertRowid);
}

function waitForChange(store, taskId, seconds) {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 30) throw Error('wait_seconds must be 0..30');
  const events = buses.get(store);
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      events.off(taskId, finish);
      resolve();
    };
    const timer = setTimeout(finish, seconds * 1000);
    events.once(taskId, finish);
  });
}
const unread = "kind IN ('steer','message','pause','resume') AND acknowledged=0";
export function controlState(store, taskId) {
  const row = store.db
    .prepare(
      `SELECT
    (SELECT kind FROM task_timeline WHERE task_id=? AND kind IN ('pause','resume') ORDER BY id DESC LIMIT 1) AS last_switch,
    count(*) AS pending, max(id) AS latest_id, max(kind='steer') AS steering
    FROM task_timeline WHERE task_id=? AND ${unread}`,
    )
    .get(taskId, taskId);
  return {
    paused: row.last_switch === 'pause',
    pending: row.pending,
    latest_id: row.latest_id,
    steering: Boolean(row.steering),
  };
}

export function controlGate(store, taskId, name) {
  if (safeDuringPause.has(name)) return;
  if (!store.db.prepare("SELECT 1 FROM tasks WHERE task_id=? AND status IN ('claimed','running')").get(taskId))
    return;
  const state = controlState(store, taskId);
  if (state.paused) return 'Task paused. Poll get_task_control (or re-read get_local_task with submit_token) and wait for resume.';
  if ((state.pending && name === 'submit_task_result') || (state.steering && changes.has(name))) {
    return 'Pending instructions. Read get_task_control and acknowledge them. Older client: read task_control on get_local_task, then call update_task_progress with note starting ACK <ack_through> followed by a space and your status.';
  }
}

function atomic(store, fn) {
  store.db.exec('SAVEPOINT bridge_control');
  try {
    const result = fn();
    store.db.exec('RELEASE bridge_control');
    return result;
  } catch (err) {
    store.db.exec('ROLLBACK TO bridge_control; RELEASE bridge_control');
    throw err;
  }
}

export function recordProgress(store, args) {
  if (typeof args.note !== 'string' || !args.note.trim() || args.note.length > 8192)
    throw Error('Progress note must contain 1..8192 characters.');
  // An older tool schema can only encode an acknowledgement in the note.
  const legacyAck = /^ACK ([1-9][0-9]*)\s+(?=\S)/.exec(args.note);
  const ackId = args.ack_control_id ?? (legacyAck ? Number(legacyAck[1]) : undefined);
  return atomic(store, () => {
    const res = store.updateTaskProgress({
      taskId: args.task_id,
      submitToken: args.submit_token,
      handoff: args.handoff,
      note: args.note,
      actualModel: args.actual_model ?? null,
      actualEffort: args.actual_effort ?? null,
      subagentName: args.subagent_name ?? null,
    });
    if (!res.ok) throw Error(res.error);
    acknowledge(store, args.task_id, ackId);
    appendEvent(store, args.task_id, 'progress', {
      note: args.note,
      subagent_name: res.task.subagentName,
      handoff: res.task.handoff,
    });
    return res;
  });
}

function acknowledge(store, taskId, ack) {
  if (ack === undefined || ack === 0) return;
  const delivered = store.db
    .prepare('SELECT delivered,acknowledged FROM task_timeline WHERE task_id=? AND id=?')
    .get(taskId, ack);
  if (!Number.isSafeInteger(ack) || ack < 1 || !delivered?.delivered)
    throw Error('Acknowledge a delivered control id from this task.');
  if (delivered.acknowledged) return;
  if (
    store.db
      .prepare(`SELECT 1 FROM task_timeline WHERE task_id=? AND id<=? AND ${unread} AND delivered=0 LIMIT 1`)
      .get(taskId, ack)
  )
    throw Error('Read earlier messages before acknowledging.');
  store.db
    .prepare(`UPDATE task_timeline SET acknowledged=1,media=NULL WHERE task_id=? AND id<=? AND ${unread}`)
    .run(taskId, ack);
  appendEvent(store, taskId, 'ack', { through: ack });
}

function decode(row) {
  return { id: row.id, kind: row.kind, created_at: row.created_at, ...JSON.parse(row.detail) };
}

// Inline small messages on normal tool replies. Fetch media only on an explicit
// poll, so ordinary workspace calls never echo large binary attachments.
function collect(store, taskId, withMedia) {
  const state = controlState(store, taskId);
  const rows = store.db
    .prepare(
      `SELECT id,kind,detail,created_at,media IS NOT NULL AS attached
    FROM task_timeline WHERE task_id=? AND ${unread} ORDER BY id LIMIT 8`,
    )
    .all(taskId);
  const messages = [],
    blocks = [];
  for (const row of rows) {
    if (row.attached && !withMedia) break;
    if (row.attached) {
      const data = store.db.prepare('SELECT media FROM task_timeline WHERE task_id=? AND id=?').get(taskId, row.id);
      for (const item of JSON.parse(data.media)) {
        blocks.push(
          mediaToMcpContentBlock({
            kind: item.kind,
            mimeType: item.mime_type,
            dataBase64: item.data_base64,
            pathOrName: item.filename,
          }),
        );
      }
    }
    messages.push(decode(row));
    if (row.attached) break;
  }
  const last = messages.at(-1)?.id;
  if (last)
    store.db
      .prepare(`UPDATE task_timeline SET delivered=1 WHERE task_id=? AND id<=? AND ${unread}`)
      .run(taskId, last);
  return { data: { ...state, messages, more: state.pending > messages.length, ack_through: last || null }, blocks };
}

export async function pollControl(store, args) {
  const task = store.getTask(args.task_id);
  if (
    !task?.submitToken ||
    !['claimed', 'running'].includes(task.status) ||
    !timingSafeEqualStr(task.submitToken, args.submit_token)
  )
    throw Error('Task unavailable or invalid submit_token.');
  if (
    args.wait_seconds !== undefined &&
    (!Number.isInteger(args.wait_seconds) || args.wait_seconds < 0 || args.wait_seconds > 30)
  )
    throw Error('wait_seconds must be 0..30');
  if (args.ack_control_id !== undefined) atomic(store, () => acknowledge(store, task.taskId, args.ack_control_id));
  if (args.wait_seconds && !controlState(store, task.taskId).pending)
    await waitForChange(store, task.taskId, args.wait_seconds);
  if (!timingSafeEqualStr(store.getTask(task.taskId)?.submitToken, args.submit_token)) throw Error('Task closed.');
  return collect(store, task.taskId, true);
}

export function includeControls(store, handler) {
  initControl(store);
  return async (message, context) => {
    const response = await handler(message, context);
    if (message?.method !== 'tools/call' || message.params?.name === 'get_task_control') return response;
    // Never attach a member's pending notes to a rejected collaboration request.
    if (response?.result?.isError && /^(?:get_local_task$|shared_|send_message$)/.test(message.params?.name)) return response;
    const taskId = message.params?.arguments?.task_id;
    const block = response?.result?.content?.[0];
    if (!block?.text || typeof taskId !== 'string' || !context?.provider) return response;
    const row = store.db
      .prepare("SELECT 1 FROM tasks WHERE task_id=? AND provider=? AND status IN ('claimed','running')")
      .get(taskId, context.provider);
    if (!row) return response;
    const state = controlState(store, taskId);
    if (state.pending || state.paused) {
      const payload = JSON.parse(block.text);
      const controls = collect(store, taskId, message.params.name === 'get_local_task');
      payload.task_control = controls.data;
      if (controls.data.ack_through) {
        payload.task_control.legacy_ack =
          'After processing these controls, older clients can use update_task_progress with note starting "ACK ' +
          controls.data.ack_through +
          ' " followed by the status.';
      }
      response.result.content.push(...controls.blocks);
      block.text = JSON.stringify(payload);
    }
    return response;
  };
}

export async function notifyControl(store, config, task, action, controlId) {
  const targets = store.findActiveSubscriptionsForEvent(
    controlEvent.name,
    task.channel,
    principalFor(task.provider),
  );
  const data = {
    task_id: task.taskId,
    session_id: task.sessionId,
    channel: task.channel,
    subagent_name: task.subagentName,
    action,
    control_id: controlId,
    control_hint: controlHint,
  };
  let delivered = 0;
  for (const subscription of targets) {
    try {
      const result = await deliverWebhookEvent({
        subscription,
        eventName: controlEvent.name,
        data,
        cursor: null,
        timeoutMs: config.webhookTimeoutMs,
        maxRetries: config.webhookMaxRetries,
        allowLocalWebhook: config.allowLocalWebhook,
        allowedHosts: getAllowedWebhookHosts(config, task.provider),
        provider: task.provider,
      });
      store.recordDelivery({
        eventId: result.eventId,
        taskId: task.taskId,
        subscriptionId: subscription.id,
        httpStatus: result.httpStatus,
        ok: result.ok,
        attempts: result.attempts,
        error: result.error,
      });
      if (result.ok) delivered++;
    } catch {
      store.recordSecurityEvent({
        eventType: 'control_notify_failed',
        clientIp: 'local',
        taskId: task.taskId,
        detail: 'Control persisted. Notification failed.',
      });
    }
  }
  return { subscribers: targets.length, delivered };
}

function snapshotMedia(attachments, task, config) {
  if (attachments === undefined) return [];
  if (!Array.isArray(attachments)) throw Error('attachments must be an array.');
  const items = validateDispatchAttachments(attachments, task.workspace, config);
  if (items.reduce((n, item) => n + item.bytes, 0) > config.mediaLimits.maxMediaBytes)
    throw Error('Combined media exceeds message size limit.');
  return items.map((item) => {
    if (item.source === 'inline') return item;
    const data = workspaceReadMedia(task.workspace, { relPath: item.rel_path }, config);
    if (data.sha256 !== item.sha256) throw Error('Attachment changed during read.');
    return { ...item, data_base64: data.dataBase64 };
  });
}

export async function localControl(store, config, action, args) {
  const taskId = args.task_id;
  let task = typeof taskId === 'string' && store.getTask(taskId);
  if (!task) throw Error('Task not found.');
  if (action === 'progress') {
    const after = args.after_id ?? 0,
      limit = args.limit ?? 50;
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
      throw Error('Invalid after_id or limit.');
    const query = store.db.prepare(
      'SELECT id,kind,detail,created_at,delivered,acknowledged FROM task_timeline WHERE task_id=? AND id>? ORDER BY id LIMIT ?',
    );
    let rows = query.all(taskId, after, limit + 1);
    if (!done(task) && !rows.length && args.wait_seconds) {
      await waitForChange(store, taskId, args.wait_seconds);
      rows = query.all(taskId, after, limit + 1);
      task = store.getTask(taskId);
    }
    const events = rows
      .slice(0, limit)
      .map((row) => ({
        ...decode(row),
        ...(actionTypes.includes(row.kind) ? { delivered: !!row.delivered, acknowledged: !!row.acknowledged } : {}),
      }));
    return {
      task_id: taskId,
      status: task.status,
      cancellation: task.cancellation,
      subagent_name: task.subagentName,
      progress_note: task.progressNote,
      handoff: task.handoff,
      control: done(task) ? null : controlState(store, taskId),
      events,
      next_id: events.at(-1)?.id ?? after,
      more: rows.length > limit,
    };
  }
  if (done(task) || !actionTypes.includes(action)) throw Error('Task unavailable or closed.');
  const key = args.idempotency_key;
  let fingerprint;
  if (key !== undefined) {
    if (typeof key !== 'string' || !key.trim() || key.length > 128) throw Error('Invalid idempotency_key.');
    fingerprint = createHash('sha256')
      .update(JSON.stringify([action, args.message, args.reason, args.stop_running === true, args.attachments]))
      .digest('hex');
    const prior = store.db
      .prepare('SELECT fingerprint,control_id FROM task_control_requests WHERE task_id=? AND request_key=?')
      .get(taskId, key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw Error('Conflicting idempotency_key.');
      return {
        task_id: taskId,
        action,
        control_id: prior.control_id,
        replayed: true,
        control: controlState(store, taskId),
      };
    }
  }
  const state = controlState(store, taskId);
  if (state.pending >= 64 && (action === 'message' || action === 'steer'))
    throw Error('Too many unacknowledged messages.');
  if (action === 'pause' && state.paused) throw Error('Already paused.');
  if (action === 'resume' && !state.paused) throw Error('Task is not paused.');
  const message = action === 'pause' ? args.reason : args.message;
  if (message !== undefined && (typeof message !== 'string' || !message.trim() || message.length > 8192))
    throw Error('Expected 1..8192 characters.');
  const media = action === 'message' ? snapshotMedia(args.attachments, task, config) : [];
  if ((action === 'steer' || action === 'message') && !message && !media.length)
    throw Error('A message or attachment is required.');
  const detail = { message: message ?? null };
  if (action === 'pause') detail.stop_running = args.stop_running === true;
  if (media.length)
    detail.attachments = media.map(({ filename, mime_type, sha256, bytes }) => ({
      filename,
      mime_type,
      sha256,
      bytes,
    }));
  const controlId = atomic(store, () => {
    const value = appendEvent(store, taskId, action, detail, media);
    if (key)
      store.db
        .prepare('INSERT INTO task_control_requests(task_id,request_key,fingerprint,control_id) VALUES(?,?,?,?)')
        .run(taskId, key, fingerprint, value);
    return value;
  });
  const stopped = detail.stop_running ? await cancelTaskCommands(taskId, { preserveJobs: true }) : 0;
  const notification = await notifyControl(store, config, task, action, controlId);
  return {
    task_id: taskId,
    control_id: controlId,
    action,
    stopped,
    notification,
    control: controlState(store, taskId),
  };
}
