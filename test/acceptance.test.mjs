import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  normalizeAcceptance,
  saveAcceptance,
  acceptanceInfo,
  acceptanceAttempts,
  beginAcceptanceCheck,
  evaluateSubmission,
} from '../src/acceptance.mjs';
import { BridgeStore } from '../src/db.mjs';
import { cancelTaskCommands, runWorkspaceCommand } from '../src/exec.mjs';
import { runJobTool } from '../src/jobs.mjs';
import { createLocalMcpHandler as createLocal } from '../src/mcp-local.mjs';
import { createRemoteMcpHandler as createRemote } from '../src/mcp-remote.mjs';

const provider = 'lab';
const prefix = 'bridge';
const command = 'node -e "console.log(42)"';
const base = { required_checks: [command], required_files: ['result.txt'] };

function fixture(t, criteria = base) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-accept-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace);
  const config = { allowedWorkspaceRoots: [workspace] };
  const db = path.join(dir, 'bridge.db');
  let store = new BridgeStore(db);
  const pending = store.createTask({
    workspace,
    prompt: 'Check',
    requiredModel: 'a',
    requiredEffort: 'b',
    allowExec: true,
  });
  const { taskId } = pending;
  t.after(async () => {
    await cancelTaskCommands(taskId);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const options = { workspace, allowExec: true, config };
  saveAcceptance(store, taskId, normalizeAcceptance(criteria, options));
  const task = store.claimTask(taskId, pending.provider);
  const auth = { task_id: taskId, submit_token: task.submitToken };
  const submit = (overrides = {}) =>
    evaluateSubmission({
      store,
      config,
      task,
      args: { ...auth, status: 'completed', raw_result: 'Done', ...overrides },
    });
  const version = (check = command) => beginAcceptanceCheck(store, task, config, check)?.() ?? null;
  const run = (overrides = {}) =>
    store.recordWorkspaceCommand({ taskId, command, exitCode: 0, writeVersion: version(overrides.command), ...overrides });
  const job = (kind, args) => runJobTool('workspace_exec_' + kind, { ...auth, ...args }, { task, store, config });
  return {
    config,
    workspace,
    options,
    task,
    taskId,
    submit,
    run,
    version,
    job,
    write: (value = 'ok') => fs.writeFileSync(path.join(workspace, 'result.txt'), value),
    info: () => acceptanceInfo(store, taskId),
    attempts: () => acceptanceAttempts(store, taskId),
    get store() {
      return store;
    },
    reopen: () => {
      store.close();
      store = new BridgeStore(db);
    },
  };
}

test('criteria are optional, bounded, workspace-relative and explicit about execution', (t) => {
  const f = fixture(t, null);
  assert.deepEqual(f.info(), {});
  assert.deepEqual(f.submit(), { repair: false });
  assert.equal(f.version(), null);
  const invalid = [
    {},
    [],
    { required_files: 'result.txt' },
    { required_files: ['dir\\a', 'dir/a'] },
    { required_checks: [''] },
    { required_checks: [command, command] },
    { required_checks: ['x'.repeat(1000)] },
    { require_tests_pass: true },
    { ...base, require_tests_pass: null },
    { ...base, max_repair_rounds: 11 },
    { ...base, max_repair_rounds: 1.5 },
    { ...base, max_repair_rounds: -1 },
    { ...base, require_test_pass: true },
    ...['.env', '/root/a', '../a', 'src/../a', 'C:\\a', 'a:b', 'a/.git/info'].map((file) => ({
      required_files: [file],
    })),
  ];
  for (const input of invalid) assert.throws(() => normalizeAcceptance(input, f.options), JSON.stringify(input));
  assert.throws(() => normalizeAcceptance(base, { ...f.options, workspace: null }), /workspace/);
  assert.throws(() => normalizeAcceptance(base, { ...f.options, allowExec: false }), /permission/);
  assert.throws(
    () => normalizeAcceptance(base, { ...f.options, config: { allowCommandExec: false } }),
    /permission/,
  );
  assert.deepEqual(normalizeAcceptance(base, f.options), {
    ...base,
    require_tests_pass: true,
    max_repair_rounds: 0,
  });
});

test('repair preserves submissions across a restart, ignores duplicate retries and succeeds on new evidence', (t) => {
  const f = fixture(t, { ...base, max_repair_rounds: 1 });
  assert.equal(f.info().verification_ok, null);
  const first = f.submit();
  assert.equal(first.repair, true);
  assert.equal(first.accepted, false);
  assert.equal(first.verification_ok, false);
  assert.equal(first.verification.files[0].ok, false);
  assert.equal(first.verification.checks[0].ok, false);
  assert.equal(f.store.getTask(f.taskId).status, 'claimed');
  f.reopen();
  assert.equal(f.info().repair_rounds, 1);
  assert.equal(f.submit().replayed, true);
  assert.equal(f.attempts().length, 1);
  f.write();
  f.run();
  const final = f.submit({ raw_result: 'Fixed' });
  assert.equal(final.repair, false);
  assert.equal(final.verification_ok, true);
  assert.equal(f.info().repair_rounds, 1);
  assert.deepEqual(
    f.attempts().map((a) => a.raw_result),
    ['Done', 'Fixed'],
  );
  assert.ok(!JSON.stringify(f.info()).includes('Fixed'));
});

test('an exhausted repair budget allows an unverified result without changing policy or the raw result', (t) => {
  const f = fixture(t, { ...base, max_repair_rounds: 1 });
  f.write();
  assert.equal(f.submit().repair, true);
  f.run({ exitCode: 1 });
  const result = f.submit({ raw_result: 'Still broken' });
  assert.equal(result.repair, false);
  assert.equal(result.verification_ok, false);
  const done = f.store.submitTaskResult({
    taskId: f.taskId,
    submitToken: f.task.submitToken,
    rawResult: 'Still broken',
    status: 'completed',
    actualModel: 'a',
    actualEffort: 'b',
    submittedBy: 'subagent',
  });
  assert.equal(done.policyOk, true);
  assert.equal(done.task.status, 'completed');
  assert.equal(done.task.rawResult, 'Still broken');
  assert.equal(f.info().verification_ok, false);
  assert.throws(() => f.submit(), /unavailable/);
  assert.equal(f.attempts().length, 2);
});

test('invalid submissions and cancelled tasks cannot consume the repair budget', (t) => {
  const f = fixture(t);
  assert.throws(() => f.submit({ submit_token: 'wrong' }), /unavailable/);
  assert.throws(() => f.submit({ raw_result: {} }), /submission/);
  assert.throws(() => f.submit({ handoff: { bogus: 'invalid' } }), /handoff/);
  f.store.cancelTask(f.taskId);
  assert.throws(() => f.submit(), /unavailable/);
  assert.deepEqual(f.attempts(), []);
});

test('migration preserves old command records without treating them as current checks', (t) => {
  const f = fixture(t, { ...base, max_repair_rounds: 1 });
  f.write();
  f.run();
  f.store.db.exec(
    'ALTER TABLE workspace_commands DROP COLUMN write_version; ALTER TABLE workspace_commands DROP COLUMN start_order',
  );
  f.reopen();
  assert.equal(f.store.getWorkspaceCommandCount(f.taskId), 1);
  assert.equal(f.submit().verification_ok, false);
  f.run();
  assert.equal(f.submit().verification_ok, true);
});

test('require the exact root command and prefer the latest start even when completions race', (t) => {
  const f = fixture(t, { ...base, max_repair_rounds: 10 });
  f.write();
  f.run({ command: 'echo ' + command });
  assert.match(f.submit().verification.checks[0].reason, /not run/);
  f.run({ relCwd: 'sub' });
  assert.match(f.submit().verification.checks[0].reason, /root/);
  f.run({ timedOut: true });
  assert.match(f.submit().verification.checks[0].reason, /Timed out/);
  f.run({ exitCode: null });
  assert.equal(f.submit().verification_ok, false);
  const earlier = f.version();
  f.run({ exitCode: 1 });
  f.run({ writeVersion: earlier });
  assert.equal(f.submit().verification.checks[0].exit_code, 1);
  f.run();
  assert.equal(f.submit().verification_ok, true);
});

test('edits during and after checks invalidate earlier evidence, including external artifact changes', (t) => {
  const f = fixture(t, { ...base, max_repair_rounds: 3 });
  f.write();
  const before = f.version();
  f.store.recordWorkspaceWrite({ taskId: f.taskId, action: 'edit', relPath: 'unrelated.txt' });
  f.run({ writeVersion: before });
  assert.match(f.submit().verification.checks[0].reason, /changed/);
  f.run();
  f.write('different contents');
  assert.match(f.submit().verification.checks[0].reason, /changed/);
  f.run();
  assert.equal(f.submit().verification_ok, true);
});

test('file criteria work without execution and reject later workspace link substitution', (t) => {
  const f = fixture(t, { required_files: ['nested/output.txt'], max_repair_rounds: 2 });
  const nested = path.join(f.workspace, 'nested');
  const other = path.join(f.workspace, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'output.txt'), 'value');
  fs.symlinkSync(other, nested, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(f.submit().repair, true);
  fs.unlinkSync(nested);
  fs.renameSync(other, nested);
  assert.equal(f.submit().verification_ok, true);
});

test('explicit observation permits nonzero exits but never a missing, timed out or cancelled check', (t) => {
  const f = fixture(t, { required_checks: [command], require_tests_pass: false, max_repair_rounds: 3 });
  assert.equal(f.submit().repair, true);
  f.run({ timedOut: true });
  assert.equal(f.submit().repair, true);
  f.run({ exitCode: null });
  assert.equal(f.submit().repair, true);
  f.run({ exitCode: 1 });
  assert.equal(f.submit().verification_ok, true);
});

test('running sync and async jobs postpone verification without consuming retries', async (t) => {
  const f = fixture(t);
  f.write();
  const pending = runWorkspaceCommand(f.workspace, { taskId: f.taskId, command }, f.config);
  assert.equal(f.submit().waiting_for_commands, true);
  await pending;
  const { job_id } = await f.job('start', { idempotency_key: 'verify', command });
  assert.equal(f.submit().waiting_for_commands, true);
  assert.deepEqual(f.attempts(), []);
  const done = await f.job('poll', { job_id, wait_seconds: 20 });
  assert.equal(done.exit_code, 0);
  assert.equal(f.submit().verification_ok, true);
  assert.equal(f.attempts().length, 1);
});

test('MCP submission requests a repair and accepts verified synchronous rechecks in the same task', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-accept-rpc-'));
  const store = new BridgeStore(':memory:');
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const config = {
    allowedWorkspaceRoots: [root],
    defaultProvider: provider,
    enabledProviders: new Map([[provider, true]]),
    providers: { [provider]: {} },
    defaultModel: 'test',
    defaultReasoningEffort: 'max',
    security: {},
  };
  const local = createLocal({ store, config });
  const remote = createRemote({ store, config });
  const call = async (handler, name, args) => {
    const r = await handler(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { provider },
    );
    assert.equal(r.error, undefined);
    const data = JSON.parse(r.result.content[0].text);
    assert.ok(!r.result.isError, data.error);
    return data;
  };
  const check = "node -e \"process.exit(require('node:fs').existsSync('result.txt') ? 0 : 1)\"";
  const acceptance = {
    required_files: ['result.txt'],
    required_checks: [check],
    require_tests_pass: true,
    max_repair_rounds: 1,
  };
  const { task_id } = await call(local, prefix + '_dispatch', {
    prompt: 'Repair the missing file.',
    workspace: root,
    mode: 'full',
    acceptance,
  });
  const { submit_token } = await call(remote, 'get_local_task', { task_id });
  const auth = { task_id, submit_token };
  const submit = (raw_result) =>
    call(remote, 'submit_task_result', {
      ...auth,
      status: 'completed',
      raw_result,
      submitted_by: 'subagent',
      actual_model: 'test',
      actual_effort: 'max',
    });
  const run = () => call(remote, 'workspace_run_command', { ...auth, command: check });
  assert.notEqual((await run()).exit_code, 0);
  const rejected = await submit('First attempt');
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.repair, true);
  assert.equal(rejected.verification_ok, false);
  assert.equal(rejected.repair_rounds, 1);
  assert.equal(store.getTask(task_id).submitToken, submit_token);
  await call(remote, 'workspace_write_file', { ...auth, rel_path: 'result.txt', content: 'fixed' });
  assert.equal((await run()).exit_code, 0);
  const done = await submit('Repaired');
  assert.equal(done.accepted, true);
  assert.equal(done.verification_ok, true);
  const result = await call(local, prefix + '_result', { task_id });
  assert.equal(result.raw_result, 'Repaired');
  assert.equal(result.policy_ok, true);
  assert.equal(result.verification_ok, true);
  assert.equal(result.repair_rounds, 1);
  assert.equal(store.getTask(task_id).submitToken, '');
  const history = await call(local, prefix + '_acceptance_attempts', { task_id });
  assert.deepEqual(
    history.attempts.map((a) => a.raw_result),
    ['First attempt', 'Repaired'],
  );
  assert.deepEqual(
    history.attempts.map((a) => a.verification_ok),
    [false, true],
  );
});

