import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { BridgeStore } from '../src/db.mjs';
import { createAgyMcpHandler } from '../src/mcp-agy.mjs';
import { createDotMcpHandler } from '../src/mcp-dot.mjs';
import { verifyStandardWebhookSignature } from '../src/webhooks.mjs';

const prefix = 'dot';
const provider = 'dot';
const key = () => randomBytes(24).toString('hex');

// Use the real RPC handlers and signed subscriptions, without loading any on-disk settings.
async function setup(t) {
  const store = new BridgeStore(':memory:');
  t.after(() => store.close());
  const config = {
    defaultProvider: provider,
    enabledProviders: new Map([[provider, true]]),
    providers: { [provider]: {} },
    defaultModel: 'test',
    defaultReasoningEffort: 'max',
    allowLocalWebhook: true,
    webhookMaxRetries: 0,
    security: {},
  };
  const local = createAgyMcpHandler({ store, config });
  const remote = createDotMcpHandler({ store, config });
  async function rpc(handler, method, params = {}) {
    const r = await handler({ jsonrpc: '2.0', id: 1, method, params }, { provider });
    assert.equal(r.error, undefined);
    return r.result;
  }
  async function tool(handler, name, args, expectError = false) {
    const result = await rpc(handler, 'tools/call', { name, arguments: args });
    const data = JSON.parse(result.content[0].text);
    assert.equal(!!result.isError, expectError, name + ': ' + (data.error || 'unexpected outcome'));
    return data;
  }
  const send = (name, args, expectError) => tool(local, prefix + '_' + name, args, expectError);
  const use = (name, args, expectError) => tool(remote, name, args, expectError);
  const events = [];
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = http.createServer(async (req, res) => {
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    const valid = verifyStandardWebhookSignature({
      secret,
      rawBody,
      webhookId: req.headers['webhook-id'],
      timestampSec: req.headers['webhook-timestamp'],
      signatureHeader: req.headers['webhook-signature'],
    });
    if (!valid) return res.writeHead(401).end();
    const event = JSON.parse(rawBody);
    if (event.type === 'verification')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ challenge: event.challenge }));
    events.push(event);
    res.writeHead(204).end();
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => new Promise((resolve) => receiver.close(resolve)));
  const subscribe = (name, channel) =>
    rpc(remote, 'events/subscribe', {
      name: 'local_task.' + name,
      arguments: channel ? { channel } : {},
      delivery: { mode: 'webhook', url: 'http://127.0.0.1:' + receiver.address().port + '/hook', secret },
    });
  return { store, local, remote, rpc, events, subscribe, send, use };
}

test('explicit model and effort reach the signed event, claim, result and subsequent turns', async t => {
  const { send, use, subscribe, events } = await setup(t);
  await subscribe('created');
  const sol = 'gpt-6.2-sol';
  const first = await send('dispatch', { prompt: 'calculate', model: sol, reasoning_effort: 'high' });
  const claim = async (task, model, effort) => {
    assert.deepEqual([task.required_model, task.required_effort], [model, effort]);
    const data = events.find(e => e.data.task_id === task.task_id)?.data;
    assert.deepEqual([data.required_model, data.required_effort], [model, effort]);
    const { execution_contract: contract, submit_token } = await use('get_local_task', {
      task_id: task.task_id, claim_id: key(),
    });
    assert.deepEqual([contract.required_model, contract.required_reasoning_effort], [model, effort]);
    assert.equal(contract.forbid_silent_downgrade, true);
    return { task_id: task.task_id, submit_token };
  };
  const finish = (auth, actual_model, actual_effort) => use('submit_task_result', {
    ...auth, status: 'completed', raw_result: 'done', actual_model, actual_effort,
    submitted_by: 'subagent', subagent_name: '/root/test_worker', reused_subagent: false,
  });
  const firstAuth = await claim(first, sol, 'high');
  assert.equal((await finish(firstAuth, sol, 'high')).policy_ok, true);
  const follow = await send('followup', {
    parent_task_id: first.task_id, prompt: 'continue', reasoning_effort: 'max', continuation_mode: 'fresh',
  });
  const followAuth = await claim(follow, sol, 'max');
  assert.equal((await finish(followAuth, sol, 'max')).policy_ok, true);
  const next = await send('followup', {
    parent_task_id: follow.task_id, prompt: 'switch', model: 'gpt-6.2-astra', continuation_mode: 'fresh',
  });
  const nextAuth = await claim(next, 'gpt-6.2-astra', 'max');
  await finish(nextAuth, sol, 'low');
  const result = await send('result', { task_id: next.task_id });
  assert.equal(result.policy_ok, false);
  assert.match(result.policy_warning, /Model mismatch/);
  assert.match(result.policy_warning, /Reasoning effort mismatch/);
});

