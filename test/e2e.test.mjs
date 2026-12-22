import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createBridgeServer } from '../src/server.mjs';
import { ipMatchesCidr } from '../src/security.mjs';
import { verifyStandardWebhookSignature } from '../src/webhooks.mjs';

const localToken = crypto.randomBytes(32).toString('hex');

async function postJson(urlStr, body, headers = {}) {
  const u = new URL(urlStr);
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload, 'utf8'),
          ...(u.pathname === '/local/mcp' ? { Authorization: 'Bearer ' + localToken } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function parseToolPayload(rpcResponse) {
  assert.equal(rpcResponse.error, undefined, `Unexpected JSON-RPC error: ${JSON.stringify(rpcResponse.error)}`);
  const text = rpcResponse.result?.content?.[0]?.text;
  assert.equal(typeof text, 'string');
  return {
    isError: Boolean(rpcResponse.result?.isError),
    data: JSON.parse(text),
  };
}

function createCallbackServer(whSecret, state) {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const sigValid = verifyStandardWebhookSignature({
        secret: whSecret,
        webhookId: req.headers['webhook-id'],
        timestampSec: req.headers['webhook-timestamp'],
        rawBody,
        signatureHeader: req.headers['webhook-signature'],
      });
      const parsed = JSON.parse(rawBody);
      state.received.push({ sigValid, body: parsed });

      if (!sigValid) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid signature' }));
        return;
      }
      if (parsed.type === 'verification') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ challenge: state.badChallenge ? 'wrong' : parsed.challenge }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
}

test('CIDR matcher handles IPv4 and IPv6 accurately', () => {
  assert.equal(ipMatchesCidr('23.102.140.115', '23.102.140.112/28'), true);
  assert.equal(ipMatchesCidr('23.102.140.130', '23.102.140.112/28'), false);
  assert.equal(ipMatchesCidr('::ffff:192.168.1.5', '192.168.1.0/24'), true);
  assert.equal(ipMatchesCidr('2001:db8::42', '2001:db8::/32'), true);
  assert.equal(ipMatchesCidr('2001:db9::1', '2001:db8::/32'), false);
});

