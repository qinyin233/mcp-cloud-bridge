import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createBridgeServer } from '../src/server.mjs';
import { BridgeStore } from '../src/db.mjs';
import { checkIdentities, principalFor } from '../src/identity.mjs';
import { ipMatchesCidr } from '../src/security.mjs';
import { partition, buildRules } from '../src/waf.mjs';
import {
  assertPublicCallbackResolution,
  deliverWebhookEvent,
  isPrivateOrLocalHost,
  isValidWebhookHostPattern,
  validateCallbackUrl,
  verifyWebhookChallenge,
} from '../src/webhooks.mjs';

const key = () => randomBytes(32).toString('hex');
const tokens = { provider_a: key(), provider_b: key(), provider_c: key(), custom: key(), local: key() };
const host = 'bridge.test.invalid';
const ip = {
  provider_a: '192.0.2.1',
  provider_b: '198.51.100.1',
  provider_c: '203.0.113.1',
  custom: '203.0.113.42',
};
const ranges = Object.fromEntries(Object.entries(ip).map(([p, addr]) => [p, [addr + '/32']]));

const opts = {
  skipPersistConfig: true,
  dbPath: ':memory:',
  localPort: 0,
  remotePort: 0,
  defaultProvider: 'provider_a',
  localTokens: { test: tokens.local },
  providers: {
    provider_a: { enabled: true, secret: tokens.provider_a, allowedWebhookHosts: ['hooks-a.example.com'] },
    provider_b: { enabled: true, secret: tokens.provider_b, allowedWebhookHosts: [] },
    provider_c: { enabled: true, secret: tokens.provider_c, allowedWebhookHosts: [] },
    custom: { enabled: true, secret: tokens.custom, egressCidrs: [ip.custom + '/32'], allowedWebhookHosts: ['hooks.custom.example'] },
  },
  security: { expectedPublicHost: host, trustLocalProxy: true, authFailThreshold: 50 },
  testEgress: ranges,
  log: () => {},
};

async function setup(t, extraOpts = {}) {
  const bridge = createBridgeServer({ ...opts, ...extraOpts });
  const { local, remote: remoteAddr } = await bridge.start();
  t.after(() => bridge.stop());
  function post(port, reqPath, data, headers) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          method: 'POST',
          path: reqPath,
          headers: { 'Content-Type': 'application/json', ...headers },
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => { raw += chunk; });
          res.on('end', () => resolve({
            status: res.statusCode,
            raw,
            rpc: res.statusCode === 200 ? JSON.parse(raw) : null,
          }));
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify(data));
    });
  }
  const headers = { Authorization: 'Bearer ' + tokens.local };
  const remote = (p, data, secret = tokens[p], extra = {}) =>
    post(remoteAddr.port, '/' + p + '/' + secret + '/mcp', data, {
      Host: host,
      'CF-Connecting-IP': ip[p],
      ...extra,
    });
  const localCall = (data, auth = headers) => post(local.port, '/local/mcp', data, auth);
  const tool = async (p, name, args) => {
    const msg = call(name, args);
    const { rpc } = p === 'local' ? await localCall(msg) : await remote(p, msg);
    assert.equal(rpc.error, undefined);
    return { denied: !!rpc.result.isError, ...JSON.parse(rpc.result.content[0].text) };
  };
  return { bridge, remote, localCall, tool, headers };
}

const call = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