test('task group members can independently override the selected model and reasoning effort', async t => {
  const { send, use } = await setup(t);
  const { tasks } = await send('dispatch_group', {
    model: 'gpt-6.2-sol', reasoning_effort: 'max',
    tasks: [
      { key: 'inherit', prompt: 'first' },
      { key: 'model', prompt: 'second', model: 'gpt-6.2-astra' },
      { key: 'effort', prompt: 'third', reasoning_effort: 'medium' },
    ],
  });
  const choices = [];
  for (const { task_id } of tasks) {
    const { execution_contract: c } = await use('get_local_task', { task_id, claim_id: key() });
    choices.push([c.required_model, c.required_reasoning_effort]);
  }
  assert.deepEqual(choices, [['gpt-6.2-sol', 'max'], ['gpt-6.2-astra', 'max'], ['gpt-6.2-sol', 'medium']]);
});

test('dispatcher and worker identify their roles and advertise disjoint tools', async (t) => {
  const { local, remote, rpc } = await setup(t);
  const main = await rpc(local, 'initialize');
  const cloud = await rpc(remote, 'initialize');
  assert.match(main.instructions, /^Local dispatcher.*dot_dispatch.*without a task_id/i);
  assert.match(cloud.instructions, /^Remote worker.*cannot dispatch.*dot_dispatch/i);
  assert.doesNotMatch(cloud.instructions, /127\.0\.0\.1|localhost|\/agy\/mcp/);

  const tools = async handler => new Map((await rpc(handler, 'tools/list')).tools.map(tool => [tool.name, tool]));
  const dispatcher = await tools(local);
  const worker = await tools(remote);
  for (const name of dispatcher.keys()) assert.ok(!worker.has(name), name);
  for (const name of ['dot_dispatch', 'dot_dispatch_group', 'dot_subscriptions']) assert.ok(dispatcher.has(name), name);
  for (const name of ['get_local_task', 'workspace_run_command', 'submit_task_result']) assert.ok(worker.has(name), name);
  const dispatch = dispatcher.get('dot_dispatch');
  assert.match(dispatch.description, /local dispatcher.*without a task_id/i);
  assert.ok(!dispatch.inputSchema.required.includes('task_id'));
  assert.match(worker.get('get_local_task').description, /remote worker.*cannot dispatch.*dot_dispatch/i);
});

test('wrong endpoint calls explain dispatch without exposing or changing tasks', async (t) => {
  const { store, rpc, local, send, use } = await setup(t);
  const hint = await use('dot_dispatch', { prompt: 'do not create' }, true);
  assert.match(hint.error, /remote worker.*cannot dispatch.*dot_dispatch/i);
  assert.equal(store.listTasks().length, 0);
  const { task_id } = await send('dispatch', { prompt: 'unclaimed' });
  for (const name of ['dot_dispatch', 'dot_dispatch_group', 'dot_followup', 'dot_subscriptions']) {
    assert.deepEqual(await use(name, { task_id }, true), hint);
    assert.deepEqual(await use(name, { task_id: 'missing' }, true), hint);
  }
  for (const name of ['get_local_task', 'workspace_run_command', 'submit_task_result']) {
    const wrong = await rpc(local, 'tools/call', { name, arguments: { task_id } });
    assert.equal(wrong.isError, true);
    assert.match(JSON.parse(wrong.content[0].text).error, /local dispatcher.*dot_dispatch/i);
    assert.match((await use(name, {}, true)).error, /local_task\.created.*dot_dispatch/i);
    assert.equal((await use(name, { task_id: 'missing' }, true)).error, 'Task unavailable.');
  }
  assert.equal(store.listTasks().length, 1);
  assert.equal(store.getTask(task_id).status, 'queued');
});

