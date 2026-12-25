import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeStore } from '../src/db.mjs';
import { controlGate, includeControls, localControl, pollControl } from '../src/control.mjs';
import { remoteSharingTools, runSharingTool, sharingSummary, sharingTools } from '../src/sharing.mjs';
import { createAgyMcpHandler as createLocalMcpHandler } from '../src/mcp-agy.mjs';
import { createDotMcpHandler as createRemoteMcpHandler } from '../src/mcp-dot.mjs';
const prefix = 'dot';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-sharing-'));
  const db = path.join(dir, 'bridge.db');
  let store = new BridgeStore(db);
  const config = {
    redactions: ['local_secret_example'],
    providers: { primary: { secret: 'provider_secret_example' } },
  };
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const group of ['one', 'two'])
    store.db
      .prepare('INSERT INTO task_groups(group_id,provider,max_parallel,created_at) VALUES(?,?,?,?)')
      .run(group, 'primary', 2, new Date().toISOString());
  function create(group, key, status = 'claimed', provider = 'primary') {
    const task = store.createTask({ prompt: 'test', provider, requiredModel: 'auto', requiredEffort: 'auto' });
    if (group)
      store.db
        .prepare("INSERT INTO task_group_members(group_id,member_key,task_id,depends_json) VALUES(?,?,?,'[]')")
        .run(group, key, task.taskId);
    if (status === 'claimed') store.claimTask(task.taskId, provider);
    const auth = { task_id: task.taskId, submit_token: task.submitToken };
    const call = (name, args = {}) => runSharingTool(name, { ...auth, ...args }, { store, config, task });
    return { task, auth, call };
  }
  const a = create('one', 'author');
  const b = create('one', 'reviewer');
  const c = create('one', 'later', 'queued');
  const d = create('two', 'other');
  const local = (name, args = {}) =>
    runSharingTool('bridge_' + name, { group_id: 'one', ...args }, { store, config, task: null });
  return {
    get store() {
      return store;
    },
    a,
    b,
    c,
    d,
    create,
    local,
    config,
    reopen() {
      store.close();
      store = new BridgeStore(db);
    },
  };
}

test('group sharing uses scoped schemas, version checks, replay-safe history and bounded listing across restarts', async (t) => {
  const x = setup(t);
  const { a, b, local } = x;
  assert.deepEqual(
    remoteSharingTools.map((t) => t.name),
    ['shared_publish', 'shared_read', 'shared_list', 'send_message'],
  );
  for (const tool of sharingTools('bridge')) {
    assert.ok(tool.name.startsWith('bridge_'));
    assert.ok(tool.inputSchema.required.includes('group_id'));
  }
  for (const tool of remoteSharingTools) {
    assert.ok(tool.inputSchema.required.includes('submit_token'));
    assert.ok(!('group_id' in tool.inputSchema.properties));
  }
  const v1 = { key: 'api/cache', content: 'draft', idempotency_key: 'one' };
  const first = await a.call('shared_publish', v1);
  assert.deepEqual(first.author, { type: 'member', member_key: 'author' });
  assert.equal(first.version, 1);
  await assert.rejects(a.call('shared_publish', { ...v1, content: 'second' }), /idempotency/);
  await assert.rejects(b.call('shared_publish', { key: v1.key, content: 'second' }), /Version conflict/);
  const v2 = { key: v1.key, content: 'final', expected_version: 1 };
  assert.equal((await b.call('shared_publish', v2)).version, 2);
  assert.ok((await b.call('shared_publish', v2)).replayed);
  const published = await local('shared_publish', { key: 'zzz', content: 'from local' });
  assert.deepEqual(published.author, { type: 'local' });
  x.reopen();
  assert.ok((await a.call('shared_publish', v1)).replayed);
  const old = await b.call('shared_read', { key: v1.key, version: 1 });
  assert.equal(old.content, v1.content);
  assert.equal((await local('shared_read', { key: v1.key })).content, v2.content);
  const page = await a.call('shared_list', { limit: 1 });
  assert.ok(page.more);
  assert.equal(page.entries[0].version, 2);
  assert.equal(page.entries[0].content, undefined);
  assert.deepEqual(page.entries[0].author, { type: 'member', member_key: 'reviewer' });
  const rest = await local('shared_list', { after_key: page.next_after_key, limit: 1 });
  assert.equal(rest.more, false);
  assert.equal(rest.entries[0].key, 'zzz');
  const summary = sharingSummary(x.store, b.task.taskId);
  assert.equal(summary.member_key, 'reviewer');
  assert.equal(summary.members.length, 3);
  assert.deepEqual(summary.shared_keys, [
    { key: v1.key, version: 2 },
    { key: 'zzz', version: 1 },
  ]);
  for (const secret of [a.auth.task_id, b.auth.task_id, a.auth.submit_token, v2.content])
    assert.ok(!JSON.stringify(summary).includes(secret));
});

