import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { BridgeStore } from '../src/db.mjs';
import { createLocalMcpHandler } from '../src/mcp-local.mjs';
import { createRemoteMcpHandler } from '../src/mcp-remote.mjs';

const prefix = 'bridge';
const worker = 'worker';
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-control-'));
  const config = {
    enabledProviders: new Map([
      ['primary', true],
      ['other', true],
    ]),
    providers: { primary: {} },
    defaultProvider: 'primary',
    defaultModel: 'test',
    defaultReasoningEffort: 'max',
    allowedWorkspaceRoots: [root],
    mediaLimits: { maxMediaBytes: 1048576 },
    security: {},
  };
  let store, local, remote;
  function reopen() {
    store?.close();
    store = new BridgeStore(path.join(root, 'state.db'));
    local = createLocalMcpHandler({ store, config });
    remote = createRemoteMcpHandler({ store, config });
  }
  reopen();
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function call(handler, name, args, provider = 'primary') {
    const r = await handler(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { provider },
    );
    assert.equal(r.error, undefined);
    const [head, ...media] = r.result.content;
    return { ...JSON.parse(head.text), denied: !!r.result.isError, media };
  }
  const send = (method, args) => call(local, prefix + '_' + method, args);
  const use = (method, args, provider) => call(remote, method, args, provider);
  async function begin(params = {}) {
    const turn = await send(params.parent_task_id ? 'followup' : 'dispatch', {
      prompt: 'test',
      workspace: root,
      ...params,
    });
    assert.ok(!turn.denied, turn.error);
    const task = await use('get_local_task', { task_id: turn.task_id });
    assert.ok(!task.denied, task.error);
    return { turn, task, auth: { task_id: task.task_id, submit_token: task.submit_token } };
  }
  const finish = (auth, params = {}) =>
    use('submit_task_result', {
      ...auth,
      status: 'completed',
      raw_result: 'done',
      submitted_by: 'subagent',
      actual_model: 'test',
      actual_effort: 'max',
      subagent_name: worker,
      ...params,
    });
  return { send, use, begin, finish, root, reopen, local, remote };
}

test('steering survives a restart, remains task scoped and requires acknowledgement before changes', async (t) => {
  const { begin, send, use, reopen, finish } = setup(t);
  const { auth } = await begin({ mode: 'write' });
  const id = { task_id: auth.task_id };
  const steer = await send('steer', { ...id, message: 'Use metric units' });
  assert.equal(steer.control.pending, 1);
  reopen();
  const ack = { ...auth, ack_control_id: steer.control_id };
  assert.ok((await use('get_task_control', ack)).denied);
  const cross = await use('get_task_control', auth, 'other');
  assert.ok(cross.denied && !cross.task_control);
  const denied = await use('workspace_write_file', { ...auth, rel_path: 'test.txt', content: 'no' });
  assert.ok(denied.denied);
  assert.equal(denied.task_control.messages[0].message, 'Use metric units');
  assert.ok((await finish(auth)).denied);
  assert.ok((await use('get_task_control', { ...ack, submit_token: 'wrong' })).denied);
  const prog = await use('update_task_progress', { ...ack, note: 'metric', handoff: { goal: 'measure' } });
  assert.ok(!prog.denied);
  const msg = await send('message', { ...id, attachments: [{ filename: 'plot.png', data_base64: 'aGVsbG8=' }] });
  const control = await use('get_task_control', auth);
  assert.equal(control.media[0].type, 'image');
  assert.equal(control.ack_through, msg.control_id);
  assert.equal((await use('get_task_control', { ...auth, ack_control_id: msg.control_id })).pending, 0);
  assert.equal((await finish(auth)).status, 'completed');
  assert.ok((await send('steer', { ...id, message: 'late' })).denied);
  const page = await send('progress', { ...id, limit: 3 });
  assert.equal(page.more, true);
  assert.equal(page.events[2].acknowledged, true);
  const rest = await send('progress', { ...id, after_id: page.next_id });
  assert.equal(rest.events.at(-1).kind, 'completed');
  assert.equal(rest.handoff.goal, 'measure');
  assert.ok(!JSON.stringify(rest).includes(auth.submit_token));
});

test('an older progress schema can acknowledge only explicitly delivered instructions', async (t) => {
  const { begin, send, use, finish } = setup(t);
  const { auth } = await begin();
  const msg = await send('steer', { task_id: auth.task_id, message: 'change request' });
  const note = 'ACK ' + msg.control_id + ' received';
  const premature = await use('update_task_progress', { ...auth, note });
  assert.ok(premature.denied);
  const view = await use('get_local_task', { task_id: auth.task_id });
  assert.equal(view.task_control.ack_through, msg.control_id);
  assert.ok((await use('update_task_progress', { ...auth, note: 'quoted ' + note })).task_control.pending);
  const ack = await use('update_task_progress', { ...auth, note });
  assert.ok(!ack.denied && !ack.task_control);
  assert.equal((await finish(auth)).status, 'completed');
});

