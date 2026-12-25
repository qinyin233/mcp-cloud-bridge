import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createBridgeServer } from '../src/server.mjs';

const version = '2026-07-28';
const extension = 'io.modelcontextprotocol/tasks';
const capabilities = 'io.modelcontextprotocol/clientCapabilities';
const protocol = 'io.modelcontextprotocol/protocolVersion';
const subscription = 'io.modelcontextprotocol/subscriptionId';
const key = () => randomBytes(32).toString('hex');
const call = (name, args) => ({ name, arguments: args });
const dispatch = call('dot_dispatch', { prompt: 'private test prompt', caller_mode: 'readonly' });
const content = result => JSON.parse(result.content[0].text);
const privateOutput = 'private output that belongs in dot_result only';

async function* frames(body) {
  const input = Readable.fromWeb(body);
  try {
    const lines = createInterface({ input, crlfDelay: Infinity });
    let data = [];
    for await (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      if (line === '' && data.length) {
        yield JSON.parse(data.join('\n'));
        data = [];
      }
    }
  } finally {
    input.destroy();
  }
}

// Use real HTTP on two ephemeral loopback ports. Never open an installed bridge's database.
async function setup(t, persistent = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-tasks-'));
  const tokens = { owner: key(), other: key() };
  const secret = key();
  let bridge, local, remote, id = 0;
  const stopped = new AbortController();
  t.after(async () => {
    stopped.abort();
    await bridge?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function start() {
    const env = Object.entries(process.env).filter(([name]) => name.startsWith('DOT_BRIDGE_'));
    try {
      for (const [name] of env) delete process.env[name];
      bridge = createBridgeServer({
        skipPersistConfig: true, host: '127.0.0.1', localPort: 0, dotPort: 0,
        bridgeSecret: secret, localTokens: tokens, allowedWorkspaceRoots: [root],
        dbPath: persistent ? path.join(root, 'tasks.db') : ':memory:',
        security: { trustLocalProxy: false, expectedPublicHost: '' },
        defaultModel: 'test', defaultReasoningEffort: 'max', log: () => {},
      });
    } finally {
      for (const [name, value] of env) process.env[name] = value;
    }
    const addresses = await bridge.start();
    local = 'http://127.0.0.1:' + addresses.local.port + '/agy/mcp';
    remote = 'http://127.0.0.1:' + addresses.dot.port + '/dot/' + secret + '/mcp';
  }
  await start();

  async function post(method, params = {}, options = {}) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (!options.worker) headers.Authorization = 'Bearer ' + tokens[options.client ?? 'owner'];
    if (!options.legacy) {
      headers['MCP-Protocol-Version'] = version;
      headers['Mcp-Method'] = method;
      if (method === 'tools/call') headers['Mcp-Name'] = params.name;
      if (method.startsWith('tasks/')) headers['Mcp-Name'] = params.taskId;
      params = {
        _meta: {
          [protocol]: version,
          [capabilities]: options.plain ? {} : { extensions: { [extension]: {} } },
        },
        ...params,
      };
    }
    Object.assign(headers, options.headers);
    if (options.remove) delete headers[options.remove];
    const request = { jsonrpc: '2.0', id: options.id ?? ++id, method, params };
    return fetch(options.worker ? remote : local, {
      method: 'POST', headers, body: JSON.stringify(request),
      signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(10000)]),
    });
  }
  async function rpc(method, params, options) {
    const response = await post(method, params, options);
    assert.equal(response.status, 200, method);
    const obj = await response.json();
    assert.equal(obj.error, undefined);
    if (!options?.legacy) assert.ok(['complete', 'task'].includes(obj.result.resultType));
    return obj.result;
  }
  const send = (name, args) => rpc('tools/call', call(name, args));
  const get = taskId => rpc('tasks/get', { taskId });
  async function worker(name, args) {
    const result = await rpc('tools/call', call(name, args), { worker: true, legacy: true });
    assert.equal(result.isError, false, name);
    return content(result);
  }
  async function claim(task_id) {
    const { submit_token } = await worker('get_local_task', { task_id, claim_id: key() });
    assert.ok(submit_token);
    return { task_id, submit_token };
  }
  async function finish(auth, status = 'completed') {
    const r = await worker('submit_task_result', {
      ...auth, status, submitted_by: 'subagent', subagent_name: '/root/test_worker',
      reused_subagent: false, actual_model: 'test', actual_effort: 'max', raw_result: privateOutput,
      ...(status === 'failed' ? { error: 'test failure' } : {}),
    });
    assert.equal(r.accepted, true);
  }
  async function listen(taskIds, requestId = ++id) {
    const socketClosed = new Promise(resolve =>
      bridge.localServer.once('request', (_, response) => response.once('close', resolve)));
    const response = await post('subscriptions/listen', { notifications: { taskIds } }, { id: requestId });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const stream = frames(response.body);
    const { value: ack } = await stream.next();
    assert.equal(ack.method, 'notifications/subscriptions/acknowledged');
    assert.equal(ack.params._meta[subscription], requestId);
    assert.deepEqual(ack.params.notifications.taskIds.slice().sort(), taskIds.slice().sort());
    return {
      async disconnect() { await stream.return(); await socketClosed; },
      async drain(expected = taskIds) {
        const events = [];
        const hints = new Set();
        let closed = false;
        for await (const event of stream) {
          assert.equal(closed, false, 'no data after final response');
          if (event.id !== undefined) {
            assert.equal(event.id, requestId);
            assert.equal(event.result.resultType, 'complete');
            assert.equal(event.result._meta[subscription], requestId);
            closed = true;
            continue;
          }
          assert.equal(event.method, 'notifications/tasks');
          const task = event.params;
          assert.equal(task._meta[subscription], requestId);
          assert.ok(taskIds.includes(task.taskId));
          assert.doesNotMatch(JSON.stringify(task), /private |submit_token|raw_result|workspace_commands|workspace_writes/);
          if (task.status === 'working') {
            // No external webhook in this fixture. A single delivery warning is allowed.
            assert.ok(task.statusMessage && !hints.has(task.taskId));
            hints.add(task.taskId);
          } else events.push(task);
        }
        assert.equal(closed, true);
        assert.deepEqual(events.map(e => e.taskId).sort(), expected.slice().sort(), 'one terminal event per ID');
        return events;
      },
    };
  }
  return {
    post, rpc, send, get, worker, claim, finish, listen,
    tasks: () => bridge.store.listTasks(),
    async restart() { await bridge.stop(); bridge = null; await start(); },
  };
}