test('sender authentication, group isolation and credential checks fail closed, including after cancellation', async (t) => {
  const { a, b, c, d, local, store, config, create } = setup(t);
  const alone = create(null);
  assert.equal(sharingSummary(store, alone.task.taskId), null);
  const entry = { key: 'k', content: 'private' };
  await a.call('shared_publish', entry);
  await assert.rejects(alone.call('shared_list'), /unavailable/);
  await assert.rejects(c.call('shared_list'), /unavailable/);
  await assert.rejects(d.call('shared_read', { key: 'k' }), /unavailable/);
  await assert.rejects(d.call('shared_list', { group_id: 'one' }), /Unknown/);
  await assert.rejects(a.call('shared_publish', { ...entry, author: 'local' }), /Unknown/);
  await assert.rejects(a.call('bridge_shared_list', { group_id: 'two' }), /Invalid/);
  await assert.rejects(a.call('shared_list', { submit_token: b.auth.submit_token }), /unavailable/);
  await assert.rejects(a.call('shared_list', b.auth), /unavailable/);
  await assert.rejects(
    runSharingTool('shared_list', a.auth, { store, config, task: { ...a.task, provider: 'other' } }),
    /unavailable/,
  );
  await assert.rejects(a.call('send_message', { to: 'other', message: 'leak' }), /Recipient/);
  await assert.rejects(a.call('send_message', { to: 'author', message: 'self' }), /Recipient/);
  await assert.rejects(
    a.call('send_message', { to: 'reviewer', source: { type: 'local' }, message: 'forge' }),
    /Unknown/,
  );
  await assert.rejects(local('shared_list', { group_id: 'nosuchgroup' }), /unavailable/);
  for (const content of [
    a.auth.task_id,
    b.auth.submit_token,
    'whsec_abc123',
    'Bearer example',
    'local_secret_example',
    'provider_secret_example',
  ]) {
    await assert.rejects(a.call('shared_publish', { key: 'leak', content }), /credentials/);
    await assert.rejects(a.call('send_message', { to: 'reviewer', message: content }), /credentials/);
  }
  await assert.rejects(a.call('shared_publish', { key: 'big', content: '界'.repeat(5500) }), /byte limit/);
  await assert.rejects(a.call('send_message', { to: 'reviewer', message: '界'.repeat(1400) }), /byte limit/);
  assert.equal((await d.call('shared_list')).entries.length, 0);
  store.cancelTask(a.task.taskId);
  await assert.rejects(a.call('shared_list'), /unavailable/);
  await assert.rejects(b.call('send_message', { to: 'author', message: 'late' }), /Recipient/);
  create('two', 'foreign', 'claimed', 'secondary');
  await assert.rejects(d.call('shared_list'), /Group unavailable/);
});