test('bind every check to current inputs, including external edits outside required_files and restarts', (t) => {
  const other = 'node --version';
  const f = fixture(t, { required_checks: [command, other], max_repair_rounds: 4 });
  const src = path.join(f.workspace, 'src');
  fs.mkdirSync(src);
  const input = path.join(src, 'main.js');
  fs.writeFileSync(input, 'before');
  f.run();
  f.run({ command: other });
  fs.writeFileSync(input, 'after');
  f.reopen();
  const stale = f.submit();
  assert.equal(stale.verification_ok, false);
  assert.ok(stale.verification.checks.every((c) => !c.ok));
  f.run();
  assert.equal(f.submit().verification_ok, false);
  f.run({ command: other });
  assert.equal(f.submit().verification_ok, true);
  fs.renameSync(input, path.join(src, 'new.js'));
  assert.equal(f.submit().verification_ok, false);
});

test('background checks can generate declared files, but later changes invalidate the evidence', async (t) => {
  const generate = "node -e \"require('node:fs').writeFileSync('result.txt','built')\"";
  const f = fixture(t, { ...base, required_checks: [generate, command], max_repair_rounds: 3 });
  for (const [i, check] of [generate, command].entries()) {
    const { job_id } = await f.job('start', { idempotency_key: 'check-' + i, command: check });
    assert.equal((await f.job('poll', { job_id, wait_seconds: 20 })).exit_code, 0);
  }
  f.reopen();
  assert.equal(f.submit().verification_ok, true);
  f.write('changed after check');
  assert.ok(f.submit().verification.checks.every((c) => !c.ok));
});