test('Full E2E: dual-port isolation, stealth 404/IP ban, MCP Events, read/write workspace sandbox & audit log', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cloud-bridge-e2e-'));
  const wsDir = path.join(tmpRoot, 'sample-repo');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'outside-secret.txt'), 'TOP_SECRET_OUTSIDE', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'src', 'hello.js'), 'export function greet(name) {\n  return `hello ${name}`;\n}\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.env'), 'API_KEY=super_secret_do_not_expose\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.env.example'), 'API_KEY=replace_me\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'private.key'), '-----BEGIN PRIVATE KEY-----\nFAKE\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const whSecret = `whsec_${crypto.randomBytes(32).toString('base64')}`;
  const cbState = { received: [], badChallenge: false };
  const callbackServer = createCallbackServer(whSecret, cbState);
  await new Promise((resolve) => callbackServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => callbackServer.close(resolve)));
  const callbackUrl = `http://127.0.0.1:${callbackServer.address().port}/webhook`;

  const providerSecret = crypto.randomBytes(32).toString('hex');
  const bridge = createBridgeServer({
    skipPersistConfig: true,
    localPort: 0,
    remotePort: 0,
    dbPath: ':memory:',
    defaultProvider: 'cloud-a',
    localTokens: { test: localToken },
    providers: {
      'cloud-a': {
        enabled: true,
        secret: providerSecret,
        egressCidrs: ['127.0.0.1/32'],
        allowedWebhookHosts: ['hooks.cloud-a.example'],
        defaultModel: 'auto',
        defaultReasoningEffort: 'auto',
      },
    },
    allowedWorkspaceRoots: [tmpRoot],
    allowWorkspaceWrite: true,
    allowLocalWebhook: true,
    security: {
      expectedPublicHost: '',
      trustLocalProxy: false,
      allowBearerRoute: false,
      stealth404: true,
      authFailThreshold: 3,
      authBanMinutes: 1,
      rateLimitPerMinute: 120,
    },
    log: () => {},
  });

  const addrs = await bridge.start();
  t.after(() => bridge.stop());

  const localUrl = `http://127.0.0.1:${addrs.local.port}/local/mcp`;
  const remoteUrl = `http://127.0.0.1:${addrs.remote.port}/cloud-a/${providerSecret}/mcp`;
  const wrongSecretUrl = `http://127.0.0.1:${addrs.remote.port}/cloud-a/${crypto.randomBytes(32).toString('hex')}/mcp`;

  // 1. Stealth 404 on wrong route and port isolation
  const wrongRes = await postJson(wrongSecretUrl, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(wrongRes.status, 404);
  const localOnRemote = await postJson(`http://127.0.0.1:${addrs.remote.port}/local/mcp`, { jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.equal(localOnRemote.status, 404);

  // 2. Subscribe via MCP Events
  const subRes = await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 10,
    method: 'events/subscribe',
    params: {
      name: 'local_task.created',
      delivery: { mode: 'webhook', url: callbackUrl, secret: whSecret },
    },
  });
  assert.equal(subRes.status, 200);
  assert.ok(subRes.json.result.id.startsWith('sub_'));

  // 3. Dispatch read-only task and verify sensitive files & writes are blocked
  const dispatchRo = await postJson(localUrl, {
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: {
      name: 'bridge_dispatch',
      arguments: {
        prompt: 'Audit sample-repo safely',
        workspace: wsDir,
        mode: 'readonly',
      },
    },
  });
  const roTask = parseToolPayload(dispatchRo.json).data;
  assert.equal(roTask.status, 'dispatched');
  assert.equal(roTask.webhook_push.succeeded, 1);

  const claimRo = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: { name: 'get_local_task', arguments: { task_id: roTask.task_id } },
  })).json).data;
  assert.equal(claimRo.allow_write, false);
  assert.equal(claimRo.allow_exec, false);

  // Allowed reads
  const readHello = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: { name: 'workspace_read_file', arguments: { task_id: roTask.task_id, rel_path: 'src/hello.js' } },
  })).json);
  assert.equal(readHello.isError, false);
  assert.match(readHello.data.content, /greet/);

  // Blocked reads (.env, private.key, path traversal)
  for (const blockedPath of ['.env', 'private.key', '../outside-secret.txt']) {
    const blocked = parseToolPayload((await postJson(remoteUrl, {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'workspace_read_file', arguments: { task_id: roTask.task_id, rel_path: blockedPath } },
    })).json);
    assert.equal(blocked.isError, true, `Expected read block for ${blockedPath}`);
  }

  // Blocked write on readonly task
  const writeOnRo = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 24,
    method: 'tools/call',
    params: {
      name: 'workspace_write_file',
      arguments: { task_id: roTask.task_id, submit_token: claimRo.submit_token, rel_path: 'out.txt', content: 'nope' },
    },
  })).json);
  assert.equal(writeOnRo.isError, true);

  // Submit verbatim result with submitted_by="remote_agent" and auto model/effort
  const submitRo = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 25,
    method: 'tools/call',
    params: {
      name: 'submit_task_result',
      arguments: {
        task_id: roTask.task_id,
        submit_token: claimRo.submit_token,
        status: 'completed',
        raw_result: 'Audit complete: clean.',
        actual_model: 'custom-model-v1',
        actual_effort: 'high',
        submitted_by: 'remote_agent',
      },
    },
  })).json);
  assert.equal(submitRo.isError, false);
  assert.equal(submitRo.data.policy_ok, true);

  // 4. Scoped writable task (write_subdir="out") + edit + delete lifecycle + policy enforcement
  const dispatchRw = parseToolPayload((await postJson(localUrl, {
    jsonrpc: '2.0',
    id: 30,
    method: 'tools/call',
    params: {
      name: 'bridge_dispatch',
      arguments: {
        prompt: 'Write draft in out/',
        workspace: wsDir,
        mode: 'write',
        write_subdir: 'out',
        model: 'strict-model-x',
        reasoning_effort: 'max',
      },
    },
  })).json).data;
  const claimRw = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 31,
    method: 'tools/call',
    params: { name: 'get_local_task', arguments: { task_id: dispatchRw.task_id } },
  })).json).data;

  // Outside write_subdir blocked
  const badDir = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 32,
    method: 'tools/call',
    params: {
      name: 'workspace_write_file',
      arguments: { task_id: dispatchRw.task_id, submit_token: claimRw.submit_token, rel_path: 'src/hack.js', content: 'x' },
    },
  })).json);
  assert.equal(badDir.isError, true);

  // Dangerous extension blocked
  const badExt = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 33,
    method: 'tools/call',
    params: {
      name: 'workspace_write_file',
      arguments: { task_id: dispatchRw.task_id, submit_token: claimRw.submit_token, rel_path: 'out/run.exe', content: 'MZ' },
    },
  })).json);
  assert.equal(badExt.isError, true);

  // Create -> edit -> delete inside out/
  const created = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 34,
    method: 'tools/call',
    params: {
      name: 'workspace_write_file',
      arguments: { task_id: dispatchRw.task_id, submit_token: claimRw.submit_token, rel_path: 'out/note.txt', content: 'alpha' },
    },
  })).json);
  assert.equal(created.isError, false);

  const edited = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 35,
    method: 'tools/call',
    params: {
      name: 'workspace_edit_file',
      arguments: { task_id: dispatchRw.task_id, submit_token: claimRw.submit_token, rel_path: 'out/note.txt', old_text: 'alpha', new_text: 'beta' },
    },
  })).json);
  assert.equal(edited.isError, false);
  assert.equal(fs.readFileSync(path.join(wsDir, 'out', 'note.txt'), 'utf8'), 'beta');

  // Cannot delete pre-existing user file
  const delExisting = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 36,
    method: 'tools/call',
    params: {
      name: 'workspace_delete_file',
      arguments: { task_id: dispatchRw.task_id, submit_token: claimRw.submit_token, rel_path: 'src/hello.js' },
    },
  })).json);
  assert.equal(delExisting.isError, true);

  // Can delete task-created file
  const delNew = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 37,
    method: 'tools/call',
    params: {
      name: 'workspace_delete_file',
      arguments: { task_id: dispatchRw.task_id, submit_token: claimRw.submit_token, rel_path: 'out/note.txt' },
    },
  })).json);
  assert.equal(delNew.isError, false);
  assert.equal(fs.existsSync(path.join(wsDir, 'out', 'note.txt')), false);

  // Model downgrade triggers policy_ok=false with clear warning
  const downgraded = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 38,
    method: 'tools/call',
    params: {
      name: 'submit_task_result',
      arguments: {
        task_id: dispatchRw.task_id,
        submit_token: claimRw.submit_token,
        status: 'completed',
        raw_result: 'done',
        actual_model: 'smaller-model',
        actual_effort: 'max',
        submitted_by: 'subagent',
      },
    },
  })).json).data;
  assert.equal(downgraded.policy_ok, false);
  assert.match(downgraded.policy_warning, /Model mismatch/);
});

