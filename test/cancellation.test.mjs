import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BridgeStore } from '../src/db.mjs';
import { backgroundJobsByTask, hasActiveCommands, shutdownCommands } from '../src/exec.mjs';
import { createLocalMcpHandler as makeLocal } from '../src/mcp-local.mjs';
import { createRemoteMcpHandler as makeRemote } from '../src/mcp-remote.mjs';

const provider = 'primary', prefix = 'bridge_';

function setup(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cancel-'));
  const store = new BridgeStore(':memory:');
  const config = {
    defaultProvider: provider, enabledProviders: new Map([[provider, true]]),
    providers: { [provider]: {} }, defaultModel: 'test', defaultReasoningEffort: 'max',
    allowedWorkspaceRoots: [workspace], security: {},
  };
  const local = makeLocal({ store, config }), remote = makeRemote({ store, config });
  t.after(async () => {
    await shutdownCommands();
    store.close();
    fs.rmdirSync(workspace);
  });
  async function call(handler, name, args, denied = false) {
    const r = await handler(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { provider },
    );
    assert.equal(r.error, undefined);
    const result = JSON.parse(r.result.content[0].text);
    assert.equal(Boolean(r.result.isError), denied, name + ': ' + (result.error || 'unexpected success'));
    return result;
  }
  const send = (name, args) => call(local, prefix + name, args);
  const use = (name, args, denied) => call(remote, name, args, denied);
  return { send, use, workspace, store };
}

test('cancel revokes a running job and reports command closure separately across local tools', async (t) => {
  const { send, use, workspace } = setup(t);
  const { task_id } = await send('dispatch', { prompt: 'test', workspace, caller_mode: 'full' });
  const { submit_token } = await use('get_local_task', { task_id });
  const auth = { task_id, submit_token };
  await use('update_task_progress', { ...auth, note: 'running' });
  const command = process.platform === 'win32'
    ? "[Console]::Write('ready'); Start-Sleep -Seconds 30"
    : 'printf ready; exec sleep 30';
  const { job_id } = await use('workspace_exec_start', { ...auth, command, idempotency_key: 'start' });
  const job = { ...auth, job_id };
  const deadline = Date.now() + 15000;
  let running;
  do {
    running = await use('workspace_exec_poll', { ...job, wait_seconds: 0.1 });
    assert.equal(running.status, 'running');
  } while (!running.stdout_bytes && Date.now() < deadline);
  assert.equal((await use('workspace_exec_read', job)).text, 'ready');
  assert.equal((await send('status', { task_id })).status, 'running');

  const selection = { task_ids: [task_id], wait_seconds: 10 };
  const wait = send('wait_any', selection);
  const poll = use('workspace_exec_poll', { ...job, wait_seconds: 10 }, true);
  const [early, , cancelled] = await Promise.all([wait, poll, send('cancel', { task_id })]);
  const first = early.finished[0].cancellation;
  const final = cancelled.cancellation;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(final.commands_targeted, 1);
  assert.equal(final.stop_state, 'stopped');
  assert.ok(Date.parse(final.commands_stopped_at) >= Date.parse(final.revoked_at));
  assert.equal(first.revoked_at, final.revoked_at);
  assert.equal(first.commands_targeted, 1);
  if (first.stop_state === 'stopping') assert.equal(first.commands_stopped_at, null);
  else assert.deepEqual(first, final);
  assert.equal(hasActiveCommands(task_id), false);
  await use('get_local_task', auth, true);
  await use('workspace_exec_list', auth, true);
  await use('workspace_list_files', { task_id }, true);
  const result = await send('result', { task_id });
  assert.equal(result.workspace_commands.length, 1);
  assert.equal(result.workspace_commands[0].exit_code, null);
  assert.equal(Boolean(result.workspace_commands[0].timed_out), false);
  assert.deepEqual(result.cancellation, final);
  for (const tool of ['status', 'progress'])
    assert.deepEqual((await send(tool, { task_id })).cancellation, final);
  assert.deepEqual((await send('wait_all', selection)).finished[0].cancellation, final);
});

