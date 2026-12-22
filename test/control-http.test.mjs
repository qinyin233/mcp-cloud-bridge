import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { createBridgeServer } from '../src/server.mjs';
import { loadConfig } from '../src/config.mjs';
import { checkIdentities, principalFor } from '../src/identity.mjs';
import { signStandardWebhook } from '../src/webhooks.mjs';

test('first start uses example routes and preserves a custom provider on restart', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  const first = loadConfig({ configPath });
  checkIdentities(first);
  assert.equal(first.createdConfigFile, true);
  assert.deepEqual([...first.enabledProviders.keys()], ['provider_a']);
  assert.equal(first.defaultProvider, 'provider_a');
  assert.deepEqual(first.egress.provider_a, ['192.0.2.0/24']);
  for (const settings of Object.values(first.providers)) {
    assert.equal(settings.defaultModel, 'auto');
    assert.equal(settings.defaultReasoningEffort, 'auto');
    assert.ok(settings.allowedWebhookHosts.every((host) => host.endsWith('.example.com')));
  }
  const custom = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  custom.defaultProvider = 'lab-east';
  custom.providers = { 'lab-east': { ...custom.providers.provider_a, defaultModel: 'lab-model' } };
  fs.writeFileSync(configPath, JSON.stringify(custom));
  const next = loadConfig({ configPath });
  checkIdentities(next);
  assert.equal(next.createdConfigFile, false);
  assert.equal(next.defaultProvider, 'lab-east');
  assert.deepEqual(next.providers, custom.providers);
  assert.deepEqual(next.localTokens, custom.localTokens);
});

async function loopback(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-roundtrip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const provider = 'lab-east';
  const key = () => randomBytes(32).toString('hex');
  const secret = key(),
    token = key(),
    webhook = 'whsec_' + randomBytes(32).toString('base64');
  const events = [];
  const receiver = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const expected = signStandardWebhook({
      secret: webhook,
      webhookId: req.headers['webhook-id'],
      timestampSec: Number(req.headers['webhook-timestamp']),
      rawBody: raw,
    });
    events.push({ valid: expected === req.headers['webhook-signature'], payload: JSON.parse(raw) });
    res.writeHead(204).end();
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => receiver.close(resolve)));
  const bridge = createBridgeServer({
    skipPersistConfig: true,
    localPort: 0,
    remotePort: 0,
    defaultProvider: provider,
    providers: { [provider]: { enabled: true, secret } },
    dbPath: ':memory:',
    host: '127.0.0.1',
    allowLocalWebhook: true,
    localTokens: { test: token },
    allowedWorkspaceRoots: [root],
    security: { trustLocalProxy: false, expectedPublicHost: '' },
    log: () => {},
  });
  const { local, remote } = await bridge.start();
  t.after(() => bridge.stop());
  const url = 'http://127.0.0.1:';
  bridge.store.upsertSubscription({
    id: 'control',
    principal: principalFor(provider),
    eventName: 'local_task.control',
    callbackUrl: url + receiver.address().port + '/callback',
    secret: webhook,
    refreshBefore: null,
  });
  const rpc = async (isLocal, method, params = {}) => {
    const target = isLocal ? local.port + '/local/mcp' : remote.port + '/' + provider + '/' + secret + '/mcp';
    const res = await fetch(url + target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(isLocal ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.error, undefined);
    return data.result;
  };
  const call = async (local, name, args) => {
    const r = await rpc(local, 'tools/call', { name, arguments: args });
    const o = JSON.parse(r.content[0].text);
    assert.ok(!r.isError, o.error);
    return o;
  };
  const send = (name, args) => call(true, 'bridge_' + name, args);
  const use = (name, args) => call(false, name, args);
  const subscribe = () =>
    bridge.store.upsertSubscription({
      id: 'group-created',
      principal: principalFor(provider),
      eventName: 'local_task.created',
      callbackUrl: url + receiver.address().port + '/callback',
      secret: webhook,
      refreshBefore: null,
    });
  return { root, send, use, rpc, events, subscribe, provider };
}