test('active commands also delay an unconditional completion but never block failure', async (t) => {
  const f = fixture(t, null);
  const pending = runWorkspaceCommand(f.workspace, { taskId: f.taskId, command }, f.config);
  assert.equal(f.submit().waiting_for_commands, true);
  assert.throws(() => f.submit({ submit_token: 'other' }), /unavailable/);
  assert.deepEqual(f.submit({ status: 'failed' }), { repair: false });
  await pending;
  assert.deepEqual(f.submit(), { repair: false });
  assert.deepEqual(f.attempts(), []);
});

test('an incomplete traversal never produces valid evidence, even when repeated', (t) => {
  const f = fixture(t, { required_checks: [command], max_repair_rounds: 3 });
  const deep = path.join(f.workspace, ...Array(65).fill('d'));
  fs.mkdirSync(deep, { recursive: true });
  f.run();
  assert.match(f.submit().verification.checks[0].reason, /Incomplete snapshot/);
  fs.rmdirSync(deep);
  assert.equal(f.submit().verification_ok, false);
  f.run();
  assert.equal(f.submit().verification_ok, true);
});

test('a generator cannot silently change a different input while producing declared files', (t) => {
  const f = fixture(t, { ...base, max_repair_rounds: 3 });
  const input = path.join(f.workspace, 'input.txt');
  fs.writeFileSync(input, 'v1');
  const finish = beginAcceptanceCheck(f.store, f.task, f.config, command);
  fs.writeFileSync(input, 'v2 changed');
  f.write();
  f.run({ writeVersion: finish() });
  assert.equal(f.submit().verification_ok, false);
  f.run();
  assert.equal(f.submit().verification_ok, true);
});