test('both MCP clients receive event routing and claim retry instructions on connection', async (t) => {
  const { local, remote, rpc } = await setup(t);
  const main = await rpc(local, 'initialize');
  for (const tool of ['subscriptions', 'progress'])
    assert.ok(main.instructions?.includes(prefix + '_' + tool), tool);
  const cloud = await rpc(remote, 'initialize');
  const routes = ['local_task.created', 'local_task.control', 'local_task.cancelled'];
  for (const term of [...routes, 'get_task_control', 'claim_id', 'task_id'])
    assert.ok(cloud.instructions?.includes(term), term);
  const claim = (await rpc(remote, 'tools/list')).tools.find((tool) => tool.name === 'get_local_task');
  for (const key of ['task_id', 'claim_id', 'submit_token']) assert.ok(claim.inputSchema.properties[key]);
});

test('coverage matches actual routes by principal and channel without counting inactive or just-expired subscriptions', async (t) => {
  const { store, rpc, local, remote, subscribe, send, events } = await setup(t);
  const tool = (await rpc(local, 'tools/list')).tools.find(x => x.name === prefix + '_subscriptions');
  for (const field of ['provider', 'channel', 'include_inactive']) assert.ok(tool.inputSchema.properties[field]);
  await subscribe('created');
  await subscribe('created', 'team');
  await subscribe('control', 'team');
  const cancelled = await subscribe('cancelled');
  const expired = await subscribe('control');
  await rpc(remote, 'events/unsubscribe', { id: cancelled.id });
  store.db.prepare('UPDATE subscriptions SET refresh_before=? WHERE id=?')
    .run(new Date(Date.now() - 1000).toISOString(), expired.id);
  store.upsertSubscription({
    id: 'other', principal: 'different-owner', eventName: 'local_task.control',
    secret: key(), callbackUrl: 'https://other.invalid/hook', refreshBefore: null,
  });

  const defaults = await send('subscriptions', { include_inactive: true });
  assert.equal(defaults.active_count, 4);
  assert.equal(defaults.subscriptions.length, 6);
  assert.equal(defaults.subscriptions.find(x => x.id === expired.id).expired, true);
  assert.equal(defaults.coverage.provider, provider);
  assert.equal(defaults.coverage.channel, null);
  assert.deepEqual(defaults.coverage.events, {
    'local_task.created': 1, 'local_task.control': 0, 'local_task.cancelled': 0,
  });
  assert.ok(defaults.coverage.guidance.some(s => s.includes('get_task_control')));
  const { coverage } = await send('subscriptions', { provider, channel: 'team' });
  assert.deepEqual(coverage.events, {
    'local_task.created': 2, 'local_task.control': 1, 'local_task.cancelled': 0,
  });
  const { task_id } = await send('dispatch', { channel: 'team', prompt: 'Check routing.' });
  await send('message', { task_id, message: 'One reminder' });
  await send('cancel', { task_id });
  for (const [name, count] of Object.entries(coverage.events))
    assert.equal(events.filter(e => e.name === name).length, count, name);
  await send('subscriptions', { provider: 'disabled-provider' }, true);
  await send('subscriptions', { channel: 7 }, true);
});

