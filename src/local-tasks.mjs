// Local MCP Tasks extension (2026-07-28). The existing task database is the
// source of truth. A stream is disposable and carries no authority of its own.
import { taskVersion, localVersions, version } from './protocol.mjs';
import { localInstructions } from './event-routing.mjs';

const ns = 'io.modelcontextprotocol/';
const extension = ns + 'tasks';
const subscriptions = ns + 'subscriptionId';
const capabilities = { extensions: { [extension]: {} } };
const augmented = new Set(['dot_dispatch', 'dot_dispatch_group', 'dot_followup']);
const operations = new Set(['tasks/get', 'tasks/update', 'tasks/cancel']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const terminal = status => ['completed', 'failed', 'cancelled'].includes(status);
const MAX_STREAMS = 128;
const MAX_IDS = 64;

// Header values are ASCII for all our tools and IDs. Also accept their
// sentinel-encoded representation when it decodes to exactly that same value.
function matches(header, value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    (header === value || header === '=?base64?' + Buffer.from(value).toString('base64') + '?=');
}

function watchStream({ res, id, handles, read, streams, scheduler }) {
  const meta = { [subscriptions]: id };
  const lastWarning = new Map();
  let heartbeat, unsubscribe;
  function close() {
    if (!streams.delete(close)) return;
    clearInterval(heartbeat);
    unsubscribe?.();
    if (!res.destroyed && !res.writableEnded) {
      write({ jsonrpc: '2.0', id, result: { resultType: 'complete', _meta: meta } });
      res.end();
    }
  }
  function write(message) {
    res.write('data: ' + JSON.stringify(message) + '\n\n');
  }
  function send(method, params) {
    write({ jsonrpc: '2.0', method, params: { ...params, _meta: meta } });
  }
  function check(changed) {
    if (res.destroyed || res.writableEnded) return close();
    try {
      for (const [handle, members] of handles) {
        if (changed && !members.includes(changed)) continue;
        const state = read(handle);
        if (state.status === 'working') {
          // Ordinary progress and member completions never interrupt the caller.
          const warning = state.statusMessage;
          const repeated = lastWarning.get(handle) === warning;
          lastWarning.set(handle, warning);
          if (!warning || repeated) continue;
        } else {
          handles.delete(handle);
        }
        send('notifications/tasks', state);
      }
      if (!handles.size) close();
    } catch {
      // A stale connection cannot affect a committed task. Reconnect via tasks/get.
      res.destroy();
      close();
    }
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'MCP-Protocol-Version': taskVersion,
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });
  streams.add(close);
  res.once('close', close);
  res.once('error', close);
  heartbeat = setInterval(() => {
    if (res.destroyed || res.writableEnded || res.writableNeedDrain) return close();
    res.write(':\n\n');
  }, 15000);
  heartbeat.unref();
  unsubscribe = scheduler.observe(check);
  send('notifications/subscriptions/acknowledged', { notifications: { taskIds: [...handles.keys()] } });
  // Register first, then read. This covers both late subscribers and restarts.
  check();
}