test('local discovery advertises Tasks, negotiated per request without changing legacy calls', async t => {
  const { rpc, get, post, tasks } = await setup(t);
  const info = await rpc('server/discover', {}, { plain: true });
  assert.ok(info.supportedVersions.includes(version));
  assert.deepEqual(info.capabilities.extensions[extension], {});
  assert.equal((await rpc('tools/list')).resultType, 'complete');
  const handle = await rpc('tools/call', dispatch);
  assert.equal(handle.resultType, 'task');
  assert.match(handle.taskId, /^task_/);
  assert.equal(handle.status, 'working');
  assert.ok(Number.isFinite(Date.parse(handle.createdAt)));
  assert.ok(Number.isFinite(Date.parse(handle.lastUpdatedAt)));
  assert.ok(handle.ttlMs === null || Number.isInteger(handle.ttlMs));
  const state = await get(handle.taskId);
  assert.equal(state.resultType, 'complete');
  assert.equal(state.status, 'working');
  assert.equal(state.taskId, handle.taskId);
  assert.equal(state.result, undefined);
  for (const opts of [{ plain: true }, { legacy: true }]) {
    const immediate = await rpc('tools/call', dispatch, opts);
    assert.notEqual(immediate.resultType, 'task');
    assert.match(content(immediate).task_id, /^task_/);
  }
  assert.equal(tasks().length, 3);
  for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel', 'subscriptions/listen']) {
    const params = method === 'subscriptions/listen'
      ? { notifications: { taskIds: [handle.taskId] } }
      : { taskId: handle.taskId, inputResponses: {} };
    const res = await post(method, params, { plain: true });
    assert.equal(res.status, 400);
    const { error } = await res.json();
    assert.equal(error.code, -32021);
    assert.deepEqual(error.data.requiredCapabilities.extensions[extension], {});
  }
  assert.equal((await get(handle.taskId)).status, 'working');
  const updated = await rpc('tasks/update', { taskId: handle.taskId, inputResponses: {} });
  assert.equal(updated.resultType, 'complete');
});

test('unknown protocol versions advertise supported versions and unrelated subscriptions do not require Tasks', async t => {
  const { post, tasks } = await setup(t);
  const invalid = await post('tools/call', dispatch, { headers: { 'MCP-Protocol-Version': '2030-01-01' } });
  assert.equal(invalid.status, 400);
  const { error } = await invalid.json();
  assert.equal(error.code, -32022);
  assert.equal(error.data.requested, '2030-01-01');
  assert.ok(error.data.supported.includes(version));
  const unsupported = await post('subscriptions/listen', { notifications: { toolsListChanged: true } }, { plain: true });
  assert.equal((await unsupported.json()).error.code, -32602);
  assert.equal(tasks().length, 0);
});

test('modern method, version and routing headers are validated before dispatch or cancellation', async t => {
  const { post, rpc, get, tasks } = await setup(t);
  for (const options of [
    { remove: 'Mcp-Method' }, { remove: 'Mcp-Name' }, { remove: 'MCP-Protocol-Version' },
    { headers: { 'Mcp-Method': 'ping' } }, { headers: { 'Mcp-Name': 'dot_result' } },
    { headers: { 'MCP-Protocol-Version': '2025-11-25' } },
  ]) {
    const r = await post('tools/call', dispatch, options);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, -32020);
  }
  const invalid = await post('tools/call', { ...dispatch, _meta: { [protocol]: version } });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, -32602);
  assert.equal(tasks().length, 0);
  const { taskId } = await rpc('tools/call', dispatch);
  const mismatch = await post('tasks/cancel', { taskId }, { headers: { 'Mcp-Name': 'another' } });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error.code, -32020);
  assert.equal((await get(taskId)).status, 'working');
});