test('all three signed notifications conform to events/list, including a task without optional fields', async (t) => {
  const { remote, rpc, events, subscribe, send } = await setup(t);
  const definitions = (await rpc(remote, 'events/list')).events;
  for (const name of ['created', 'control', 'cancelled']) await subscribe(name);
  const { task_id } = await send('dispatch', { prompt: 'first turn' });
  await send('message', { task_id, message: 'more context' });
  await send('cancel', { task_id });
  assert.deepEqual(events.map((e) => e.name), ['local_task.created', 'local_task.control', 'local_task.cancelled']);
  for (const { name, data } of events) {
    const schema = definitions.find((d) => d.name === name).payloadSchema;
    assert.equal(data.task_id, task_id);
    for (const field of schema.required) assert.ok(Object.hasOwn(data, field), name + '.' + field);
    for (const [field, value] of Object.entries(data)) {
      const type = value === null ? 'null' : Number.isInteger(value) ? 'integer' : typeof value;
      const declared = schema.properties[field]?.type;
      assert.ok([declared].flat().includes(type), name + '.' + field + ' received ' + type);
    }
  }
  assert.match(events[0].data.dispatch_hint, /claim_id/);
  assert.match(events[1].data.control_hint, /get_task_control/);
  assert.match(events[2].data.cancel_hint, /task_id/);
  assert.deepEqual(events[2].data.cancellation, {
    revoked_at: events[2].data.cancelled_at, stop_state: 'no_commands',
    commands_targeted: 0, commands_stopped_at: null,
  });
});

test('control arrives before creation, repeated creation recovers one claim and never crosses tasks', async (t) => {
  const { send, use, events, subscribe } = await setup(t);
  await subscribe('control');
  const { task_id, webhook_push } = await send('dispatch', { prompt: 'first' });
  assert.equal(webhook_push.attempted, 0);
  const steer = await send('steer', { task_id, message: 'read this first' });
  assert.equal(events[0].data.control_id, steer.control_id);
  await subscribe('created');
  await send('redeliver', { task_id });
  await send('redeliver', { task_id });
  assert.deepEqual(events.map((e) => e.name), ['local_task.control', 'local_task.created', 'local_task.created']);
  assert.ok(events.every((e) => e.data.task_id === task_id));
  const request = { task_id, claim_id: key() };
  const first = await use('get_local_task', request);
  const retry = await use('get_local_task', request);
  assert.ok(first.submit_token);
  assert.equal(retry.submit_token, first.submit_token);
  assert.match(retry.execution_contract.control, /get_task_control/);
  assert.match(retry.execution_contract.control, /ack_control_id/);
  assert.equal(retry.task_control.messages[0].message, 'read this first');
  assert.equal(retry.task_control.ack_through, steer.control_id);
  await use('get_local_task', { task_id }, true);
  await send('redeliver', { task_id }, true);
  const other = await send('dispatch', { prompt: 'second' });
  await use('get_local_task', { task_id: other.task_id, claim_id: key() });
  await use('get_local_task', { task_id: other.task_id, claim_id: request.claim_id }, true);
  await use('get_local_task', { task_id: other.task_id, submit_token: first.submit_token }, true);
});

for (const initial of ['queued', 'dispatched']) {
  test(`a token reread cannot take a ${initial} task or block its first claim`, async (t) => {
    const { send, use, subscribe } = await setup(t);
    const old = await send('dispatch', { prompt: 'old' });
    const stale = await use('get_local_task', { task_id: old.task_id, claim_id: key() });
    await send('cancel', { task_id: old.task_id });
    if (initial === 'dispatched') await subscribe('created');
    const { task_id } = await send('dispatch', { prompt: 'new' });
    assert.equal((await send('status', { task_id })).status, initial);

    const claim = { task_id, claim_id: key() };
    for (const args of [
      { task_id, submit_token: stale.submit_token },
      { ...claim, submit_token: stale.submit_token },
      { task_id, submit_token: '' },
    ]) {
      const denied = await use('get_local_task', args, true);
      assert.ok(!denied.prompt && !denied.submit_token && !denied.task_control);
    }
    const untouched = await send('status', { task_id });
    assert.equal(untouched.status, initial);
    assert.equal(untouched.claimed_at, null);
    const first = await use('get_local_task', claim);
    assert.ok(first.submit_token);
    const auth = { task_id, submit_token: first.submit_token };
    await use('get_local_task', { ...claim, submit_token: stale.submit_token }, true);
    await use('get_local_task', { ...auth, claim_id: key() }, true);
    await use('get_local_task', { ...claim, ...auth }, true);
    await use('update_task_progress', { ...auth, note: 'working' });
    assert.equal((await use('get_local_task', claim)).submit_token, first.submit_token);
    assert.equal((await use('get_local_task', auth)).status, 'running');
    const progress = await send('progress', { task_id });
    assert.equal(progress.events.filter(e => e.kind === 'claimed').length, 1);
    await send('cancel', { task_id });
    await use('get_local_task', claim, true);
    await use('get_local_task', auth, true);
  });
}