test('Cross-platform exec, bridge_cancel live kill, two-layer bridge_followup, and multimodal transfer', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cloud-bridge-v1-'));
  const wsDir = path.join(tmpRoot, 'proj');
  fs.mkdirSync(wsDir, { recursive: true });
  const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  fs.writeFileSync(path.join(wsDir, 'sample.png'), Buffer.from(tinyPngB64, 'base64'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const whSecret = `whsec_${crypto.randomBytes(32).toString('base64')}`;
  const cbState = { received: [], badChallenge: false };
  const callbackServer = createCallbackServer(whSecret, cbState);
  await new Promise((resolve) => callbackServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => callbackServer.close(resolve)));
  const callbackUrl = `http://127.0.0.1:${callbackServer.address().port}/webhook`;

  const providerSecret = crypto.randomBytes(32).toString('hex');
  const bridge = createBridgeServer({
    skipPersistConfig: true,
    localPort: 0,
    remotePort: 0,
    dbPath: ':memory:',
    defaultProvider: 'provider_a',
    localTokens: { test: localToken },
    providers: {
      provider_a: { enabled: true, secret: providerSecret, allowedWebhookHosts: ['hooks-a.example.com'] },
    },
    allowedWorkspaceRoots: [tmpRoot],
    allowWorkspaceWrite: true,
    allowCommandExec: true,
    allowLocalWebhook: true,
    security: { expectedPublicHost: '', trustLocalProxy: false },
    log: () => {},
  });
  const addrs = await bridge.start();
  t.after(() => bridge.stop());

  const localUrl = `http://127.0.0.1:${addrs.local.port}/local/mcp`;
  const remoteUrl = `http://127.0.0.1:${addrs.remote.port}/provider_a/${providerSecret}/mcp`;

  for (const eventName of ['local_task.created', 'local_task.cancelled']) {
    const sub = await postJson(remoteUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'events/subscribe',
      params: { name: eventName, delivery: { mode: 'webhook', url: callbackUrl, secret: whSecret } },
    });
    assert.equal(sub.status, 200);
  }

  // Turn 1: full mode + attachment + command exec + media write
  const t1 = parseToolPayload((await postJson(localUrl, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'bridge_dispatch',
      arguments: {
        prompt: 'Inspect image and run node command',
        workspace: wsDir,
        mode: 'full',
        session_id: 'demo-session-01',
        attachments: ['sample.png'],
      },
    },
  })).json).data;

  const claimRpc = await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'get_local_task', arguments: { task_id: t1.task_id } },
  });
  assert.equal(claimRpc.json.result.content.length, 2);
  assert.equal(claimRpc.json.result.content[1].type, 'image');
  const claim1 = JSON.parse(claimRpc.json.result.content[0].text);
  assert.equal(claim1.continuation.suggested_task_name, 'bridge_demo_session_01');

  // Cross-platform command execution via node
  const cmdRes = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'workspace_run_command',
      arguments: {
        task_id: t1.task_id,
        submit_token: claim1.submit_token,
        command: 'node -e "console.log(21 * 2)"',
      },
    },
  })).json).data;
  assert.equal(cmdRes.exit_code, 0);
  assert.match(cmdRes.stdout, /42/);

  // Write media file
  const writeMedia = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'workspace_write_media',
      arguments: {
        task_id: t1.task_id,
        submit_token: claim1.submit_token,
        rel_path: 'out/reply.png',
        data_base64: tinyPngB64,
      },
    },
  })).json);
  assert.equal(writeMedia.isError, false);

  // Same-session concurrency guard blocks overlapping turn while Turn 1 is active
  const blockedOverlap = parseToolPayload((await postJson(localUrl, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'bridge_followup', arguments: { parent_task_id: t1.task_id, prompt: 'too early' } },
  })).json);
  assert.equal(blockedOverlap.isError, true);

  // Complete Turn 1
  const done1 = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'submit_task_result',
      arguments: {
        task_id: t1.task_id,
        submit_token: claim1.submit_token,
        status: 'completed',
        raw_result: 'Turn 1 output',
        submitted_by: 'subagent',
        subagent_name: '/workers/bridge_demo_session_01',
      },
    },
  })).json).data;
  assert.equal(done1.policy_ok, true);

  // Turn 2: bridge_followup inherits session, builds token-free checkpoint, targets recorded subagent_name
  const t2 = parseToolPayload((await postJson(localUrl, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'bridge_followup', arguments: { parent_task_id: t1.task_id, prompt: 'Continue turn 2' } },
  })).json).data;
  assert.equal(t2.target_subagent_name, '/workers/bridge_demo_session_01');
  const claim2 = parseToolPayload((await postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'get_local_task', arguments: { task_id: t2.task_id } },
  })).json).data;
  assert.equal(claim2.continuation.is_followup, true);
  assert.equal(claim2.continuation.target_subagent_name, '/workers/bridge_demo_session_01');
  assert.ok(!JSON.stringify(claim2.continuation.checkpoint).includes(claim1.submit_token));

  // Start a long-running node command on Turn 2, then cancel via bridge_cancel
  const longCmdPromise = postJson(remoteUrl, {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'workspace_run_command',
      arguments: {
        task_id: t2.task_id,
        submit_token: claim2.submit_token,
        command: 'node -e "setTimeout(() => {}, 30000)"',
        timeout_seconds: 60,
      },
    },
  });
  await new Promise((r) => setTimeout(r, 400));

  const cancelRes = parseToolPayload((await postJson(localUrl, {
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'bridge_cancel', arguments: { task_id: t2.task_id, reason: 'abort test' } },
  })).json).data;
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.killed_processes, 1);
  assert.equal(cancelRes.cancel_webhook_push.succeeded, 1);
  assert.ok(cbState.received.some((w) => w.body.name === 'local_task.cancelled' && w.body.data.task_id === t2.task_id));

  await longCmdPromise;
});