test('retrying controls does not duplicate messages, invalid progress rolls back its ack', async (t) => {
  const { begin, send, use } = setup(t);
  const { auth } = await begin();
  const args = { task_id: auth.task_id, message: 'once', idempotency_key: 'key' };
  const a = await send('steer', args);
  const b = await send('steer', args);
  assert.equal(a.control_id, b.control_id);
  assert.ok(b.replayed);
  assert.ok((await send('steer', { ...args, message: 'twice' })).denied);
  const { ack_through } = await use('get_task_control', auth);
  assert.equal(ack_through, a.control_id);
  const ack = { ...auth, ack_control_id: ack_through };
  assert.ok(
    (await use('update_task_progress', { ...ack, note: 'uncommitted', handoff: { invalid: true } })).denied,
  );
  assert.ok((await use('get_task_control', { ...ack, wait_seconds: -5 })).denied);
  const timeline = await send('progress', { task_id: auth.task_id });
  assert.equal(timeline.control.pending, 1);
  assert.ok(!timeline.events.some((e) => e.kind === 'ack'));
  const pause = await send('pause', { task_id: auth.task_id });
  assert.ok(pause.control.paused);
  await send('cancel', { task_id: auth.task_id });
  const late = await use('submit_task_result', { ...auth, status: 'completed', raw_result: 'late' });
  assert.equal(late.already_cancelled, true);
});

test('pause blocks work, resume wakes a poll, cancellation revokes waiting calls', async (t) => {
  const { send, use, begin, finish } = setup(t);
  const { auth } = await begin({ mode: 'full' });
  const id = { task_id: auth.task_id };
  const pausing = await send('pause', id);
  assert.equal(pausing.control.paused, true);
  assert.ok((await use('workspace_read_files', { ...auth, files: [] })).denied);
  assert.ok((await finish(auth)).denied);
  const waiting = use('get_task_control', { ...auth, ack_control_id: pausing.control_id, wait_seconds: 5 });
  const resumed = await send('resume', id);
  const awake = await waiting;
  assert.equal(awake.paused, false);
  assert.equal(awake.messages[0].kind, 'resume');
  const closing = use('get_task_control', { ...auth, ack_control_id: resumed.control_id, wait_seconds: 5 });
  await send('cancel', id);
  assert.ok((await closing).denied);
  assert.ok((await send('resume', id)).denied);
});

test('older parent branches, fresh and strict use consistent claim plans', async (t) => {
  const { send, begin, finish } = setup(t);
  const a = await begin({ prompt: 'Alpha', context: 'working context' });
  await finish(a.auth);
  const b = await begin({ parent_task_id: a.auth.task_id, continuation_mode: 'fresh', prompt: 'Beta' });
  assert.equal(b.task.continuation.target_subagent_name, null);
  assert.notEqual(a.task.continuation.suggested_task_name, b.task.continuation.suggested_task_name);
  await finish(b.auth, { subagent_name: 'second', reused_subagent: false });
  const strict = await send('followup', {
    parent_task_id: a.auth.task_id,
    prompt: 'old',
    continuation_mode: 'require_reuse',
  });
  assert.ok(strict.denied);
  const fork = await begin({ parent_task_id: a.auth.task_id });
  assert.ok(fork.turn.branched);
  assert.notEqual(fork.turn.session_id, b.turn.session_id);
  assert.equal(fork.task.continuation.continuation_mode, 'fresh');
  assert.equal(fork.task.continuation.checkpoint.turn_count, 1);
  assert.equal(fork.task.continuation.checkpoint.initial_context, 'working context');
  assert.ok(!JSON.stringify(fork.task.continuation).includes('Beta'));
  const c = await begin({ parent_task_id: b.auth.task_id, continuation_mode: 'require_reuse' });
  assert.equal(c.task.continuation.target_subagent_name, 'second');
  assert.equal((await finish(c.auth, { subagent_name: 'wrong' })).status, 'failed');
});

test('MCP job permissions, idempotent start, status, log and task closure', async (t) => {
  const { begin, use, finish } = setup(t);
  const { auth, task } = await begin({ mode: 'full' });
  assert.ok(task.execution_contract.workspace_tools.includes('workspace_exec_start'));
  const args = {
    ...auth,
    idempotency_key: 'one',
    command: process.platform === 'win32' ? "Write-Output 'result'" : 'echo result',
  };
  assert.ok((await use('workspace_exec_start', args, 'other')).denied);
  const job = await use('workspace_exec_start', args);
  assert.ok(job.job_id, job.error);
  assert.equal((await use('workspace_exec_start', args)).job_id, job.job_id);
  const ref = { ...auth, job_id: job.job_id };
  assert.equal((await use('workspace_exec_poll', { ...ref, wait_seconds: 15 })).status, 'completed');
  assert.match((await use('workspace_exec_read', ref)).text, /result/);
  await finish(auth);
  assert.ok((await use('workspace_exec_read', ref)).denied);
});
