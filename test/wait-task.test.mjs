import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBridgeServer } from '../src/server.mjs';

const script = fileURLToPath(new URL('../scripts/wait-task.mjs', import.meta.url));
const key = () => randomBytes(32).toString('hex');
const a = 'task_' + 'a'.repeat(32);
const b = 'task_' + 'b'.repeat(32);
const group = 'group_' + 'c'.repeat(32);
const completed = { task_id: a, status: 'completed', policy_ok: true, verification_ok: null };

function cli(t, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot watch '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  if (config) fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const run = (args, overrides = {}) => new Promise((resolve, reject) => {
    const env = { SystemRoot: process.env.SystemRoot, DOT_BRIDGE_CONFIG: file, ...overrides };
    execFile(process.execPath, [script, ...args], { env, cwd: dir, timeout: 15000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err && (err.signal || typeof err.code !== 'number')) return reject(err);
        resolve({ code: err?.code ?? 0, stdout, stderr });
      });
  });
  return { run, file };
}

// Simulate full wait windows and interrupted connections without sleeping 45 s.
async function fixture(t, handle) {
  const token = key(), calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/agy/mcp' || req.headers.authorization !== 'Bearer ' + token)
      return res.writeHead(401).end();
    let raw = '';
    for await (const part of req) raw += part;
    const { id, method, params } = JSON.parse(raw);
    const reply = result => res.writeHead(200).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    if (method === 'initialize') {
      return reply({ protocolVersion: params.protocolVersion, serverInfo: { name: 'dot-bridge-local' } });
    }
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    calls.push(params);
    const send = data => reply({ content: [{ type: 'text', text: JSON.stringify(data) }] });
    handle(calls.length, send, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const port = server.address().port;
  const { run } = cli(t, { localPort: port, localTokens: { default: key(), test: token } });
  return { calls, token, port, run: (args, env) => run([...args, '--client', 'test'], env) };
}

test('background watcher wakes once on real local submission, never prints progress or the result', async t => {
  const localTokens = { user: key() };
  const server = createBridgeServer({
    host: '127.0.0.1', localPort: 0, dotPort: 0, localTokens, bridgeSecret: key(),
    skipPersistConfig: true, dbPath: ':memory:', security: { trustLocalProxy: false }, log: () => {},
  });
  const { local } = await server.start();
  t.after(() => server.stop());
  const { store } = server;
  const { taskId } = store.createTask({ prompt: 'private', requiredModel: 'test', requiredEffort: 'max' });
  const { submitToken } = store.claimTask(taskId, 'dot', { claim_id: 'watcher_test_claim' });
  const { run } = cli(t, { host: '127.0.0.1', localPort: 1, localTokens });
  const wait = store.scheduler.wait;
  let calls = 0;
  store.scheduler.wait = (...args) => {
    calls++;
    const waiting = wait(...args);
    store.updateTaskProgress({ taskId, submitToken, note: 'private progress' });
    store.submitTaskResult({ taskId, submitToken, status: 'completed', actualModel: 'test',
      actualEffort: 'max', submittedBy: 'subagent', rawResult: 'private report' });
    return waiting;
  };
  const outcome = await run([taskId], { DOT_BRIDGE_LOCAL_PORT: String(local.port) });
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.equal(calls, 1);
  assert.equal(outcome.stderr, '');
  assert.deepEqual(JSON.parse(outcome.stdout), {
    event: 'finished', finished: [{ ...completed, task_id: taskId }], next: 'dot_result',
  });
  store.scheduler.wait = wait;
  const replay = await run([taskId], { DOT_BRIDGE_PORT: String(local.port) });
  assert.deepEqual(replay, outcome);
  assert.equal(store.getTask(taskId).rawResult, 'private report');
});

test('multiple silent windows and retry on disconnect produce one receipt for all selected tasks', async t => {
  const { calls, run } = await fixture(t, (attempt, send, response) => {
    if (attempt === 2) return response.destroy();
    const finished = [{ ...completed, progress_note: 'private', workspace: 'private' }];
    if (attempt < 4) return send({ timed_out: true, all_done: false, finished, pending_task_ids: [b] });
    finished.push({ ...completed, task_id: b, verification_ok: true });
    send({ timed_out: false, all_done: true, finished, pending_task_ids: [] });
  });
  const { code, stdout, stderr } = await run([a, b]);
  assert.equal(code, 0, stderr);
  assert.equal(stderr, '');
  assert.equal(stdout.trim().split('\n').length, 1);
  assert.deepEqual(JSON.parse(stdout), {
    event: 'finished', finished: [completed, { ...completed, task_id: b, verification_ok: true }], next: 'dot_result',
  });
  assert.equal(calls.length, 4);
  for (const call of calls)
    assert.deepEqual(call, { name: 'dot_wait_all', arguments: { task_ids: [a, b], wait_seconds: 45 } });
});

test('group receipt flags rejected policy, failed verification, failure and cancellation', async t => {
  const variants = [{ policy_ok: false }, { verification_ok: false }, { status: 'failed' }, { status: 'cancelled' }];
  const { calls, run } = await fixture(t, (attempt, send) => {
    const row = { ...completed, group_id: group, ...variants[attempt - 1], error: 'private' };
    send({ all_done: true, timed_out: false, finished: [row], pending_task_ids: [] });
  });
  for (const variant of variants) {
    const { code, stdout, stderr } = await run(['--group', group]);
    assert.equal(code, 1, stderr);
    assert.deepEqual(JSON.parse(stdout).finished, [{ ...completed, ...variant }]);
  }
  assert.ok(calls.every(call => call.arguments.group_id === group && !call.arguments.task_ids));
});

test('a blocked route or deadline prompts inspection without cancellation or redispatch', async t => {
  const { calls, run } = await fixture(t, (i, send) => {
    if (i === 1) send({ all_done: false, timed_out: true, finished: [], pending_task_ids: [a], blocked_task_ids: [a] });
    // The second request never replies. The client must bound the request itself.
  });
  const blocked = await run([a]);
  assert.equal(blocked.code, 1);
  assert.deepEqual(JSON.parse(blocked.stdout), { event: 'blocked', blocked_task_ids: [a], next: 'dot_status' });
  const deadline = await run(['--timeout', '1', '--group', group]);
  assert.equal(deadline.code, 3, deadline.stderr);
  assert.deepEqual(JSON.parse(deadline.stdout), { event: 'timeout', group_id: group, next: 'dot_group_status' });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.name === 'dot_wait_all'));
});