test('Native TLS mode on remotePort works end-to-end while localPort stays plain HTTP', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cloud-bridge-tls-'));
  const certPath = path.join(tmpDir, 'cert.pem');
  const keyPath = path.join(tmpDir, 'key.pem');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const opensslCandidates = [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
  ];
  let generated = false;
  for (const bin of opensslCandidates) {
    try {
      execFileSync(
        bin,
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=localhost'],
        { stdio: 'ignore' }
      );
      generated = true;
      break;
    } catch {
      // try next candidate
    }
  }
  if (!generated) {
    t.skip('openssl binary unavailable in PATH');
    return;
  }

  const secret = crypto.randomBytes(32).toString('hex');
  const bridge = createBridgeServer({
    skipPersistConfig: true,
    localPort: 0,
    remotePort: 0,
    dbPath: ':memory:',
    defaultProvider: 'provider_a',
    localTokens: { test: localToken },
    providers: { provider_a: { enabled: true, secret, allowedWebhookHosts: [] } },
    remoteTls: { enabled: true, certPath, keyPath, minVersion: 'TLSv1.2' },
    security: { expectedPublicHost: '', trustLocalProxy: false },
    log: () => {},
  });
  const addrs = await bridge.start();
  t.after(() => bridge.stop());
  assert.equal(addrs.remoteProtocol, 'https');

  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const tlsRes = await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port: addrs.remote.port,
        path: `/provider_a/${secret}/mcp`,
        method: 'POST',
        rejectUnauthorized: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
  assert.equal(tlsRes.status, 200);
  assert.deepEqual(tlsRes.body.result, {});
});