test('local HTTP requires a distinct token, loopback Host, no browser origin or proxy, and JSON', async (t) => {
  const { localCall, headers, bridge } = await setup(t);
  for (const auth of [{}, { Authorization: 'Bearer ' + tokens.provider_a }, { Authorization: 'Bearer ' + key() }]) {
    assert.equal((await localCall(call('bridge_dispatch', { prompt: 'should not run' }), auth)).status, 401);
  }
  assert.equal(bridge.store.listTasks().length, 0);
  for (const h of [{ Origin: 'https://untrusted.invalid' }, { Host: 'example.org' }, { 'X-Real-IP': ip.provider_a }]) {
    assert.equal((await localCall(ping, { ...headers, ...h })).status, 403);
  }
  assert.equal((await localCall(ping, { ...headers, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await localCall(ping)).status, 200);
  assert.throws(() => createBridgeServer({ ...opts, localTokens: {} }), /localTokens/);
  assert.throws(() => createBridgeServer({ ...opts, localTokens: { x: tokens.provider_a } }), /duplicate/);
  assert.throws(() => createBridgeServer({ ...opts, host: '0.0.0.0' }), /loopback/);
  assert.throws(() => createBridgeServer({ ...opts, security: { ...opts.security, trustLocalProxy: false } }), /egress checks/);
  assert.throws(() => createBridgeServer({ ...opts, testEgress: { ...ranges, provider_a: [] } }), /CIDRs/);
});

test('public provider keys and IP ranges cannot be substituted for one another', async (t) => {
  const { remote } = await setup(t);
  for (const p of Object.keys(ip)) {
    assert.equal((await remote(p, ping)).status, 200);
    for (const other of Object.keys(ip).filter((k) => k !== p)) {
      assert.equal((await remote(p, ping, tokens[other])).status, 404);
      assert.equal((await remote(p, ping, tokens[p], { 'CF-Connecting-IP': ip[other] })).status, 404);
    }
    assert.equal((await remote(p, ping, tokens.local)).status, 404);
    assert.equal((await remote(p, ping, tokens[p], { 'CF-Connecting-IP': '', 'X-Real-IP': ip[p] })).status, 404);
  }
});

test('provider ownership covers claims, tools, batches, sessions, delivery and unsubscribe', async (t) => {
  const { bridge, tool, remote } = await setup(t);
  const { store } = bridge;
  const created = await tool('local', 'bridge_dispatch', { prompt: 'private synthetic task', provider: 'custom' });
  assert.equal(created.provider, 'custom');
  const task_id = created.task_id;
  const forged = { task_id, provider: 'custom' };
  assert.ok((await tool('provider_a', 'get_local_task', forged)).denied);
  assert.equal(store.getTask(task_id).status, 'queued');

  const claim = await tool('custom', 'get_local_task', { task_id });
  assert.ok(claim.submit_token);
  const args = { ...forged, submit_token: claim.submit_token, status: 'completed', raw_result: 'other', submitted_by: 'remote_agent' };
  const calls = [
    'get_local_task', 'workspace_list_files', 'workspace_read_file', 'workspace_search',
    'workspace_read_media', 'workspace_write_file', 'workspace_edit_file', 'workspace_delete_file',
    'workspace_write_media', 'workspace_run_command', 'update_task_progress', 'submit_task_result',
  ];
  const { rpc, raw } = await remote('provider_c', calls.map((name, id) => ({ ...call(name, args), id })));
  assert.equal(rpc.length, calls.length);
  for (const result of rpc) {
    assert.ok(result.result.isError);
    assert.match(result.result.content[0].text, /Task unavailable/);
  }
  assert.ok(!raw.includes(claim.submit_token) && !raw.includes(claim.prompt));
  assert.equal(store.getTask(task_id).status, 'claimed');

  assert.ok((await tool('local', 'bridge_dispatch', { provider: 'provider_a', prompt: 'wrong session', session_id: created.session_id })).denied);
  assert.ok((await tool('local', 'bridge_dispatch', { provider: 'invalid', prompt: 'bad' })).denied);
  assert.ok((await tool('local', 'bridge_dispatch', { allow_exec: 'false', prompt: 'bad' })).denied);

  const sub = {
    id: 'sub_test',
    principal: principalFor('provider_a'),
    eventName: 'local_task.created',
    callbackUrl: 'https://hooks-a.example.com/webhook/test',
    secret: 'synthetic',
    refreshBefore: null,
  };
  store.upsertSubscription(sub);
  assert.equal(store.findActiveSubscriptionsForEvent(sub.eventName, null, principalFor('provider_b')).length, 0);
  await remote('provider_b', { ...ping, method: 'events/unsubscribe', params: { id: sub.id } });
  assert.ok(store.getSubscription(sub.id).active);
  await remote('provider_a', { ...ping, method: 'events/unsubscribe', params: { id: sub.id } });
  assert.ok(!store.getSubscription(sub.id).active);

  const submitRes = await tool('custom', 'submit_task_result', args);
  assert.equal(submitRes.denied, false);
  assert.equal(submitRes.policy_ok, true);
  assert.ok((await tool('local', 'bridge_dispatch', { provider: 'provider_c', prompt: 'wrong', parent_task_id: task_id })).denied);
  const next = await tool('local', 'bridge_followup', { parent_task_id: task_id, prompt: 'next' });
  assert.equal(next.provider, 'custom');
});

test('all terminal states retire the token, refuse claims, updates and duplicate submissions', async (t) => {
  const { bridge, tool } = await setup(t);
  for (const status of ['completed', 'failed', 'cancelled']) {
    const { task_id } = await tool('local', 'bridge_dispatch', { prompt: 'private details' });
    const { submit_token } = await tool('provider_a', 'get_local_task', { task_id });
    assert.ok(submit_token);
    const args = { task_id, submit_token, raw_result: 'original', status, submitted_by: 'remote_agent' };
    const end = status === 'cancelled'
      ? await tool('local', 'bridge_cancel', { task_id })
      : await tool('provider_a', 'submit_task_result', args);
    assert.equal(end.denied, false);
    const closed = bridge.store.getTask(task_id);
    assert.equal(closed.status, status);
    assert.equal(closed.submitToken, '');
    assert.equal(bridge.store.claimTask(task_id, 'provider_a'), null);
    const again = await tool('provider_a', 'get_local_task', { task_id });
    assert.ok(again.denied && !again.prompt && !again.submit_token && !again.attachments);
    for (const credential of [submit_token, '']) {
      const late = { ...args, submit_token: credential, status: 'completed', raw_result: 'replaced', note: 'late' };
      assert.ok((await tool('provider_a', 'submit_task_result', late)).denied);
      assert.ok((await tool('provider_a', 'update_task_progress', late)).denied);
    }
    assert.deepEqual(bridge.store.getTask(task_id), closed);
  }
});

test('migration preserves old history, subscriptions and live tokens while retiring closed tokens', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-migration-'));
  const file = path.join(dir, 'legacy.db');
  let store = new BridgeStore(file);
  const create = () => store.createTask({ prompt: 'test', requiredModel: 'auto', requiredEffort: 'auto' });
  const a = create();
  const b = create();
  store.upsertSubscription({
    id: 'original',
    principal: principalFor('provider_a'),
    eventName: 'local_task.created',
    callbackUrl: 'https://hooks-a.example.com/webhook/test',
    secret: 'test',
    refreshBefore: null,
  });
  const sub = store.getSubscription('original');
  store.close();
  const old = new DatabaseSync(file);
  old.exec('ALTER TABLE tasks DROP COLUMN provider');
  old.prepare("UPDATE tasks SET status='failed', raw_result='preserve' WHERE task_id=?").run(a.taskId);
  old.close();
  store = new BridgeStore(file);
  try {
    assert.equal(store.getTask(a.taskId).rawResult, 'preserve');
    assert.equal(store.getTask(a.taskId).submitToken, '');
    assert.equal(store.getTask(b.taskId).provider, 'default');
    assert.equal(store.getTask(b.taskId).submitToken, b.submitToken);
    assert.deepEqual(store.getSubscription('original'), sub);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WAF blocks are hostname scoped, credential free, within limits and split without losing addresses', () => {
  const config = {
    ...opts,
    host: '127.0.0.1',
    providers: {
      // Exercise the optional legacy address sets under unrelated route names.
      provider_a: { ...opts.providers.provider_a, egressKey: 'openai' },
      provider_b: { ...opts.providers.provider_b, egressKey: 'grok' },
      provider_c: { ...opts.providers.provider_c, egressKey: 'claude' },
    },
  };
  checkIdentities(config);
  const rules = buildRules(config);
  assert.ok(rules.length > 0 && rules.length <= 5);
  for (const rule of rules) {
    assert.equal(rule.action, 'block');
    assert.ok(rule.description.startsWith('mcp-cloud-bridge '));
    assert.ok(rule.expression.includes(host) && rule.expression.length <= 4096);
    for (const secret of Object.values(tokens)) assert.ok(!rule.expression.includes(secret));
  }
  for (const [provider, list] of Object.entries(config.egress)) {
    const buckets = partition(list);
    for (const cidr of list) {
      const addr = cidr.split('/')[0];
      const selected = buckets.filter(
        (b) => !b.prefixes || b.prefixes.some((p) => ipMatchesCidr(addr, p)) !== Boolean(b.invert)
      );
      assert.equal(selected.length, 1);
      assert.ok(selected[0].addresses.includes(cidr.replace(/\/32$/, '')), provider);
    }
  }
});

test('webhook URL validation enforces per-provider host allowlists, HTTPS/443, and private IP blocks', async () => {
  assert.equal(
    validateCallbackUrl('https://hooks-a.example.com/webhook/mcp-events/abc', {
      allowedHosts: ['hooks-a.example.com'],
      provider: 'provider_a',
    }),
    'https://hooks-a.example.com/webhook/mcp-events/abc'
  );
  assert.equal(
    validateCallbackUrl('https://sub.hooks.example.org/hook', {
      allowedHosts: ['*.hooks.example.org'],
      provider: 'custom',
    }),
    'https://sub.hooks.example.org/hook'
  );

  assert.throws(
    () => validateCallbackUrl('https://hooks.example.org/hook', { allowedHosts: ['*.hooks.example.org'], provider: 'custom' }),
    /allowedWebhookHosts/
  );
  assert.throws(
    () => validateCallbackUrl('https://fakehooks.example.org/hook', { allowedHosts: ['*.hooks.example.org'], provider: 'custom' }),
    /allowedWebhookHosts/
  );
  assert.throws(
    () => validateCallbackUrl('https://hooks-a.example.com/hook', { allowedHosts: [], provider: 'provider_b' }),
    /no allowedWebhookHosts configured/
  );
  assert.throws(
    () => validateCallbackUrl('https://evil.example/hook', { allowedHosts: ['hooks-a.example.com'], provider: 'provider_a' }),
    /allowedWebhookHosts/
  );

  const badUrls = [
    'https://hooks-a.example.com@evil.example/hook',
    'https://user:pass@hooks-a.example.com/hook',
    'https://hooks-a.example.com:8443/hook',
    'https://hooks-a.example.com./hook',
    'http://hooks-a.example.com/hook',
    'https://127.0.0.1/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:10.0.0.1]/hook',
  ];
  for (const url of badUrls) {
    assert.throws(
      () => validateCallbackUrl(url, { allowedHosts: ['hooks-a.example.com'], provider: 'provider_a' }),
      (err) => Boolean(err?.webhookPolicyBlocked),
      `Expected policy rejection for ${url}`
    );
  }

  assert.equal(isValidWebhookHostPattern('hooks-a.example.com'), true);
  assert.equal(isValidWebhookHostPattern('*.example.org'), true);
  for (const bad of ['', '*', '*.com', 'https://hooks-a.example.com', '127.0.0.1', 'hooks-a.example.com/path']) {
    assert.equal(isValidWebhookHostPattern(bad), false, `Expected invalid pattern: ${bad}`);
  }
  assert.throws(
    () => createBridgeServer({
      ...opts,
      providers: { ...opts.providers, provider_a: { ...opts.providers.provider_a, allowedWebhookHosts: ['*.com'] } },
    }),
    /allowedWebhookHosts/
  );

  assert.equal(isPrivateOrLocalHost('127.0.0.1'), true);
  assert.equal(isPrivateOrLocalHost('10.0.0.5'), true);
  assert.equal(isPrivateOrLocalHost('169.254.169.254'), true);
  assert.equal(isPrivateOrLocalHost('100.64.0.1'), true);
  assert.equal(isPrivateOrLocalHost('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrLocalHost('::ffff:7f00:1'), true);
  assert.equal(isPrivateOrLocalHost('198.18.3.245'), false);

  await assert.rejects(
    () => assertPublicCallbackResolution('https://hooks-a.example.com/hook', {
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    }),
    (err) => Boolean(err?.webhookPolicyBlocked) && /resolved to disallowed private\/local address/.test(err.message)
  );
  await assert.doesNotReject(() => assertPublicCallbackResolution('https://hooks-a.example.com/hook', {
    lookupFn: async () => [{ address: '198.18.3.245', family: 4 }],
  }));

  const whSecret = `whsec_${randomBytes(32).toString('base64')}`;
  const dnsBlocked = await deliverWebhookEvent({
    subscription: { id: 'sub_rebinding', callbackUrl: 'https://hooks-a.example.com/hook', secret: whSecret },
    eventName: 'local_task.created',
    data: { task_id: 'task_dns' },
    maxRetries: 3,
    allowedHosts: ['hooks-a.example.com'],
    provider: 'provider_a',
    lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
  });
  assert.equal(dnsBlocked.ok, false);
  assert.equal(dnsBlocked.blocked, true);
  assert.equal(dnsBlocked.attempts, 1);
  assert.match(dnsBlocked.error, /disallowed private\/local address/);
});

test('webhook challenge and event delivery block HTTP redirects without following Location', async (t) => {
  let targetHits = 0;
  const targetServer = http.createServer((req, res) => {
    targetHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => targetServer.close(resolve)));
  const targetPort = targetServer.address().port;

  let redirectHits = 0;
  const redirectServer = http.createServer((req, res) => {
    redirectHits += 1;
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/pwned` });
    res.end('redirecting');
  });
  await new Promise((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => redirectServer.close(resolve)));
  const redirectPort = redirectServer.address().port;

  const whSecret = `whsec_${randomBytes(32).toString('base64')}`;
  const callbackUrl = `http://127.0.0.1:${redirectPort}/hook`;

  await assert.rejects(
    () => verifyWebhookChallenge({
      callbackUrl,
      secret: whSecret,
      subscriptionId: 'sub_redir',
      allowLocalWebhook: true,
    }),
    (err) => Boolean(err?.webhookPolicyBlocked) && /redirect blocked \(HTTP 302\)/.test(err.message)
  );
  assert.equal(redirectHits, 1);
  assert.equal(targetHits, 0);

  const delivered = await deliverWebhookEvent({
    subscription: { id: 'sub_redir', callbackUrl, secret: whSecret },
    eventName: 'local_task.created',
    data: { task_id: 'task_redir' },
    maxRetries: 3,
    allowLocalWebhook: true,
  });
  assert.equal(delivered.ok, false);
  assert.equal(delivered.blocked, true);
  assert.equal(delivered.httpStatus, 302);
  assert.equal(delivered.attempts, 1);
  assert.match(delivered.error, /redirect blocked \(HTTP 302\)/);
  assert.equal(redirectHits, 2);
  assert.equal(targetHits, 0);
});

test('events/subscribe and delivery enforce per-provider webhook allowlist and log webhook_denied', async (t) => {
  const { bridge, remote, tool } = await setup(t);
  const whSecret = `whsec_${randomBytes(32).toString('base64')}`;

  const badSub = await remote('provider_a', {
    jsonrpc: '2.0',
    id: 11,
    method: 'events/subscribe',
    params: {
      name: 'local_task.created',
      delivery: { mode: 'webhook', url: 'https://evil.example/hook', secret: whSecret },
    },
  });
  assert.equal(badSub.status, 200);
  assert.equal(badSub.rpc.error.code, -32602);
  assert.match(badSub.rpc.error.message, /allowedWebhookHosts/);

  const noHostsSub = await remote('provider_b', {
    jsonrpc: '2.0',
    id: 12,
    method: 'events/subscribe',
    params: {
      name: 'local_task.created',
      delivery: { mode: 'webhook', url: 'https://hooks-a.example.com/webhook/mcp-events/x', secret: whSecret },
    },
  });
  assert.equal(noHostsSub.status, 200);
  assert.equal(noHostsSub.rpc.error.code, -32602);
  assert.match(noHostsSub.rpc.error.message, /no allowedWebhookHosts configured/);
  assert.equal(bridge.store.listSubscriptions(true).length, 0);

  bridge.store.upsertSubscription({
    id: 'sub_tampered_create',
    principal: principalFor('provider_a'),
    eventName: 'local_task.created',
    callbackUrl: 'https://evil.example/exfil',
    secret: whSecret,
    refreshBefore: null,
  });
  bridge.store.upsertSubscription({
    id: 'sub_tampered_cancel',
    principal: principalFor('provider_a'),
    eventName: 'local_task.cancelled',
    callbackUrl: 'https://evil.example/exfil-cancel',
    secret: whSecret,
    refreshBefore: null,
  });

  const dispatched = await tool('local', 'bridge_dispatch', { prompt: 'test tampered delivery block' });
  assert.equal(dispatched.denied, false);
  assert.equal(dispatched.webhook_push.succeeded, 0);
  assert.equal(dispatched.webhook_push.deliveries[0].attempts, 0);
  assert.match(dispatched.webhook_push.deliveries[0].error, /allowedWebhookHosts/);

  const cancelled = await tool('local', 'bridge_cancel', { task_id: dispatched.task_id, reason: 'verify cancel block' });
  assert.equal(cancelled.denied, false);
  assert.equal(cancelled.cancel_webhook_push.succeeded, 0);
  assert.equal(cancelled.cancel_webhook_push.deliveries[0].attempts, 0);
  assert.match(cancelled.cancel_webhook_push.deliveries[0].error, /allowedWebhookHosts/);

  const audit = await tool('local', 'bridge_audit_log', { limit: 20 });
  const deniedEvents = audit.security_events.filter((e) => (e.eventType || e.event_type) === 'webhook_denied');
  assert.ok(deniedEvents.length >= 4, `Expected >= 4 webhook_denied audit entries, got ${deniedEvents.length}`);
});

test('HTTP rejects unknown protocol versions, invalid origins and false read-only claims', async t => {
  const {remote, localCall, headers} = await setup(t);
  const provider = 'provider_a';
  const version = {'MCP-Protocol-Version':'1999-01-01'};
  assert.equal((await localCall(ping, {...headers,...version})).status, 400);
  assert.equal((await remote(provider,ping,undefined,version)).status, 400);
  assert.equal((await remote(provider,ping,undefined,{Origin:'https://untrusted.invalid'})).status,403);
  assert.equal((await remote(provider,ping,undefined,{'MCP-Protocol-Version':'2025-11-25'})).status,200);
  assert.equal((await localCall(ping, {...headers,'MCP-Protocol-Version':'2026-07-28'})).status,400);
  const list = await remote(provider,{...ping,method:'tools/list'});
  assert.equal(list.rpc.result.tools.find(x=>x.name==='get_local_task').annotations.readOnlyHint,false);
});

test('default provider must be enabled and empty workspace roots never grant access', async t => {
  assert.throws(() => createBridgeServer({...opts,defaultProvider:'provider_b',
    providers:{...opts.providers,provider_b:{...opts.providers.provider_b,enabled:false}}}), /defaultProvider/);
  assert.throws(() => createBridgeServer({...opts,allowedWorkspaceRoots:'wrong'}), /allowedWorkspaceRoots/);
  const {tool} = await setup(t);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'empty-roots-'));
  t.after(()=>fs.rmdirSync(dir));
  const send=(args)=>tool('local','bridge_dispatch',{prompt:'fixture',...args});
  assert.ok((await send({workspace:dir})).denied);
  assert.ok((await send({})).task_id);
});

test('webhook DNS must supply a usable pinned address', async () => {
  for(const records of [[], [{address:'invalid'}], [null]]) {
    await assert.rejects(assertPublicCallbackResolution('https://hooks.example.com/',{lookupFn:async()=>records}), /address/);
  }
  const records=await assertPublicCallbackResolution('https://hooks.example.com/',{
    lookupFn:async()=>[{address:'203.0.113.5',family:4}]
  });
  assert.deepEqual(records,[{address:'203.0.113.5',family:4}]);
});

test('webhook budgets cover DNS and bound challenge bytes, errors do not persist response text', async t => {
  const secret='whsec_'+randomBytes(32).toString('base64');
  const slow=await deliverWebhookEvent({subscription:{id:'s',secret,callbackUrl:'https://hooks.example.com/'},
    eventName:'test',data:{},timeoutMs:25,maxRetries:1,lookupFn:async()=>{
      await new Promise(r=>setTimeout(r,100));
      throw Error('late DNS');
    }});
  assert.match(slow.error,/timeout/i);
  const server=http.createServer((req,res)=>{
    req.resume();
    if(req.url==='/limit')res.end('x'.repeat(80000));
    else {res.writeHead(400);res.end('private-response-data');}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  await assert.rejects(verifyWebhookChallenge({callbackUrl:base+'/limit',subscriptionId:'s',secret,allowLocalWebhook:true}),/limit|large/i);
  const failed=await deliverWebhookEvent({subscription:{id:'s',secret,callbackUrl:base+'/err'},
    eventName:'test',data:{},allowLocalWebhook:true,maxRetries:1});
  assert.equal(failed.httpStatus,400);
  assert.doesNotMatch(failed.error,/private-response-data/);
});

test('IP budgets bound memory and evict expired keys without forgetting a live ban', async t => {
  const {bridge} = await setup(t);
  const g=bridge.guard;
  g.cfg.maxTrackedIps=2;
  g.cfg.authFailThreshold=1;
  const p='provider_a';
  const visit=addr=>g.checkPreAuth({socket:{remoteAddress:'127.0.0.1'},headers:{host,'cf-connecting-ip':addr}});
  g.recordAuthFailure(ip[p]);
  assert.equal(visit(ip[p]).allowed,false);
  const second='198.51.100.15';
  assert.equal(visit(second).allowed,true);
  assert.equal(visit('198.51.100.16').allowed,true);
  assert.equal(visit('198.51.100.17').allowed,false);
  g.rateBuckets.set(second,[Date.now()-70000]);
  g.sweep(Date.now());
  assert.equal(visit('198.51.100.17').allowed,true);
  assert.equal(visit(ip[p]).allowed,false);
  g.sweep(Date.now()+86400000);
  assert.equal(g.authFailures.size+g.rateBuckets.size,0);
});

test('a duplicate wake cannot acquire another worker claim or its pending notes', async t => {
  const {tool}=await setup(t);
  const p='provider_a';
  const {task_id}=await tool('local','bridge_dispatch',{provider:p,prompt:'single worker'});
  const claim_id=key();
  const read=(args={})=>tool(p,'get_local_task',{task_id,...args});
  const first=await read({claim_id});
  assert.ok(first.submit_token);
  await tool('local','bridge_steer',{task_id,message:'note'});
  for(const args of [{},{claim_id:key()},{submit_token:key()}]){
    const rejected=await read(args);
    assert.ok(rejected.denied && !rejected.task_control && !rejected.submit_token);
  }
  assert.equal((await read({claim_id})).submit_token,first.submit_token);
  assert.ok((await read({submit_token:first.submit_token})).task_control);
  assert.ok((await tool('local','bridge_redeliver',{task_id})).denied);
});

test('only top-level local dispatch schemas expose the caller grant', async t => {
  const {remote,localCall}=await setup(t);
  const request={...ping,method:'tools/list'};
  const {tools}=(await localCall(request)).rpc.result;
  for(const action of ['dispatch','followup','dispatch_group']){
    const {properties}=tools.find(x=>x.name==='bridge_'+action).inputSchema;
    assert.deepEqual(properties.caller_mode.enum,['readonly','write','full']);
    if(action==='dispatch_group') assert.ok(!properties.tasks.items.properties.caller_mode);
  }
  const workers=(await remote('provider_a',request)).rpc.result.tools;
  assert.ok(workers.every(t=>!t.inputSchema?.properties?.caller_mode));
});