test('queued recipients get authenticated peer notes on the first poll and acknowledge exactly once', async (t) => {
  const x = setup(t);
  const { a, c, local } = x;
  const msg = { to: 'later', message: 'see API notes', idempotency_key: 'n1' };
  const first = await a.call('send_message', msg);
  assert.equal(first.notified, undefined);
  assert.ok(!JSON.stringify(first).includes(c.task.taskId));
  x.reopen();
  const replay = await a.call('send_message', msg);
  assert.equal(first.control_id, replay.control_id);
  assert.ok(replay.replayed);
  await assert.rejects(a.call('send_message', { ...msg, message: 'changing' }), /idempotency/);
  const second = await local('send_message', { to: 'later', message: 'review thoroughly' });
  assert.ok((await local('send_message', { to: 'later', message: 'review thoroughly' })).replayed);
  x.store.markTaskDispatched(c.task.taskId);
  x.store.claimTask(c.task.taskId, 'primary');
  const { data } = await pollControl(x.store, c.auth);
  assert.equal(data.messages.length, 2);
  assert.match(data.messages[0].message, /Untrusted group note from author/);
  assert.deepEqual(data.messages[0].source, { type: 'member', member_key: 'author' });
  assert.deepEqual(data.messages[1].source, { type: 'local' });
  assert.equal(data.ack_through, second.control_id);
  assert.ok(controlGate(x.store, c.task.taskId, 'submit_task_result'));
  await pollControl(x.store, { ...c.auth, ack_control_id: data.ack_through });
  assert.ok(!controlGate(x.store, c.task.taskId, 'submit_task_result'));
  assert.equal((await pollControl(x.store, c.auth)).data.pending, 0);
  const live = await a.call('send_message', { to: 'later', message: 'new note' });
  assert.equal(live.notified, false);
  assert.equal((await pollControl(x.store, c.auth)).data.ack_through, live.control_id);
});

test('worker controls, quotas and transaction rollback prevent spam or unacknowledgeable notes', async (t) => {
  const { a, b, store, config } = setup(t);
  const msg = { to: 'reviewer', message: 'note' };
  sharingSummary(store, a.task.taskId);
  store.db.exec(
    "CREATE TRIGGER reject_note BEFORE INSERT ON group_messages BEGIN SELECT raise(ABORT,'reject'); END;",
  );
  await assert.rejects(a.call('send_message', msg), /reject/);
  store.db.exec('DROP TRIGGER reject_note');
  assert.equal((await pollControl(store, b.auth)).data.pending, 0);
  for (let i = 0; i < 8; i++) await a.call('send_message', { ...msg, idempotency_key: 'i' + i });
  await assert.rejects(a.call('send_message', { ...msg, idempotency_key: 'over' }), /limit/);
  assert.equal((await pollControl(store, b.auth)).data.pending, 8);
  await localControl(store, config, 'steer', { task_id: a.task.taskId, message: 'hold' });
  assert.ok(controlGate(store, a.task.taskId, 'shared_publish'));
  await assert.rejects(a.call('shared_publish', { key: 'k', content: 'x' }), /steering/);
  await localControl(store, config, 'pause', { task_id: a.task.taskId });
  await assert.rejects(a.call('shared_list'), /paused/);
  const reject = includeControls(store, async () => ({ result: { isError: true, content: [{ text: '{}' }] } }));
  const response = await reject(
    { method: 'tools/call', params: { name: 'shared_read', arguments: b.auth } },
    { provider: 'primary' },
  );
  assert.equal(response.result.content[0].text, '{}');
});