export function localTasks({ store, team, call }) {
  const { db, scheduler } = store;
  const streams = new Set();
  let closing = false;
  const owner = db.prepare('SELECT 1 FROM local_task_handles WHERE handle=? AND client=?');
  const members = db.prepare('SELECT task_id FROM task_group_members WHERE group_id=? ORDER BY rowid');
  const group = db.prepare('SELECT created_at,cancelled_at FROM task_groups WHERE group_id=?');
  // Never load submissions, workspace audit, attachments, tokens or user text
  // into notifications. Clients explicitly collect results for final review.
  const brief = db.prepare(`SELECT t.task_id,t.status,t.created_at,t.updated_at,t.policy_ok,
    (SELECT json_extract(a.evidence,'$.ok') FROM acceptance_attempts a
      WHERE a.task_id=t.task_id ORDER BY a.attempt DESC LIMIT 1) AS verification_ok
    FROM tasks t WHERE t.task_id=?`);
  const ids = handle => handle.startsWith('group_') ? members.all(handle).map(m => m.task_id) : [handle];
  function read(handle) {
    const info = handle.startsWith('group_') && group.get(handle);
    const tasks = ids(handle).map(id => brief.get(id));
    const state = {
      taskId: handle, status: 'working', createdAt: info?.created_at ?? tasks[0].created_at,
      lastUpdatedAt: tasks.map(t => t.updated_at).sort().at(-1), ttlMs: null, pollIntervalMs: 45000,
    };
    if (!tasks.every(t => terminal(t.status))) {
      const blocked = tasks.find(t => !terminal(t.status) && scheduler.blocked(t.task_id));
      if (blocked) state.statusMessage = 'Check delivery with dot_status for ' + blocked.task_id + ' before retrying.';
      return state;
    }
    if (info ? info.cancelled_at : tasks[0].status === 'cancelled') {
      return { ...state, status: 'cancelled' };
    }
    const finished = tasks.map(t => ({
      task_id: t.task_id, status: t.status,
      policy_ok: t.policy_ok === null ? null : Boolean(t.policy_ok),
      verification_ok: t.verification_ok === null ? null : Boolean(t.verification_ok),
    }));
    const failed = finished.some(t => t.status !== 'completed' || t.policy_ok === false || t.verification_ok === false);
    const result = info ? { group_id: handle, status: failed ? 'failed' : 'completed', finished } : finished[0];
    // Worker rejection is a tool-level error, not a JSON-RPC transport failure.
    return { ...state, status: 'completed', result: {
      content: [{ type: 'text', text: JSON.stringify({ ...result, next: 'dot_result' }) }], isError: failed,
    } };
  }

  async function handle(req, res, msg, client, reply) {
    const { id, method, params } = msg ?? {};
    const validId = typeof id === 'string' || Number.isSafeInteger(id);
    const headers = req.headers;
    const meta = params?._meta;
    const caps = meta?.[ns + 'clientCapabilities'];
    const enabled = object(caps?.extensions?.[extension]);
    const error = (code, message, data, status = 400) =>
      reply(status, { jsonrpc: '2.0', id: validId ? id : null, error: { code, message, data } });
    const result = data => reply(200, { jsonrpc: '2.0', id, result: { resultType: 'complete', ...data } });
    const owns = handle => typeof handle === 'string' && /^(task|group)_[a-f0-9]{32}$/.test(handle) &&
      Boolean(owner.get(handle, client));
    if (!validId || msg?.jsonrpc !== '2.0' || typeof method !== 'string' || !object(params))
      return error(-32600, 'Expected a single JSON-RPC request with an ID.');
    if (!object(caps) || !meta[ns + 'protocolVersion'])
      return error(-32602, 'Provide protocolVersion and clientCapabilities in request _meta.');
    if (headers['mcp-protocol-version'] !== taskVersion || meta[ns + 'protocolVersion'] !== taskVersion ||
        !matches(headers['mcp-method'], method) ||
        (method === 'tools/call' && !matches(headers['mcp-name'], params.name)) ||
        (operations.has(method) && !matches(headers['mcp-name'], params.taskId)))
      return error(-32020, 'Missing or mismatched MCP headers.');
    if (method === 'server/discover') {
      return result({
        supportedVersions: [taskVersion, ...localVersions], capabilities: { tools: {}, ...capabilities },
        _meta: { [ns + 'serverInfo']: { name: 'dot-bridge-local', version } },
        instructions: localInstructions('dot'),
      });
    }
    if (operations.has(method) || method === 'subscriptions/listen') {
      if (method === 'subscriptions/listen' && params.notifications?.taskIds === undefined)
        return error(-32602, 'Only taskIds subscriptions are available.');
      if (!enabled) return error(-32021, 'Missing Tasks capability.', { requiredCapabilities: capabilities });
      if (method === 'subscriptions/listen') {
        const requested = params.notifications?.taskIds;
        if (!Array.isArray(requested) || !requested.length || requested.length > MAX_IDS ||
            new Set(requested).size !== requested.length || !requested.every(owns))
          return error(-32602, 'Provide 1–64 distinct task handles owned by this client.');
        if (!headers.accept?.toLowerCase().includes('text/event-stream'))
          return error(-32602, 'Accept text/event-stream to subscribe.', undefined, 406);
        if (closing || streams.size >= MAX_STREAMS) return error(-32000, 'Stream unavailable.', undefined, 503);
        const handles = new Map(requested.map(handle => [handle, ids(handle)]));
        if ([...handles.values()].flat().length > MAX_IDS) return error(-32602, 'At most 64 tasks per stream.');
        return watchStream({ res, id, handles, read, streams, scheduler });
      }
      const key = params.taskId;
      if (!owns(key)) return error(-32602, 'Unknown task handle.');
      if (method === 'tasks/get') return result(read(key));
      if (method === 'tasks/update') {
        if (!object(params.inputResponses)) return error(-32602, 'Expected inputResponses.');
        // No input requests were issued. Unsolicited input is never steering.
        return result({});
      }
      if (read(key).status === 'working') {
        if (key.startsWith('group_')) await team.call('dot_group_cancel', { group_id: key });
        else await team.call('dot_cancel', { task_id: key });
      }
      return result({});
    }
    if (method === 'tools/call' && enabled && augmented.has(params.name)) {
      if (!object(params.arguments)) return error(-32602, 'Expected tool arguments.');
      try {
        const key = await team.call(params.name, params.arguments, client);
        const { result: ignored, ...handle } = read(key);
        return result({ ...handle, resultType: 'task' });
      } catch (err) {
        return result({ isError: true, content: [{ type: 'text', text: err.message }] });
      }
    }
    if (!['tools/list','tools/call','ping'].includes(method))
      return error(-32601, 'Method not found.', undefined, 404);
    const response = await call(msg);
    if (response.error) return reply(response.error.code === -32601 ? 404 : 400, response);
    return result(response.result);
  }
  return {
    handle,
    close() {
      closing = true;
      for (const close of [...streams]) close();
    },
  };
}