test('subscription is silent during progress, then reports one compact completion and supports late listeners', async t => {
  const { rpc, send, claim, finish, get, listen, worker } = await setup(t);
  const { taskId } = await rpc('tools/call', dispatch);
  const auth = await claim(taskId);
  const active = await listen([taskId], 'string-id');
  for (let n = 1; n <= 3; n++) await worker('update_task_progress', { ...auth, note: 'private progress ' + n });
  assert.equal((await get(taskId)).status, 'working');
  await finish(auth);
  const [event] = await active.drain();
  assert.equal(event.status, 'completed');
  assert.equal(content(event.result).task_id, taskId);
  assert.equal(content(event.result).status, 'completed');
  assert.deepEqual((await get(taskId)).result, event.result);
  assert.deepEqual((await (await listen([taskId])).drain())[0].result, event.result);
  assert.equal(content(await send('dot_result', { task_id: taskId })).raw_result, privateOutput);
  const next = await send('dot_followup', { prompt: 'keep going', parent_task_id: taskId, continuation_mode: 'fresh' });
  assert.equal(next.resultType, 'task');
  assert.notEqual(next.taskId, taskId);
  await finish(await claim(next.taskId), 'failed');
  const failure = await get(next.taskId);
  assert.equal(failure.status, 'completed', 'worker failure is a tool error, not a JSON-RPC failure');
  assert.equal(failure.result.isError, true);
  assert.equal(content(failure.result).status, 'failed');
  assert.deepEqual((await (await listen([next.taskId])).drain())[0].result, failure.result);
});

test('only the authenticated creator can observe, update or cancel a Tasks handle', async t => {
  const { rpc, get, post, listen } = await setup(t);
  const { taskId } = await rpc('tools/call', dispatch);
  for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel', 'subscriptions/listen']) {
    const params = method === 'subscriptions/listen'
      ? { notifications: { taskIds: [taskId] } }
      : { taskId, inputResponses: {} };
    const r = await post(method, params, { client: 'other' });
    assert.match(r.headers.get('content-type'), /^application\/json/);
    assert.equal((await r.json()).error.code, -32602);
  }
  const unknown = await post('tasks/get', { taskId: 'task_' + '0'.repeat(32) });
  assert.equal((await unknown.json()).error.code, -32602);
  assert.equal((await get(taskId)).status, 'working');
  const active = await listen([taskId]);
  assert.equal((await rpc('tasks/cancel', { taskId })).resultType, 'complete');
  assert.equal((await active.drain())[0].status, 'cancelled');
  assert.equal((await get(taskId)).status, 'cancelled');
});

test('multiple task IDs and a group notify only when each subscribed handle reaches its terminal state', async t => {
  const { rpc, send, get, listen, claim, finish } = await setup(t);
  const group = await send('dot_dispatch_group', {
    tasks: [{ key: 'one', prompt: 'first' }, { key: 'two', prompt: 'second' }],
  });
  assert.equal(group.resultType, 'task');
  assert.match(group.taskId, /^group_/);
  const args = { group_id: group.taskId };
  const members = content(await send('dot_group_status', args)).tasks;
  const first = await claim(members[0].task_id);
  const second = await claim(members[1].task_id);
  const solo = await rpc('tools/call', dispatch);
  const active = await listen([group.taskId, solo.taskId]);
  await finish(first);
  assert.equal((await get(group.taskId)).status, 'working');
  await rpc('tasks/cancel', { taskId: solo.taskId });
  await finish(second);
  const events = await active.drain();
  assert.equal(events.find(e => e.taskId === solo.taskId).status, 'cancelled');
  const done = events.find(e => e.taskId === group.taskId);
  assert.equal(done.status, 'completed');
  assert.equal(content(done.result).group_id, group.taskId);
  assert.equal(content(done.result).status, 'completed');
  assert.deepEqual((await get(group.taskId)).result, done.result);
});

test('disconnect abandons only the listener and durable handles survive reconnect and restart', async t => {
  const { rpc, get, claim, finish, listen, restart, post } = await setup(t, true);
  const { taskId } = await rpc('tools/call', dispatch);
  const auth = await claim(taskId);
  await (await listen([taskId])).disconnect();
  assert.equal((await get(taskId)).status, 'working');
  const closing = await listen([taskId]);
  await restart();
  await closing.drain([]);
  assert.equal((await get(taskId)).status, 'working');
  const denied = await post('tasks/get', { taskId }, { client: 'other' });
  assert.equal((await denied.json()).error.code, -32602);
  const active = await listen([taskId]);
  await finish(auth);
  assert.equal((await active.drain())[0].status, 'completed');
  await restart();
  assert.equal((await (await listen([taskId])).drain())[0].status, 'completed');
});
