import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BridgeStore } from '../src/db.mjs';
import { backgroundJobsByTask, cancelTaskCommands, runWorkspaceCommand, shutdownCommands } from '../src/exec.mjs';
import { OutputTail } from '../src/exec-output.mjs';
import { jobTools, runJobTool } from '../src/jobs.mjs';

const windows = process.platform === 'win32';
const sleep = windows ? 'Start-Sleep -Seconds 30' : 'sleep 30';

function setup(t, limits = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'job-test-'));
  const store = new BridgeStore(':memory:');
  const config = { allowedWorkspaceRoots: [workspace], execLimits: limits, redactions: ['a-test-only-secret'] };
  const create = () => {
    const task = store.createTask({
      workspace,
      prompt: 'test',
      requiredModel: 'test',
      requiredEffort: 'test',
      allowExec: true,
    });
    return store.claimTask(task.taskId, task.provider);
  };
  const task = create();
  const call = (action, args, owner = task) =>
    runJobTool(
      'workspace_exec_' + action,
      { task_id: owner.taskId, submit_token: owner.submitToken, ...args },
      { task: owner, store, config },
    );
  t.after(async () => {
    await shutdownCommands();
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  return { workspace, store, task, config, create, call };
}

test('output tail redacts split tokens, counts UTF-8 cursor bytes and preserves page boundaries', () => {
  const log = new OutputTail(512, ['0123456789abcdef']);
  for (const byte of Buffer.from('开头 🔍 0123456789abcdef stk_examplepassword whsec_demo-value ends')) {
    log.write(Buffer.from([byte]));
    assert.doesNotMatch(log.read().text, /01234|example|demo/);
  }
  log.end();
  let cursor = 0,
    text = '';
  while (cursor < log.bytes) {
    const page = log.read({ cursor, max_bytes: 4 });
    assert.ok(page.next_cursor > cursor);
    cursor = page.next_cursor;
    text += page.text;
  }
  assert.equal(text, '开头 🔍 *** *** *** ends');
  const tail = new OutputTail(11, []);
  for (let i = 0; i < 60; i++) tail.write(Buffer.from('中文'));
  tail.end();
  assert.equal(tail.read().text, '文中文');
  assert.equal(tail.read().dropped_bytes, 351);
});

test('reconnect, reuse key exactly once, retain final diagnostics, enforce ownership', async (t) => {
  const { call, task, create, store } = setup(t);
  assert.equal(jobTools.length, 6);
  const command = windows
    ? "[Console]::Write(('a' * 160000)+'-tail'); [Console]::Error.Write('a-test-only-secret failure'); exit 7"
    : "printf '%0160000d-tail' 0; printf 'a-test-only-secret failure' >&2; exit 7";
  const args = { command, idempotency_key: 'retry', timeout_seconds: 1800 };
  const { job_id, timeout_seconds } = await call('start', args);
  assert.equal(timeout_seconds, 1800);
  assert.equal((await call('start', args)).job_id, job_id);
  await assert.rejects(call('start', { ...args, command: 'echo changed' }), /different arguments/);
  assert.equal((await call('list')).jobs[0].job_id, job_id);
  await assert.rejects(call('read', { job_id }, create()), /unavailable/);
  await assert.rejects(call('poll', { job_id, submit_token: 'wrong' }), /unavailable/);
  const result = await call('poll', { job_id, wait_seconds: 15 });
  assert.equal(result.status, 'failed');
  assert.equal(result.exit_code, 7);
  const out = await call('read', { job_id, cursor: 0, max_bytes: 10 });
  assert.equal(out.truncated, true);
  assert.ok(out.dropped_bytes > 0);
  const next = await call('read', { job_id, cursor: out.next_cursor });
  assert.equal(next.cursor, out.next_cursor);
  assert.equal((await call('read', { job_id, tail_bytes: 5 })).text, '-tail');
  assert.equal((await call('read', { job_id, stream: 'stderr' })).text, '*** failure');
  assert.ok((await call('start', args)).replayed);
  const audit = store.listWorkspaceCommands({ taskId: task.taskId });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].exit_code, 7);
  assert.match(audit[0].stdout_preview, /-tail$/);
  assert.doesNotMatch(JSON.stringify(audit), /a-test-only-secret/);
});