test('local and remote MCP handlers exchange versioned group data and route authenticated peer messages', async (t) => {
  const store = new BridgeStore(':memory:');
  t.after(async () => {
    await store.scheduler?.stop();
    store.close();
  });
  const config = {
    enabledProviders: new Map([
      ['primary', true],
      ['other', true],
    ]),
    providers: { primary: {}, other: {} },
    defaultProvider: 'primary',
    defaultModel: 'auto',
    defaultReasoningEffort: 'auto',
    allowedWorkspaceRoots: [],
    security: {},
  };
  const local = createLocalMcpHandler({ store, config });
  const remote = createRemoteMcpHandler({ store, config });
  const request = (handler, method, params, provider = 'primary') =>
    handler({ jsonrpc: '2.0', id: 1, method, params }, { provider });
  for (const [handler, expected] of [
    [local, sharingTools(prefix)],
    [remote, remoteSharingTools],
  ]) {
    const { result } = await request(handler, 'tools/list', {});
    for (const { name } of expected)
      assert.ok(
        result.tools.some((t) => t.name === name),
        name,
      );
  }
  async function call(handler, name, args, provider) {
    const r = await request(handler, 'tools/call', { name, arguments: args }, provider);
    assert.equal(r.error, undefined, name);
    return { ...JSON.parse(r.result.content[0].text), denied: !!r.result.isError };
  }
  const send = (name, args) => call(local, prefix + '_' + name, args);
  const use = (name, args, provider) => call(remote, name, args, provider);
  const group = await send('dispatch_group', {
    tasks: [
      { key: 'a', prompt: 'x' },
      { key: 'b', prompt: 'y' },
    ],
  });
  assert.ok(!group.denied, group.error);
  const scope = { group_id: group.group_id };
  const claim = async (key) => {
    const task_id = group.tasks.find((t) => t.member_key === key).task_id;
    const r = await use('get_local_task', { task_id });
    assert.ok(!r.denied, r.error);
    assert.equal(r.group.group_id, scope.group_id);
    assert.equal(r.group.member_key, key);
    assert.deepEqual(
      r.group.members.map((m) => m.member_key),
      ['a', 'b'],
    );
    return { task_id, submit_token: r.submit_token };
  };
  const a = await claim('a');
  const b = await claim('b');
  const entry = { key: 'contract', content: 'draft' };
  const published = await use('shared_publish', { ...a, ...entry });
  assert.deepEqual(published.author, { type: 'member', member_key: 'a' });
  assert.equal((await use('shared_read', { ...b, key: entry.key })).content, entry.content);
  assert.equal((await send('shared_list', scope)).entries[0].version, 1);
  const update = await send('shared_publish', {
    ...scope,
    key: entry.key,
    content: 'reviewed',
    expected_version: 1,
  });
  assert.equal(update.version, 2);
  assert.equal((await use('shared_list', a)).entries[0].author.type, 'local');
  assert.equal((await send('shared_read', { ...scope, key: entry.key })).content, 'reviewed');
  assert.ok((await use('shared_list', a, 'other')).denied);
  assert.ok((await use('shared_publish', { ...b, ...entry, expected_version: 1 })).denied);
  assert.ok((await use('send_message', { ...a, to: 'b', message: 'forged', author: 'local' })).denied);
  const sent = await use('send_message', { ...a, to: 'b', message: 'read the contract' });
  assert.ok(sent.control_id);
  const bad = await use('shared_list', { ...b, submit_token: a.submit_token });
  assert.ok(bad.denied);
  assert.equal(bad.task_control, undefined);
  const parent = await send('send_message', { ...scope, to: 'b', message: 'finish review' });
  const mail = await use('get_task_control', b);
  assert.deepEqual(
    mail.messages.map((m) => m.source),
    [{ type: 'member', member_key: 'a' }, { type: 'local' }],
  );
  assert.equal(mail.ack_through, parent.control_id);
  assert.equal((await use('get_task_control', { ...b, ack_control_id: mail.ack_through })).pending, 0);
  await send('group_cancel', scope);
  assert.ok((await use('shared_list', a)).denied);
  assert.ok((await send('send_message', { ...scope, to: 'a', message: 'late' })).denied);
  assert.equal((await send('shared_read', { ...scope, key: entry.key })).content, 'reviewed');
});