test('loopback MCP round trip: signed control, review, apply, background verification and handoff', async (t) => {
  const { root, send, use, rpc, events, provider } = await loopback(t);
  const tools = (await rpc(false, 'tools/list')).tools.map((t) => t.name);
  for (const name of ['get_task_control', 'workspace_exec_start', 'workspace_apply_patch', 'workspace_diagnostics'])
    assert.ok(tools.includes(name));
  const file = path.join(root, 'demo.json');
  fs.writeFileSync(file, '{"value":1}');
  const { task_id } = await send('dispatch', { workspace: root, prompt: 'test', mode: 'full' });
  const { submit_token } = await use('get_local_task', { task_id });
  const auth = { task_id, submit_token };
  const steer = await send('steer', { task_id, message: 'use 42' });
  assert.equal(steer.notification.delivered, 1);
  assert.equal(events.length, 1);
  assert.ok(events[0].valid);
  assert.equal(events[0].payload.name, 'local_task.control');
  assert.ok(!JSON.stringify(events[0]).includes('use 42'));
  const pending = await use('get_task_control', auth);
  assert.equal(pending.messages[0].message, 'use 42');
  await use('update_task_progress', {
    ...auth,
    note: 'received',
    ack_control_id: pending.ack_through,
    handoff: { goal: 'use 42' },
  });
  const rel_path = 'demo.json';
  const read = await use('workspace_read_files', { task_id, files: [{ rel_path }] });
  const files = [{ rel_path, expected_sha256: read.files[0].sha256, edits: [{ old_text: '1', new_text: '42' }] }];
  assert.equal((await use('workspace_diff', { task_id, files })).applied, false);
  assert.equal(JSON.parse(fs.readFileSync(file)).value, 1);
  assert.equal((await use('workspace_apply_patch', { ...auth, files })).applied, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).value, 42);
  const command = process.platform === 'win32' ? 'Get-Content demo.json' : 'cat demo.json';
  const { job_id } = await use('workspace_exec_start', { ...auth, command, idempotency_key: 'verify' });
  assert.equal((await use('workspace_exec_poll', { ...auth, job_id, wait_seconds: 10 })).exit_code, 0);
  assert.equal(JSON.parse((await use('workspace_exec_read', { ...auth, job_id })).text).value, 42);
  await use('submit_task_result', {
    ...auth,
    status: 'completed',
    submitted_by: 'subagent',
    actual_model: 'test',
    actual_effort: 'test',
    raw_result: 'verified',
    handoff: { verification: '42' },
  });
  const end = await send('result', { task_id });
  assert.equal(end.provider, provider);
  assert.equal(end.policy_ok, true);
  assert.deepEqual(end.handoff, { goal: 'use 42', verification: '42' });
  assert.equal(end.workspace_commands.length, 1);
  assert.equal(end.workspace_writes.length, 1);
});

test('signed group delivery waits for dependencies and delivers peer data without credentials', async (t) => {
  const { send, use, events, subscribe } = await loopback(t);
  subscribe();
  const group = await send('dispatch_group', {
    model: 'test',
    reasoning_effort: 'test',
    tasks: [
      { key: 'build', prompt: 'build' },
      { key: 'review', prompt: 'review', depends_on: ['build'] },
    ],
  });
  const [first, last] = group.tasks;
  const creations = () =>
    events.filter((e) => e.payload.name === 'local_task.created').map((e) => e.payload.data.task_id);
  assert.deepEqual(creations(), [first.task_id]);
  const claim = async (task) => {
    const { task_id } = task;
    const { submit_token } = await use('get_local_task', { task_id });
    return { task_id, submit_token };
  };
  const submit = (auth) =>
    use('submit_task_result', {
      ...auth,
      status: 'completed',
      submitted_by: 'subagent',
      raw_result: 'ok',
      actual_model: 'test',
      actual_effort: 'test',
    });
  const a = await claim(first);
  await use('shared_publish', { ...a, key: 'interface', content: 'private sample data' });
  await use('send_message', { ...a, to: 'review', message: 'check new interface' });
  assert.deepEqual(creations(), [first.task_id]);
  assert.ok((await submit(a)).accepted);
  for (let i = 0; i < 100 && creations().length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(creations(), [first.task_id, last.task_id]);
  assert.ok(events.every((e) => e.valid));
  const serialized = JSON.stringify(events);
  for (const s of [a.submit_token, 'private sample data', 'check new interface'])
    assert.ok(!serialized.includes(s));
  const b = await claim(last);
  assert.equal((await use('shared_list', b)).entries[0].key, 'interface');
  const read = await use('shared_read', { ...b, key: 'interface' });
  assert.equal(read.content, 'private sample data');
  const pending = await use('get_task_control', b);
  assert.equal(pending.messages[0].source.member_key, 'build');
  await use('get_task_control', { ...b, ack_control_id: pending.ack_through });
  assert.ok((await submit(b)).accepted);
  const status = await send('group_status', { group_id: group.group_id });
  assert.equal(status.status, 'completed');
});