test('legacy callers can claim once with a task ID and reread with its token', async (t) => {
  const { send, use } = await setup(t);
  const { task_id } = await send('dispatch', { prompt: 'legacy' });
  const { submit_token } = await use('get_local_task', { task_id });
  assert.ok(submit_token);
  await use('get_local_task', { task_id }, true);
  assert.equal((await use('get_local_task', { task_id, submit_token })).prompt, 'legacy');
});

test('without matching control delivery, polling resolves the latest state and acknowledges in order', async (t) => {
  const { send, use, subscribe, events } = await setup(t);
  await subscribe('created');
  await subscribe('cancelled');
  await subscribe('control', 'other-channel');
  const { task_id } = await send('dispatch', { prompt: 'poll controls' });
  const { submit_token } = await use('get_local_task', { task_id, claim_id: key() });
  const auth = { task_id, submit_token };
  await send('pause', { task_id });
  await send('message', { task_id, message: 'new information' });
  const resume = await send('resume', { task_id });
  assert.equal(resume.notification.subscribers, 0);
  assert.deepEqual(events.map((e) => e.name), ['local_task.created']);
  await use('get_task_control', { ...auth, ack_control_id: resume.control_id }, true);
  const poll = await use('get_task_control', auth);
  assert.equal(poll.paused, false);
  assert.deepEqual(poll.messages.map((m) => m.kind), ['pause', 'message', 'resume']);
  assert.equal(poll.ack_through, resume.control_id);
  const ack = await use('get_task_control', { ...auth, ack_control_id: poll.ack_through });
  assert.equal(ack.pending, 0);
  assert.equal((await send('progress', { task_id })).events.filter((e) => e.acknowledged).length, 3);
});

test('a delayed cancellation identifies the retired task even when the next turn reuses its worker', async (t) => {
  const { send, use, events, subscribe } = await setup(t);
  await subscribe('created');
  await subscribe('cancelled');
  const worker = '/root/worker';
  const first = await send('dispatch', { prompt: 'start' });
  const claim = async (task_id) => {
    const { submit_token } = await use('get_local_task', { task_id, claim_id: key() });
    return { task_id, submit_token };
  };
  const finish = (auth, reused_subagent) => use('submit_task_result', {
    ...auth, reused_subagent, subagent_name: worker, submitted_by: 'subagent', status: 'completed',
    raw_result: 'done', actual_model: 'test', actual_effort: 'max',
  });
  await finish(await claim(first.task_id), false);
  const follow = (parent_task_id) =>
    send('followup', { parent_task_id, prompt: 'continue', continuation_mode: 'require_reuse' });
  const old = await follow(first.task_id);
  const oldAuth = await claim(old.task_id);
  await use('update_task_progress', { ...oldAuth, subagent_name: worker, note: 'working' });
  await send('cancel', { task_id: old.task_id });
  const current = await follow(old.task_id);
  const auth = await claim(current.task_id);
  await use('update_task_progress', { ...auth, subagent_name: worker, note: 'resumed' });

  // Consume the older notification only now. Session and worker name alone are ambiguous.
  const cancel = events.find((e) => e.name === 'local_task.cancelled').data;
  const created = events.at(-1).data;
  assert.equal(cancel.session_id, created.session_id);
  assert.equal(cancel.subagent_name, worker);
  assert.equal(created.target_subagent_name, worker);
  assert.equal(cancel.task_id, old.task_id);
  assert.notEqual(cancel.task_id, current.task_id);
  await send('cancel', { task_id: cancel.task_id }, true);
  await use('get_task_control', oldAuth, true);
  assert.equal((await finish(auth, true)).status, 'completed');
  assert.match(created.dispatch_hint, /claim_id/);
});