test('watcher rejects unexpected task IDs, malformed fields, secrets, and redirects', async t => {
  const secret = key();
  const { calls, port, run } = await fixture(t, (attempt, send, res) => {
    if (attempt === 1)
      return res.writeHead(307, { Location: 'http://127.0.0.1:' + port + '/agy/mcp' }).end(secret);
    const row = attempt === 2 ? { ...completed, task_id: b } : { ...completed, status: secret };
    send({ all_done: true, timed_out: false, finished: [row], pending_task_ids: [] });
  });
  for (let i = 1; i <= 3; i++) {
    const outcome = await run([a]);
    assert.equal(outcome.code, 2);
    assert.equal(outcome.stdout, '');
    assert.ok(!outcome.stderr.includes(secret));
    assert.equal(calls.length, i);
  }
});

test('help and invalid selections do not provision settings, guess missing credentials, or accept remote hosts', async t => {
  const { run, file } = cli(t);
  assert.equal((await run(['--help'])).code, 0);
  for (const args of [[a], [a,a], ['not-an-id'], [a, '--group', group], [a, '--timeout', '0']]) {
    const result = await run(args);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
  }
  assert.equal(fs.existsSync(file), false);
  const localTokens = { default: key() };
  fs.writeFileSync(file, JSON.stringify({ host: 'example.invalid', localTokens }));
  assert.match((await run([a])).stderr, /loopback/);
  const unknown = await run([a, '--client', 'missing'], { DOT_BRIDGE_HOST: '127.0.0.1' });
  assert.match(unknown.stderr, /credential/);
  assert.ok(!unknown.stderr.includes(localTokens.default));
});