test('a slow command close leaves an unconfirmed receipt and keeps the writer slot until close', async (t) => {
  const { send, use, workspace } = setup(t);
  const args = { prompt: 'slow stop', workspace, caller_mode: 'full' };
  const { task_id } = await send('dispatch', args);
  const { submit_token } = await use('get_local_task', { task_id });
  const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'exec sleep 30';
  const { job_id } = await use('workspace_exec_start', { task_id, submit_token, command, idempotency_key:'hold' });
  const proc = backgroundJobsByTask.get(task_id).get(job_id).proc;
  const stop = proc.stop;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  proc.stop = () => blocked.then(() => stop());
  let next;
  try {
    const r = await send('cancel', { task_id });
    assert.equal(r.cancellation.stop_state, 'unconfirmed');
    assert.equal(r.cancellation.commands_stopped_at, null);
    assert.ok(hasActiveCommands(task_id));
    next = await send('dispatch', args);
    assert.equal(next.queue_reason, 'write_conflict:' + task_id);
  } finally {
    proc.stop = stop;
    release();
  }
  await proc.done;
  const deadline = Date.now() + 5000;
  let current;
  do {
    await new Promise(resolve => setTimeout(resolve, 30));
    current = await send('status', { task_id });
  } while (current.cancellation.stop_state !== 'stopped' && Date.now() < deadline);
  assert.equal(current.cancellation.stop_state, 'stopped');
  assert.ok(current.cancellation.commands_stopped_at);
  assert.notEqual((await send('status', { task_id: next.task_id })).queue_state, 'waiting');
});

test('group cancellation distinguishes zero active commands for both admitted and queued members', async (t) => {
  const { send } = setup(t);
  const { group_id, waiting } = await send('dispatch_group', {
    max_parallel: 1, tasks: ['a', 'b'].map(key => ({ key, prompt: key })),
  });
  assert.equal(waiting, 1);
  const group = await send('group_cancel', { group_id });
  assert.equal(group.cancelled.length, 2);
  for (const task of group.tasks) {
    assert.equal(task.status, 'cancelled');
    const stop = task.cancellation;
    assert.ok(Number.isFinite(Date.parse(stop.revoked_at)));
    assert.equal(stop.stop_state, 'no_commands');
    assert.equal(stop.commands_targeted, 0);
    assert.equal(stop.commands_stopped_at, null);
  }
  assert.deepEqual((await send('group_status', { group_id })).tasks.map(t => t.cancellation),
                   group.tasks.map(t => t.cancellation));
});

test('legacy cancellation without a command receipt never implies a confirmed stop', async (t) => {
  const { send, store } = setup(t);
  const { task_id } = await send('dispatch', { prompt: 'legacy' });
  store.db.prepare("UPDATE tasks SET status='cancelled', submit_token='', completed_at=? WHERE task_id=?")
    .run(new Date().toISOString(), task_id);
  const { cancellation } = await send('status', { task_id });
  assert.equal(cancellation.stop_state, 'unconfirmed');
  assert.equal(cancellation.commands_stopped_at, null);
});

test('scheduler startup leaves interrupted command stops unconfirmed without inventing an exit time', async (t) => {
  const { store, send } = setup(t);
  const { task_id } = await send('dispatch', { prompt: 'interrupted stop' });
  // Recreate the durable state between revocation and the OS close callback.
  const revoked = store.cancelTask(task_id, 'test', { commands: 1 }).task.cancellation;
  assert.equal(revoked.stop_state, 'stopping');
  store.scheduler.start();
  const { cancellation } = await send('status', { task_id });
  assert.equal(cancellation.revoked_at, revoked.revoked_at);
  assert.equal(cancellation.commands_targeted, 1);
  assert.equal(cancellation.stop_state, 'unconfirmed');
  assert.equal(cancellation.commands_stopped_at, null);
});
