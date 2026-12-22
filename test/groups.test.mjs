import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BridgeStore } from '../src/db.mjs';
import { createLocalMcpHandler as makeLocal } from '../src/mcp-local.mjs';
import { createRemoteMcpHandler as makeRemote } from '../src/mcp-remote.mjs';

const owner = 'primary',
  prefix = 'bridge';
function setup(t, max = 2) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-'));
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  let local, remote, store;
  const config = {
    enabledProviders: new Map([
      [owner, true],
      ['other', true],
    ]),
    providers: { other: { maxConcurrentTasks: 1 } },
    defaultProvider: owner,
    maxConcurrentTasks: max,
    defaultModel: 'test',
    defaultReasoningEffort: 'max',
    security: {},
    allowedWorkspaceRoots: [workspace],
  };
  function open() {
    store?.close();
    store = new BridgeStore(path.join(root, 'bridge.db'));
    local = makeLocal({ store, config });
    remote = makeRemote({ store, config });
    store.scheduler.start();
  }
  open();
  t.after(async () => {
    await store.scheduler.stop();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function call(handler, name, args, provider = owner) {
    const r = await handler(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { provider },
    );
    assert.equal(r.error, undefined);
    return { ...JSON.parse(r.result.content[0].text), denied: Boolean(r.result.isError) };
  }
  const send = (name, args) => call(local, prefix + '_' + name, args);
  const worker = (name, args, provider) => call(remote, name, args, provider);
  const claim = (task) => worker('get_local_task', { task_id: task.task_id }, task.provider);
  const finish = (task, overrides = {}) =>
    worker(
      'submit_task_result',
      {
        task_id: task.task_id,
        submit_token: task.submit_token,
        status: 'completed',
        submitted_by: 'subagent',
        actual_model: 'test',
        actual_effort: 'max',
        raw_result: 'done',
        ...overrides,
      },
      task.provider,
    );
  return { workspace, send, worker, claim, finish, open, db: () => store.db };
}
const member = (key, depends_on = [], extra = {}) => ({ key, prompt: 'Work ' + key, depends_on, ...extra });

test('explicit group member roles replace inherited command and write privileges', async (t) => {
  const { send, workspace, claim } = setup(t);
  const g = await send('dispatch_group', {
    workspace,
    mode: 'full',
    allow_write: true,
    allow_exec: true,
    write_subdir: 'src',
    tasks: [member('reader', [], { mode: 'readonly' }), member('writer', [], { mode: 'write' })],
  });
  assert.equal(g.denied, false, g.error);
  const reader = await claim(g.tasks[0]),
    writer = await claim(g.tasks[1]);
  assert.equal(reader.allow_exec, false);
  assert.equal(reader.allow_write, false);
  assert.equal(reader.write_subdir, null);
  assert.equal(writer.allow_exec, false);
  assert.equal(writer.write_subdir, 'src');
});

test('reject an invalid graph atomically, including a late isolation failure', async (t) => {
  const { send, workspace, db } = setup(t);
  for (const tasks of [
    [],
    [member('a'), member('a')],
    [member('bad key')],
    [member('stk_foo')],
    [member('a', ['z'])],
    [member('a', ['b']), member('b', ['a'])],
    [member('a'), member('b', [], { provider: 'other' })],
    [member('a'), member('b', [], { prompt: '' })],
    [member('a', [], { workspace, isolation: 'snapshot' }), member('b', [], { workspace, isolation: 'git' })],
  ]) {
    const result = await send('dispatch_group', { tasks });
    assert.ok(result.denied, JSON.stringify(tasks));
    for (const table of ['tasks', 'task_queue', 'task_groups', 'task_group_members', 'task_isolation'])
      assert.equal(
        db()
          .prepare('SELECT COUNT(*) AS n FROM ' + table)
          .get().n,
        0,
      );
  }
  assert.equal((await send('dispatch_group', { tasks: [member('ok')] })).denied, false);
});

test('parallel roots, reverse-order dependencies, wait cursors, and restart persistence', async (t) => {
  const { send, claim, finish, open } = setup(t);
  const group = await send('dispatch_group', { tasks: [member('review', ['a', 'b']), member('a'), member('b')] });
  assert.equal(group.denied, false, group.error);
  const {
    group_id,
    tasks: [review, a, b],
  } = group;
  assert.equal(group.waiting, 1);
  assert.equal(group.active, 2);
  assert.equal((await claim(review)).denied, true);
  assert.equal((await send('redeliver', { task_id: review.task_id })).denied, true);
  const first = await claim(a),
    second = await claim(b);
  assert.ok(first.submit_token && second.submit_token);
  const waiting = send('wait_any', { group_id, wait_seconds: 3 });
  assert.equal((await finish(first)).accepted, true);
  const response = await waiting;
  assert.deepEqual(
    response.finished.map((t) => t.task_id),
    [a.task_id],
  );
  assert.ok((await send('wait_any', { group_id, exclude_task_ids: [a.task_id], wait_seconds: 0 })).timed_out);
  open();
  assert.equal((await claim(review)).denied, true);
  await finish(second);
  const last = await claim(review);
  assert.deepEqual(last.depends_on, ['a', 'b']);
  assert.ok(!JSON.stringify(last.group).includes(a.task_id));
  const joined = send('wait_all', { task_ids: [a.task_id, review.task_id], wait_seconds: 3 });
  await finish(last);
  const done = await joined;
  assert.ok(done.all_done && !done.timed_out);
  const status = await send('group_status', { group_id });
  assert.equal(status.status, 'completed');
  assert.equal(status.passed, 3);
  assert.equal(status.active, 0);
});

test('per-provider and group limits also gate solo tasks, pause, redelivery and group cancellation', async (t) => {
  const { send, claim, finish, db } = setup(t);
  const g = await send('dispatch_group', {
    max_parallel: 1,
    tasks: [member('a'), member('b'), member('c', ['b'])],
  });
  const [a, b, c] = g.tasks;
  assert.equal(b.queue_reason, 'group_capacity');
  const first = await claim(a);
  const solo = await send('dispatch', { prompt: 'another' });
  const queued = await send('dispatch', { prompt: 'wait' });
  const other = await send('dispatch', { prompt: 'independent', provider: 'other' });
  assert.equal((await claim(other)).denied, false);
  assert.equal((await send('dispatch', { prompt: 'limit', provider: 'other' })).queue_reason, 'provider_capacity');
  assert.equal(queued.queue_reason, 'provider_capacity');
  assert.equal((await claim(queued)).denied, true);
  await send('pause', { task_id: b.task_id });
  await finish(first);
  assert.equal((await claim(queued)).denied, false);
  await send('cancel', { task_id: solo.task_id });
  assert.equal((await claim(b)).denied, true);
  await send('resume', { task_id: b.task_id });
  const active = await claim(b);
  assert.ok(active.submit_token);
  const out = await send('group_cancel', { group_id: g.group_id });
  assert.equal(out.status, 'cancelled');
  assert.deepEqual(out.cancelled, [b.task_id, c.task_id]);
  assert.equal((await finish(active)).denied, true);
  assert.equal((await claim(c)).denied, true);
  assert.equal((await send('result', { task_id: a.task_id })).raw_result, 'done');
  assert.equal((await send('group_cancel', { group_id: g.group_id })).cancelled.length, 0);
  assert.equal(
    db()
      .prepare("SELECT count(*) AS n FROM tasks JOIN task_group_members USING(task_id) WHERE submit_token!=''")
      .get().n,
    0,
  );
});

test('a failed verification, policy or cancellation blocks transitive descendants only', async (t) => {
  const { send, workspace, claim, finish } = setup(t);
  for (const reason of ['validation', 'policy', 'cancel', 'failed']) {
    const extra = reason === 'validation' ? { workspace, acceptance: { required_files: ['missing.txt'] } } : {};
    const g = await send('dispatch_group', {
      tasks: [member('leaf', ['review']), member('review', ['build']), member('build', [], extra), member('other')],
    });
    const [leaf, review, build, other] = g.tasks;
    if (reason === 'cancel') await send('cancel', { task_id: build.task_id });
    else {
      const result = await finish(
        await claim(build),
        reason === 'policy' ? { actual_model: 'wrong' } : reason === 'failed' ? { status: 'failed' } : {},
      );
      if (reason === 'validation')
        assert.ok(result.policy_ok && result.verification_ok === false && result.status === 'completed');
    }
    await finish(await claim(other));
    const stats = await send('group_status', { group_id: g.group_id });
    assert.equal(stats.status, 'failed');
    assert.equal(stats.passed, 1);
    for (const m of [review, leaf])
      assert.equal((await send('status', { task_id: m.task_id })).status, 'cancelled');
  }
});

test('two isolated changes are reviewed against the current original, never merged blindly', async (t) => {
  const { send, workspace, claim, worker, finish } = setup(t);
  const file = path.join(workspace, 'sample.txt');
  fs.writeFileSync(file, 'base');
  const group = await send('dispatch_group', {
    workspace,
    isolation: 'snapshot',
    mode: 'write',
    tasks: [member('one'), member('two')],
  });
  assert.equal(group.active, 2, group.error);
  const [a, b] = group.tasks;
  assert.notEqual(a.workspace, b.workspace);
  for (const item of group.tasks) {
    const task = await claim(item);
    assert.ok(task.submit_token);
    const result = await worker('workspace_edit_file', {
      task_id: item.task_id,
      submit_token: task.submit_token,
      rel_path: 'sample.txt',
      old_text: 'base',
      new_text: item.member_key,
    });
    assert.equal(result.denied, false, result.error);
    await finish(task);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), 'base');
  const preview = (task) => send('workspace_diff', { task_id: task.task_id });
  const merge = (task, review) => send('workspace_merge', { task_id: task.task_id, review_id: review.review_id });
  const rA = await preview(a),
    rB = await preview(b);
  assert.equal((await merge(a, rA)).denied, false);
  assert.equal((await merge(b, rB)).denied, true);
  const conflicting = await preview(b);
  assert.equal(conflicting.conflicts.length, 1);
  assert.equal((await merge(b, conflicting)).denied, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'one');
  for (const item of group.tasks) {
    const { review_id } = await preview(item);
    const cleanup = await send('workspace_cleanup', { task_id: item.task_id, review_id, discard_changes: true });
    assert.equal(cleanup.denied, false, cleanup.error);
    assert.ok(!fs.existsSync(item.workspace));
  }
});