test('interactive job accepts UTF-8 stdin and closes it on EOF', async (t) => {
  const { call } = setup(t);
  const command = windows
    ? "[Console]::Write('waiting>'); $v = [Console]::ReadLine(); [Console]::Write('answer=' + $v)"
    : 'printf "waiting>"; IFS= read -r v; printf "answer=%s" "$v"';
  const { job_id } = await call('start', { command, stdin: true, idempotency_key: 'stdin' });
  const deadline = Date.now() + 10000;
  let result = await call('poll', { job_id });
  while (!result.stdout_bytes && result.status === 'running' && Date.now() < deadline) {
    result = await call('poll', { job_id, wait_seconds: 0.1 });
  }
  assert.equal(result.stdin_open, true);
  const first = await call('read', { job_id });
  assert.equal(first.text, 'waiting>');
  assert.equal(first.status, 'running');
  await call('input', { job_id, data: '東京含中文\n', eof: true });
  result = await call('poll', { job_id, wait_seconds: 15 });
  assert.equal(result.status, 'completed');
  assert.equal((await call('read', { job_id, cursor: first.next_cursor })).text, 'answer=東京含中文');
  await assert.rejects(call('input', { job_id, data: 'extra' }), /closed/);
});

test('sync and background commands share quota and inherited execution controls', async (t) => {
  const { call, task, config, store } = setup(t, { maxCommandsPerTask: 1 });
  const args = { command: sleep, idempotency_key: 'long' };
  await assert.rejects(call('start', { ...args, command: 'Get-Content ~/.ssh/id_rsa' }), /blocked/);
  await assert.rejects(call('start', { ...args, rel_cwd: '..' }), /escapes/);
  await assert.rejects(call('start', { ...args, env: { PROVIDER_API_KEY: 'synthetic' } }), /blocked/);
  const { job_id } = await call('start', args);
  await assert.rejects(call('start', { ...args, idempotency_key: 'next' }), /limit/);
  await assert.rejects(
    runWorkspaceCommand(task.workspace, { command: 'echo hi', taskId: task.taskId }, config),
    /limit/,
  );
  assert.equal((await call('stop', { job_id })).status, 'stopped');
  assert.equal(store.getWorkspaceCommandCount(task.taskId), 1);
  assert.equal((await call('stop', { job_id })).status, 'stopped');
  await assert.rejects(call('start', { ...args, idempotency_key: 'next' }), /limit/);
});

test('timeout, pause with retained job, and cancellation during a pending poll', async (t) => {
  const { call, store, task } = setup(t, { maxJobTimeoutSeconds: 2 });
  const { job_id } = await call('start', { command: sleep, timeout_seconds: 3600, idempotency_key: 'timeout' });
  const expired = await call('poll', { job_id, wait_seconds: 10 });
  assert.equal(expired.status, 'timed_out');
  assert.equal(expired.timeout_seconds, 2);
  const paused = await call('start', { command: sleep, idempotency_key: 'pause' });
  assert.equal(await cancelTaskCommands(task.taskId, { preserveJobs: true }), 1);
  assert.equal((await call('poll', { job_id: paused.job_id })).status, 'stopped');
  const cancelled = await call('start', { command: sleep, idempotency_key: 'cancel' });
  const poll = assert.rejects(call('poll', { job_id: cancelled.job_id, wait_seconds: 15 }), /closed/);
  store.cancelTask(task.taskId, 'cancel');
  assert.equal(await cancelTaskCommands(task.taskId), 1);
  await poll;
  assert.equal(store.getWorkspaceCommandCount(task.taskId), 3);
  assert.equal(backgroundJobsByTask.has(task.taskId), false);
  await assert.rejects(call('list'), /unavailable/);
  await assert.rejects(call('start', { command: sleep, idempotency_key: 'closed' }), /unavailable/);
});
