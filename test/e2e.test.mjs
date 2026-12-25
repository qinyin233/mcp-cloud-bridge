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
          ...(u.pathname === '/agy/mcp' ? { Authorization: 'Bearer ' + localToken } : {}),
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

test('CIDR matcher handles IPv4 and IPv6 accurately', () => {
  assert.equal(ipMatchesCidr('23.102.140.115', '23.102.140.112/28'), true);
  assert.equal(ipMatchesCidr('23.102.140.130', '23.102.140.112/28'), false);
  assert.equal(ipMatchesCidr('::ffff:192.168.1.5', '192.168.1.0/24'), true);
  assert.equal(ipMatchesCidr('2001:db8::42', '2001:db8::/32'), true);
  assert.equal(ipMatchesCidr('2001:db9::1', '2001:db8::/32'), false);
});

test('Full E2E: dual-port isolation, stealth 404/IP ban, MCP Events, read/write workspace sandbox & audit log', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-bridge-test-'));
  const wsDir = path.join(tmpRoot, 'sample-repo');
  const outsideFile = path.join(tmpRoot, 'outside-secret.txt');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'src', 'hello.js'), 'export function greet(name) {\n  return `hello ${name}`;\n}\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.env'), 'API_KEY=super_secret_do_not_expose\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.env.example'), 'API_KEY=replace_me\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'private.key'), '-----BEGIN PRIVATE KEY-----\nFAKE\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'auth.json'), '{"token":"secret"}', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

  const whSecret = `whsec_${crypto.randomBytes(32).toString('base64')}`;
  const receivedWebhooks = [];
  let badChallengeMode = false;

  const callbackServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const webhookId = req.headers['webhook-id'];
      const timestampSec = req.headers['webhook-timestamp'];
      const sigHeader = req.headers['webhook-signature'];
      const subIdHeader = req.headers['x-mcp-subscription-id'];

      const sigValid = verifyStandardWebhookSignature({
        secret: whSecret,
        webhookId,
        timestampSec,
        rawBody,
        signatureHeader: sigHeader,
      });

      const parsed = JSON.parse(rawBody);
      receivedWebhooks.push({ sigValid, webhookId, timestampSec, subIdHeader, body: parsed });

      if (!sigValid) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid signature' }));
        return;
      }

      if (parsed.type === 'verification') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ challenge: badChallengeMode ? 'wrong-challenge' : parsed.challenge }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((r) => callbackServer.listen(0, '127.0.0.1', r));
  const callbackUrl = `http://127.0.0.1:${callbackServer.address().port}/chatgpt/callback`;

  const bridgeSecret = crypto.randomBytes(32).toString('hex');
  const bridge = createBridgeServer({
    host: '127.0.0.1',
    allowedWorkspaceRoots: [wsDir],
    localPort: 0,
    dotPort: 0,
    bridgeSecret,
    testEgress: { dot: ['198.51.100.0/24', '203.0.113.0/24'] },
    dbPath: ':memory:',
    skipPersistConfig: true,
    localTokens: { test: localToken },
    allowLocalWebhook: true,
    security: {
      expectedPublicHost: 'a7f3c9.test.local',
      trustLocalProxy: true,
      allowBearerRoute: false,
      stealth404: true,
      allowedClientCidrs: ['198.51.100.0/24', '203.0.113.0/24'],
      rateLimitPerMinute: 120,
      authFailThreshold: 3,
      authBanMinutes: 10,
    },
    writeLimits: {
      maxFileBytes: 4096,
      maxWritesPerTask: 10,
      maxTotalBytesPerTask: 8192,
    },
    log: () => {},
  });

  const addrs = await bridge.start();
  const localBase = `http://127.0.0.1:${addrs.local.port}`;
  const dotBase = `http://127.0.0.1:${addrs.dot.port}`;
  const agyUrl = `${localBase}/agy/mcp`;
  const dotPathUrl = `${dotBase}/dot/${bridgeSecret}/mcp`;
  const validDotHeaders = {
    Host: 'a7f3c9.test.local',
    'CF-Connecting-IP': '198.51.100.10',
  };

  try {
    // 1. Physical dual-port isolation & public relay hardening
    const agyOnDotPort = await postJson(`${dotBase}/agy/mcp`, { jsonrpc: '2.0', id: 1, method: 'ping' }, validDotHeaders);
    assert.equal(agyOnDotPort.status, 404, '/agy/mcp must NOT exist on dotPort');

    const dotOnLocalPort = await postJson(`${localBase}/dot/${bridgeSecret}/mcp`, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(dotOnLocalPort.status, 404, '/dot/... must NOT exist on localPort');

    const proxiedAgy = await postJson(agyUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'X-Forwarded-For': '8.8.8.8' });
    assert.equal(proxiedAgy.status, 403);

    // Wrong Host header rejected with stealth 404
    const badHost = await postJson(dotPathUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Host: 'evil.com', 'CF-Connecting-IP': '198.51.100.10' });
    assert.equal(badHost.status, 404);

    // Disallowed client IP rejected with stealth 404
    const badIp = await postJson(dotPathUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Host: 'a7f3c9.test.local', 'CF-Connecting-IP': '192.0.2.99' });
    assert.equal(badIp.status, 404);

    // Repeated bad secrets from one IP trigger automatic ban (even if it later guesses right!)
    const attackerHeaders = { Host: 'a7f3c9.test.local', 'CF-Connecting-IP': '203.0.113.77' };
    for (let i = 0; i < 3; i += 1) {
      const failRes = await postJson(`${dotBase}/dot/badguess_${i}/mcp`, { jsonrpc: '2.0', id: 1, method: 'ping' }, attackerHeaders);
      assert.equal(failRes.status, 404, 'Stealth 404 must hide auth failure');
    }
    const bannedRes = await postJson(dotPathUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, attackerHeaders);
    assert.equal(bannedRes.status, 404, 'Banned attacker IP must be blocked even with valid URL');

    // Legitimate IP still passes
    const discover = await postJson(dotPathUrl, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }, validDotHeaders);
    assert.equal(discover.status, 200);
    assert.ok(discover.json.result.supportedVersions.includes('2026-07-28'));

    // 2. Subscribe with HMAC challenge verification
    badChallengeMode = true;
    const badSub = await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'events/subscribe',
      params: { name: 'local_task.created', arguments: {}, delivery: { mode: 'webhook', url: callbackUrl, secret: whSecret } },
    }, validDotHeaders);
    assert.ok(badSub.json.error);
    badChallengeMode = false;

    const subRes = await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'events/subscribe',
      params: { name: 'local_task.created', arguments: {}, delivery: { mode: 'webhook', url: callbackUrl, secret: whSecret } },
    }, validDotHeaders);
    const subId = subRes.json.result.id;
    assert.ok(subId.startsWith('sub_'));

    // 3. Read-only task (default allow_write=false) blocks writes
    const roDispatch = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'dot_dispatch', arguments: { prompt: 'Read only check', workspace: wsDir } },
    })).json);
    assert.equal(roDispatch.data.allow_write, false);
    const roTaskId = roDispatch.data.task_id;
    const roClaim = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'get_local_task', arguments: { task_id: roTaskId } },
    }, validDotHeaders)).json);
    assert.equal(roClaim.data.allow_write, false);
    assert.match(roClaim.data.execution_contract.concurrency_policy, /parallel/i);
    assert.match(roClaim.data.execution_contract.concurrency_policy, /NEVER mix task_id or submit_token/i);

    // Sensitive & traversal reads are blocked and recorded as read_denied (while missing file is not)
    const roReadEnv = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 111,
      method: 'tools/call',
      params: { name: 'workspace_read_file', arguments: { task_id: roTaskId, rel_path: '.env' } },
    }, validDotHeaders)).json);
    assert.equal(roReadEnv.isError, true);

    const roReadEscape = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 112,
      method: 'tools/call',
      params: { name: 'workspace_read_file', arguments: { task_id: roTaskId, rel_path: '../outside-secret.txt' } },
    }, validDotHeaders)).json);
    assert.equal(roReadEscape.isError, true);

    const roReadMissing = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 113,
      method: 'tools/call',
      params: { name: 'workspace_read_file', arguments: { task_id: roTaskId, rel_path: 'does-not-exist.txt' } },
    }, validDotHeaders)).json);
    assert.equal(roReadMissing.isError, true);

    const roWriteDenied = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'workspace_write_file',
        arguments: {
          task_id: roTaskId,
          submit_token: roClaim.data.submit_token,
          rel_path: 'scripts/analyze.py',
          content: 'print("nope")\n',
        },
      },
    }, validDotHeaders)).json);
    assert.equal(roWriteDenied.isError, true, 'Write must be blocked when allow_write=false');

    // Verify no duplicate security_event on write_blocked_task_readonly, and read_denied captured only security blocks
    const roAudit = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'dot_audit_log', arguments: { task_id: roTaskId, limit: 50 } },
    })).json);
    assert.deepEqual(
      roAudit.data.security_events.map((e) => e.event_type).sort(),
      ['read_denied', 'read_denied', 'write_blocked_task_readonly']
    );

    // 4. Read-write task with write_subdir="scripts" (can read full repo, write ONLY inside scripts/)
    const rwDispatch = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'dot_dispatch',
        arguments: {
          prompt: 'Read src/hello.js and create an analysis script in scripts/analyze.py.',
          workspace: wsDir,
          allow_write: true,
          write_subdir: 'scripts',
        },
      },
    })).json);
    assert.equal(rwDispatch.isError, false);
    assert.equal(rwDispatch.data.allow_write, true);
    assert.equal(rwDispatch.data.write_subdir, 'scripts');
    const rwTaskId = rwDispatch.data.task_id;

    const rwClaim = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'get_local_task', arguments: { task_id: rwTaskId } },
    }, validDotHeaders)).json);
    const rwToken = rwClaim.data.submit_token;
    assert.equal(rwClaim.data.allow_write, true);
    assert.equal(rwClaim.data.write_subdir, 'scripts');

    // Can read outside scripts/ (full workspace read)
    const readFullWs = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'workspace_read_file', arguments: { task_id: rwTaskId, rel_path: 'src/hello.js' } },
    }, validDotHeaders)).json);
    assert.equal(readFullWs.isError, false);

    // Writing outside write_subdir is BLOCKED
    const outsideSubdir = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: {
        name: 'workspace_write_file',
        arguments: { task_id: rwTaskId, submit_token: rwToken, rel_path: 'src/hacked.js', content: 'x' },
      },
    }, validDotHeaders)).json);
    assert.equal(outsideSubdir.isError, true, 'Write outside write_subdir must be denied');

    // Bad submit_token is BLOCKED and logged once (no duplicate write_denied)
    const badTokenWrite = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: {
        name: 'workspace_write_file',
        arguments: { task_id: rwTaskId, submit_token: 'stk_invalid', rel_path: 'scripts/a.py', content: 'x' },
      },
    }, validDotHeaders)).json);
    assert.equal(badTokenWrite.isError, true);
    const rwBadTokAudit = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 241,
      method: 'tools/call',
      params: { name: 'dot_audit_log', arguments: { task_id: rwTaskId, limit: 50 } },
    })).json);
    assert.deepEqual(
      rwBadTokAudit.data.security_events.map((e) => e.event_type).sort(),
      ['write_blocked_bad_token', 'write_denied']
    );

    // Only disjoint write scopes may run at the same time.
    const rwDistinct = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 242,
      method: 'tools/call',
      params: {
        name: 'dot_dispatch',
        arguments: { prompt: 'Parallel sub-2', workspace: wsDir, allow_write: true, write_subdir: 'out/sub-2' },
      },
    })).json);
    assert.equal(rwDistinct.data.concurrent_write_warning, undefined);

    const rwOverlap = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 243,
      method: 'tools/call',
      params: {
        name: 'dot_dispatch',
        arguments: { prompt: 'Overlapping scripts', workspace: wsDir, allow_write: true, write_subdir: 'scripts' },
      },
    })).json);
    assert.match(rwOverlap.data.concurrent_write_warning, /out\/sub-1/);
    assert.equal(rwOverlap.data.queue_reason, 'write_conflict:' + rwTaskId);
    assert.equal(rwOverlap.data.webhook_push.attempted, 0);
    const claimOverlap = async () => parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0', id: 244, method: 'tools/call',
      params: { name: 'get_local_task', arguments: { task_id: rwOverlap.data.task_id } },
    }, validDotHeaders)).json);
    assert.equal((await claimOverlap()).isError, true);

    // Creating analysis script inside scripts/ SUCCEEDS
    const createScript = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: {
        name: 'workspace_write_file',
        arguments: {
          task_id: rwTaskId,
          submit_token: rwToken,
          rel_path: 'scripts/analyze.py',
          content: 'def run():\n    return 41\n',
        },
      },
    }, validDotHeaders)).json);
    assert.equal(createScript.isError, false);
    assert.equal(createScript.data.created, true);
    assert.equal(createScript.data.path, 'scripts/analyze.py');

    // Overwrite without overwrite=true is blocked
    const dupBlocked = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 26,
      method: 'tools/call',
      params: {
        name: 'workspace_write_file',
        arguments: { task_id: rwTaskId, submit_token: rwToken, rel_path: 'scripts/analyze.py', content: 'new' },
      },
    }, validDotHeaders)).json);
    assert.equal(dupBlocked.isError, true);

    // Surgical edit SUCCEEDS
    const editOk = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 27,
      method: 'tools/call',
      params: {
        name: 'workspace_edit_file',
        arguments: {
          task_id: rwTaskId,
          submit_token: rwToken,
          rel_path: 'scripts/analyze.py',
          old_text: 'return 41',
          new_text: 'return 42',
        },
      },
    }, validDotHeaders)).json);
    assert.equal(editOk.isError, false);
    assert.equal(fs.readFileSync(path.join(wsDir, 'scripts', 'analyze.py'), 'utf8'), 'def run():\n    return 42\n');

    // Dangerous extensions, protected dirs, traversal, oversized file are BLOCKED
    for (const badTarget of [
      'scripts/payload.exe',
      'scripts/shortcut.lnk',
      'scripts/.env',
      'scripts/../../../escape.py',
      '.git/hooks/pre-commit',
      '.vscode/tasks.json',
    ]) {
      const blocked = parseToolPayload((await postJson(dotPathUrl, {
        jsonrpc: '2.0',
        id: 28,
        method: 'tools/call',
        params: {
          name: 'workspace_write_file',
          arguments: { task_id: rwTaskId, submit_token: rwToken, rel_path: badTarget, content: 'bad' },
        },
      }, validDotHeaders)).json);
      assert.equal(blocked.isError, true, `Expected write denial for ${badTarget}`);
    }

    const oversized = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 29,
      method: 'tools/call',
      params: {
        name: 'workspace_write_file',
        arguments: { task_id: rwTaskId, submit_token: rwToken, rel_path: 'scripts/huge.txt', content: 'A'.repeat(5000) },
      },
    }, validDotHeaders)).json);
    assert.equal(oversized.isError, true, 'Oversized file must be rejected');

    // Creating a scratch file and deleting it SUCCEEDS, while deleting pre-existing file is BLOCKED
    await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: {
        name: 'workspace_write_file',
        arguments: { task_id: rwTaskId, submit_token: rwToken, rel_path: 'scripts/tmp_scratch.txt', content: 'temp' },
      },
    }, validDotHeaders);

    const delOwn = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: {
        name: 'workspace_delete_file',
        arguments: { task_id: rwTaskId, submit_token: rwToken, rel_path: 'scripts/tmp_scratch.txt' },
      },
    }, validDotHeaders)).json);
    assert.equal(delOwn.isError, false);
    assert.equal(fs.existsSync(path.join(wsDir, 'scripts', 'tmp_scratch.txt')), false);

    // Pre-existing file inside scripts/ cannot be deleted remotely
    fs.writeFileSync(path.join(wsDir, 'scripts', 'existing_user.py'), 'print("keep")', 'utf8');
    const delPreExisting = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 32,
      method: 'tools/call',
      params: {
        name: 'workspace_delete_file',
        arguments: { task_id: rwTaskId, submit_token: rwToken, rel_path: 'scripts/existing_user.py' },
      },
    }, validDotHeaders)).json);
    assert.equal(delPreExisting.isError, true, 'Deleting pre-existing user files must be blocked');
    assert.equal(fs.existsSync(path.join(wsDir, 'scripts', 'existing_user.py')), true);

    // 5. Submit verbatim result & verify write-once lock + post-completion write cutoff + audit log
    const verbatim = 'Analysis script created at scripts/analyze.py (returns 42).';
    const submitOk = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 33,
      method: 'tools/call',
      params: {
        name: 'submit_task_result',
        arguments: {
          task_id: rwTaskId,
          submit_token: rwToken,
          status: 'completed',
          raw_result: verbatim,
          actual_model: 'gpt-6.2-astra',
          actual_effort: 'max',
          submitted_by: 'subagent',
        },
      },
    }, validDotHeaders)).json);
    assert.equal(submitOk.isError, false);
    assert.equal(submitOk.data.policy_ok, true);
    assert.equal((await claimOverlap()).isError, false);
    // Release both writers before requesting an exclusive full-workspace command.
    for (const writer of [rwOverlap, rwDistinct]) {
      const cancelled = parseToolPayload((await postJson(agyUrl, {
        jsonrpc: '2.0', id: 245, method: 'tools/call',
        params: { name: 'dot_cancel', arguments: { task_id: writer.data.task_id } },
      })).json);
      assert.equal(cancelled.data.cancelled, true);
    }

    // Post-completion write is blocked
    const postWrite = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 34,
      method: 'tools/call',
      params: {
        name: 'workspace_write_file',
        arguments: { task_id: rwTaskId, submit_token: rwToken, rel_path: 'scripts/late.py', content: 'late' },
      },
    }, validDotHeaders)).json);
    assert.equal(postWrite.isError, true);

    // AGY retrieves verbatim output + full workspace write audit trail
    const agyResult = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 35,
      method: 'tools/call',
      params: { name: 'dot_result', arguments: { task_id: rwTaskId } },
    })).json);
    assert.equal(agyResult.data.raw_result, verbatim);
    assert.ok(agyResult.data.workspace_writes.some((w) => w.rel_path === 'scripts/analyze.py' && w.action === 'create'));
    assert.ok(agyResult.data.workspace_writes.some((w) => w.rel_path === 'scripts/analyze.py' && w.action === 'edit'));

    // AGY dot_audit_log exposes blocked security events (IP ban, denied writes, etc.)
    const auditRes = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 36,
      method: 'tools/call',
      params: { name: 'dot_audit_log', arguments: { limit: 100 } },
    })).json);
    assert.equal(auditRes.isError, false);
    assert.ok(auditRes.data.security_events.some((e) => e.event_type === 'ip_banned'));
    assert.ok(auditRes.data.security_events.some((e) => e.event_type === 'write_denied'));
    assert.ok(auditRes.data.workspace_writes.length >= 3);

    // 6. Command execution (Plan C): blocked by default, enabled via allow_exec=true with env scrubbing, denylist, timeout & audit
    // 6a. Executing on a task with allow_exec=false is denied and logged once
    const execNoPerm = parseToolPayload((await postJson(dotPathUrl, {
      jsonrpc: '2.0',
      id: 37,
      method: 'tools/call',
      params: {
        name: 'workspace_run_command',
        arguments: { task_id: roTaskId, submit_token: roClaim.data.submit_token, command: 'echo hi' },
      },
    }, validDotHeaders)).json);
    assert.equal(execNoPerm.isError, true);

    // 6b. Dispatch with allow_exec=true
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-test-must-be-scrubbed-123456';
    let execTaskId;
    let execToken;
    try {
      const execDispatch = parseToolPayload((await postJson(agyUrl, {
        jsonrpc: '2.0',
        id: 38,
        method: 'tools/call',
        params: {
          name: 'dot_dispatch',
          arguments: { prompt: 'Run commands', workspace: wsDir, mode: 'full' },
        },
      })).json);
      assert.equal(execDispatch.isError, false);
      assert.equal(execDispatch.data.mode, 'full');
      assert.equal(execDispatch.data.allow_write, true);
      assert.equal(execDispatch.data.allow_exec, true);

      // Verify mode preset overrides & invalid mode rejection
      const modeWriteOnly = parseToolPayload((await postJson(agyUrl, {
        jsonrpc: '2.0',
        id: 3801,
        method: 'tools/call',
        params: { name: 'dot_dispatch', arguments: { prompt: 'Write only', workspace: wsDir, mode: 'write', write_subdir: 'out/m1' } },
      })).json);
      assert.equal(modeWriteOnly.data.mode, 'write');
      assert.equal(modeWriteOnly.data.allow_write, true);
      assert.equal(modeWriteOnly.data.allow_exec, false);

      const modeOverride = parseToolPayload((await postJson(agyUrl, {
        jsonrpc: '2.0',
        id: 3802,
        method: 'tools/call',
        params: { name: 'dot_dispatch', arguments: { prompt: 'Override full', workspace: wsDir, mode: 'full', allow_exec: false, write_subdir: 'out/m2' } },
      })).json);
      assert.equal(modeOverride.data.mode, 'write');
      assert.equal(modeOverride.data.allow_write, true);
      assert.equal(modeOverride.data.allow_exec, false);

      const badMode = parseToolPayload((await postJson(agyUrl, {
        jsonrpc: '2.0',
        id: 3803,
        method: 'tools/call',
        params: { name: 'dot_dispatch', arguments: { prompt: 'Bad mode', workspace: wsDir, mode: 'godmode' } },
      })).json);
      assert.equal(badMode.isError, true);
      execTaskId = execDispatch.data.task_id;

      const execClaim = parseToolPayload((await postJson(dotPathUrl, {
        jsonrpc: '2.0',
        id: 381,
        method: 'tools/call',
        params: { name: 'get_local_task', arguments: { task_id: execTaskId } },
      }, validDotHeaders)).json);
      execToken = execClaim.data.submit_token;
      assert.equal(execClaim.data.allow_exec, true);
      assert.ok(execClaim.data.execution_contract.workspace_tools.includes('workspace_run_command'));

      // Run a real command: verify cwd, stdout, and scrubbed sensitive env var
      const cmdCheck = process.platform === 'win32'
        ? 'Write-Output "OK_EXEC"; Write-Output "KEY=$($env:OPENAI_API_KEY)"; Write-Output "CUSTOM=$($env:MY_FLAG)"'
        : 'echo OK_EXEC; echo "KEY=$OPENAI_API_KEY"; echo "CUSTOM=$MY_FLAG"';
      const runOk = parseToolPayload((await postJson(dotPathUrl, {
        jsonrpc: '2.0',
        id: 382,
        method: 'tools/call',
        params: {
          name: 'workspace_run_command',
          arguments: {
            task_id: execTaskId,
            submit_token: execToken,
            command: cmdCheck,
            env: { MY_FLAG: 'hello42' },
          },
        },
      }, validDotHeaders)).json);
      assert.equal(runOk.isError, false);
      assert.equal(runOk.data.exit_code, 0);
      assert.equal(runOk.data.timed_out, false);
      assert.match(runOk.data.stdout, /OK_EXEC/);
      assert.match(runOk.data.stdout, /KEY=\r?\n|KEY=$/);
      assert.doesNotMatch(runOk.data.stdout, /sk-test-must-be-scrubbed/);
      assert.match(runOk.data.stdout, /CUSTOM=hello42/);

      // Editable install flag (-e .) must NOT be falsely blocked as -EncodedCommand
      const editableFlagCmd = process.platform === 'win32' ? 'Write-Output "uv pip install -e ."' : 'echo "uv pip install -e ."';
      const editableOk = parseToolPayload((await postJson(dotPathUrl, {
        jsonrpc: '2.0',
        id: 383,
        method: 'tools/call',
        params: {
          name: 'workspace_run_command',
          arguments: { task_id: execTaskId, submit_token: execToken, command: editableFlagCmd },
        },
      }, validDotHeaders)).json);
      assert.equal(editableOk.isError, false);

      // When running on pwsh 7+, verify && chaining and UTF-8 no-BOM piping work natively
      if (runOk.data.shell === 'pwsh.exe') {
        const pwshChain = parseToolPayload((await postJson(dotPathUrl, {
          jsonrpc: '2.0',
          id: 3831,
          method: 'tools/call',
          params: {
            name: 'workspace_run_command',
            arguments: {
              task_id: execTaskId,
              submit_token: execToken,
              command: "Write-Output 'PWSH_A' && Write-Output 'PWSH_B' && (@'\nconsole.log('NO_BOM_PIPE_OK')\n'@ | node -)",
            },
          },
        }, validDotHeaders)).json);
        assert.equal(pwshChain.isError, false);
        assert.equal(pwshChain.data.exit_code, 0);
        assert.match(pwshChain.data.stdout, /PWSH_A[\s\S]*PWSH_B[\s\S]*NO_BOM_PIPE_OK/);
      }

      // Bad submit_token blocked and logged once
      const execBadTok = parseToolPayload((await postJson(dotPathUrl, {
        jsonrpc: '2.0',
        id: 384,
        method: 'tools/call',
        params: {
          name: 'workspace_run_command',
          arguments: { task_id: execTaskId, submit_token: 'stk_bad', command: 'echo nope' },
        },
      }, validDotHeaders)).json);
      assert.equal(execBadTok.isError, true);

      // Blocked catastrophic / credential-theft commands and rel_cwd traversal
      for (const badCmd of [
        'format C:',
        'powershell -EncodedCommand SQBFAFgA',
        'Get-Content ~/.ssh/id_rsa',
        'Get-Content C:\\Users\\me\\.agents\\mcp\\dot-bridge-mcp\\config.json',
      ]) {
        const denied = parseToolPayload((await postJson(dotPathUrl, {
          jsonrpc: '2.0',
          id: 385,
          method: 'tools/call',
          params: {
            name: 'workspace_run_command',
            arguments: { task_id: execTaskId, submit_token: execToken, command: badCmd },
          },
        }, validDotHeaders)).json);
        assert.equal(denied.isError, true, `Expected command denial for: ${badCmd}`);
      }

      const cwdEscape = parseToolPayload((await postJson(dotPathUrl, {
        jsonrpc: '2.0',
        id: 386,
        method: 'tools/call',
        params: {
          name: 'workspace_run_command',
          arguments: { task_id: execTaskId, submit_token: execToken, command: 'echo hi', rel_cwd: '..' },
        },
      }, validDotHeaders)).json);
      assert.equal(cwdEscape.isError, true);

      // Timeout kills runaway process cleanly
      const sleepCmd = process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30';
      const timedOutRes = parseToolPayload((await postJson(dotPathUrl, {
        jsonrpc: '2.0',
        id: 387,
        method: 'tools/call',
        params: {
          name: 'workspace_run_command',
          arguments: { task_id: execTaskId, submit_token: execToken, command: sleepCmd, timeout_seconds: 1 },
        },
      }, validDotHeaders)).json);
      assert.equal(timedOutRes.isError, false);
      assert.equal(timedOutRes.data.timed_out, true);

      // Complete task & verify post-completion exec is blocked + audit log recorded commands
      const execSubmit = parseToolPayload((await postJson(dotPathUrl, {
        jsonrpc: '2.0',
        id: 388,
        method: 'tools/call',
        params: {
          name: 'submit_task_result',
          arguments: {
            task_id: execTaskId,
            submit_token: execToken,
            status: 'completed',
            raw_result: 'exec ok',
            actual_model: 'gpt-6.2-astra',
            actual_effort: 'max',
            submitted_by: 'subagent',
          },
        },
      }, validDotHeaders)).json);
      assert.equal(execSubmit.isError, false);

      const postExec = parseToolPayload((await postJson(dotPathUrl, {
        jsonrpc: '2.0',
        id: 389,
        method: 'tools/call',
        params: {
          name: 'workspace_run_command',
          arguments: { task_id: execTaskId, submit_token: execToken, command: 'echo late' },
        },
      }, validDotHeaders)).json);
      assert.equal(postExec.isError, true);

      const execAudit = parseToolPayload((await postJson(agyUrl, {
        jsonrpc: '2.0',
        id: 390,
        method: 'tools/call',
        params: { name: 'dot_audit_log', arguments: { task_id: execTaskId, limit: 50 } },
      })).json);
      assert.ok(execAudit.data.workspace_commands.length >= 3);
      assert.ok(execAudit.data.security_events.some((e) => e.event_type === 'exec_blocked_bad_token'));
      assert.ok(execAudit.data.security_events.filter((e) => e.event_type === 'exec_denied').length >= 5);
    } finally {
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAiKey;
    }

    // Unsubscribe
    const unsub = await postJson(dotPathUrl, { jsonrpc: '2.0', id: 40, method: 'events/unsubscribe', params: { id: subId } }, validDotHeaders);
    assert.equal(unsub.json.error, undefined);
  } finally {
    await bridge.stop();
    await new Promise((r) => callbackServer.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v1.2: dot_cancel live kill, two-layer dot_followup continuation, multimodal transfer, and raised quotas', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-bridge-v12-'));
  const wsDir = path.join(tmpRoot, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  // Minimal valid 1x1 transparent PNG
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  fs.writeFileSync(path.join(wsDir, 'chart.png'), pngBytes);
  // 600-line text file (> old 400-line cap)
  fs.writeFileSync(
    path.join(wsDir, 'big.txt'),
    Array.from({ length: 600 }, (_, i) => `line-${i + 1}`).join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(wsDir, '.env'), 'SECRET=nope\n', 'utf8');

  const secret = crypto.randomBytes(32).toString('hex');
  const cancelSecret = `whsec_${crypto.randomBytes(32).toString('base64')}`;
  const cancelWebhooks = [];
  const cancelCallbackServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.type === 'verification') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ challenge: body.challenge }));
        return;
      }
      cancelWebhooks.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => cancelCallbackServer.listen(0, '127.0.0.1', r));
  const cancelCallbackUrl = `http://127.0.0.1:${cancelCallbackServer.address().port}/cancel`;

  const bridge = createBridgeServer({
    host: '127.0.0.1',
    allowedWorkspaceRoots: [wsDir],
    localPort: 0,
    dotPort: 0,
    bridgeSecret: secret,
    dbPath: ':memory:',
    skipPersistConfig: true,
    localTokens: { test: localToken },
    allowLocalWebhook: true,
    security: { expectedPublicHost: '', trustLocalProxy: false, stealth404: true },
    log: () => {},
  });
  const addrs = await bridge.start();
  const agyUrl = `http://127.0.0.1:${addrs.local.port}/agy/mcp`;
  const dotUrl = `http://127.0.0.1:${addrs.dot.port}/dot/${secret}/mcp`;

  try {
    // Verify events/list exposes both local_task.created and local_task.cancelled, and subscribe to local_task.cancelled
    const evList = (await postJson(dotUrl, { jsonrpc: '2.0', id: 100, method: 'events/list', params: {} })).json;
    const evNames = evList.result.events.map((e) => e.name);
    assert.ok(evNames.includes('local_task.created'));
    assert.ok(evNames.includes('local_task.cancelled'));
    const subCancel = (await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 101,
      method: 'events/subscribe',
      params: { name: 'local_task.cancelled', arguments: {}, delivery: { mode: 'webhook', url: cancelCallbackUrl, secret: cancelSecret } },
    })).json;
    assert.ok(subCancel.result?.id?.startsWith('sub_'));
    // 1. Dispatch Turn 1 with multimodal attachments (workspace PNG + inline PDF)
    const fakePdfBase64 = Buffer.from('%PDF-1.4\n%test\n%%EOF\n', 'utf8').toString('base64');
    const t1Dispatch = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dot_dispatch',
        arguments: {
          prompt: 'Inspect chart.png and big.txt',
          workspace: wsDir,
          mode: 'full',
          attachments: [
            'chart.png',
            { filename: 'spec.pdf', mime_type: 'application/pdf', data_base64: fakePdfBase64 },
          ],
        },
      },
    })).json);
    assert.equal(t1Dispatch.isError, false);
    assert.equal(t1Dispatch.data.attachment_count, 2);
    const t1Id = t1Dispatch.data.task_id;
    const sessionId = t1Dispatch.data.session_id;
    assert.ok(sessionId.startsWith('sess_'));

    // Same-session concurrent follow-up must be serialized (rejected while t1 is active)
    const blockedConcurrentFollowup = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dot_followup',
        arguments: { parent_task_id: t1Id, prompt: 'Too early!' },
      },
    })).json);
    assert.equal(blockedConcurrentFollowup.isError, true);
    assert.match(blockedConcurrentFollowup.data.error, /already has an active task/);

    // Different session can still dispatch in parallel
    const otherSession = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'dot_dispatch', arguments: { prompt: 'Parallel other session', workspace: wsDir, mode: 'readonly' } },
    })).json);
    assert.equal(otherSession.isError, false);
    assert.notEqual(otherSession.data.session_id, sessionId);

    // Claim t1 and verify native MCP multimodal content blocks (text + image + pdf resource)
    const t1ClaimRaw = (await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'get_local_task', arguments: { task_id: t1Id } },
    })).json;
    assert.equal(t1ClaimRaw.result.isError, false);
    assert.equal(t1ClaimRaw.result.content.length, 3);
    assert.equal(t1ClaimRaw.result.content[1].type, 'image');
    assert.equal(t1ClaimRaw.result.content[1].mimeType, 'image/png');
    assert.equal(t1ClaimRaw.result.content[2].type, 'resource');
    assert.equal(t1ClaimRaw.result.content[2].resource.mimeType, 'application/pdf');
    const t1Data = JSON.parse(t1ClaimRaw.result.content[0].text);
    const t1Token = t1Data.submit_token;
    assert.match(t1Data.continuation.suggested_task_name, /^[a-z0-9_]+$/);
    assert.ok(t1Data.execution_contract.workspace_tools.includes('workspace_read_media'));
    assert.ok(t1Data.execution_contract.workspace_tools.includes('workspace_write_media'));

    // Raised read/write quotas: read all 600 lines in one call & write 400 KiB file (> old 256 KiB cap)
    const bigRead = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'workspace_read_file', arguments: { task_id: t1Id, rel_path: 'big.txt' } },
    })).json);
    assert.equal(bigRead.isError, false);
    assert.equal(bigRead.data.endLine, 600);
    assert.equal(bigRead.data.truncated, false);

    const bigWrite = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'workspace_write_file',
        arguments: { task_id: t1Id, submit_token: t1Token, rel_path: 'large.txt', content: 'X'.repeat(400000) },
      },
    })).json);
    assert.equal(bigWrite.isError, false);
    assert.equal(bigWrite.data.bytes, 400000);

    // On-demand workspace_read_media & workspace_write_media (and .env read_media denied)
    const readMediaRaw = (await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'workspace_read_media', arguments: { task_id: t1Id, rel_path: 'chart.png' } },
    })).json;
    assert.equal(readMediaRaw.result.isError, false);
    assert.equal(readMediaRaw.result.content[1].type, 'image');
    assert.equal(readMediaRaw.result.content[1].data, pngBytes.toString('base64'));

    const readMediaEnvDenied = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'workspace_read_media', arguments: { task_id: t1Id, rel_path: '.env' } },
    })).json);
    assert.equal(readMediaEnvDenied.isError, true);

    const writeMediaOk = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'workspace_write_media',
        arguments: {
          task_id: t1Id,
          submit_token: t1Token,
          rel_path: 'out/copied.png',
          data_base64: pngBytes.toString('base64'),
        },
      },
    })).json);
    assert.equal(writeMediaOk.isError, false);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(wsDir, 'out', 'copied.png')), pngBytes), 0);

    // Report subagent_name on progress and completion
    await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'update_task_progress',
        arguments: { task_id: t1Id, submit_token: t1Token, note: 'Working', subagent_name: 'dot-worker-01' },
      },
    });
    const t1Submit = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'submit_task_result',
        arguments: {
          task_id: t1Id,
          submit_token: t1Token,
          status: 'completed',
          raw_result: 'Turn 1 done cleanly.',
          actual_model: 'gpt-6.2-astra',
          actual_effort: 'max',
          submitted_by: 'subagent',
          subagent_name: 'dot-worker-01',
        },
      },
    })).json);
    assert.equal(t1Submit.isError, false);
    assert.equal(t1Submit.data.subagent_name, 'dot-worker-01');

    // 2. Two-layer follow-up: Layer 1 target_subagent_name + Layer 2 token-free checkpoint
    const t2Dispatch = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'dot_followup',
        arguments: { session_id: sessionId, prompt: 'Turn 2: continue with extra check' },
      },
    })).json);
    assert.equal(t2Dispatch.isError, false);
    assert.equal(t2Dispatch.data.session_id, sessionId);
    assert.equal(t2Dispatch.data.parent_task_id, t1Id);
    assert.equal(t2Dispatch.data.target_subagent_name, 'dot-worker-01');
    assert.equal(t2Dispatch.data.mode, 'full'); // inherited from parent!

    const t2Claim = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'get_local_task', arguments: { task_id: t2Dispatch.data.task_id } },
    })).json);
    assert.equal(t2Claim.data.continuation.is_followup, true);
    assert.equal(t2Claim.data.continuation.target_subagent_name, 'dot-worker-01');
    assert.equal(t2Claim.data.continuation.checkpoint.prior_turns.length, 1);
    assert.equal(JSON.stringify(t2Claim.data.continuation.checkpoint).includes(t1Token), false, 'Old submit_token must NEVER appear in checkpoint');

    const t2Submit = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'submit_task_result',
        arguments: {
          task_id: t2Dispatch.data.task_id,
          submit_token: t2Claim.data.submit_token,
          status: 'completed',
          raw_result: 'Turn 2 reused original subagent.',
          actual_model: 'gpt-6.2-astra',
          actual_effort: 'max',
          submitted_by: 'subagent',
          subagent_name: 'dot-worker-01',
          reused_subagent: true,
        },
      },
    })).json);
    assert.equal(t2Submit.data.policy_ok, true);
    assert.equal(t2Submit.data.reused_subagent, true);

    // Turn 3 with continuation_mode="require_reuse": reporting reused_subagent=false flags policy_ok=false
    const t3Dispatch = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: {
        name: 'dot_followup',
        arguments: { parent_task_id: t2Dispatch.data.task_id, prompt: 'Turn 3 strict reuse', continuation_mode: 'require_reuse' },
      },
    })).json);
    const t3Claim = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'get_local_task', arguments: { task_id: t3Dispatch.data.task_id } },
    })).json);
    const t3Submit = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: {
        name: 'submit_task_result',
        arguments: {
          task_id: t3Dispatch.data.task_id,
          submit_token: t3Claim.data.submit_token,
          status: 'completed',
          raw_result: 'Fallback agent ran despite require_reuse',
          actual_model: 'gpt-6.2-astra',
          actual_effort: 'max',
          submitted_by: 'subagent',
          subagent_name: 'dot-worker-new',
          reused_subagent: false,
        },
      },
    })).json);
    assert.equal(t3Submit.data.policy_ok, false);
    assert.match(t3Submit.data.policy_warning, /required reusing the original subagent/i);

    // 3. dot_cancel soft circuit-breaker: kills live running command and blocks all subsequent operations
    const cancelTask = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 18,
      method: 'tools/call',
      params: { name: 'dot_dispatch', arguments: { prompt: 'Run long sleep then cancel', workspace: wsDir, mode: 'full' } },
    })).json);
    const cancelId = cancelTask.data.task_id;
    const cancelClaim = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: { name: 'get_local_task', arguments: { task_id: cancelId } },
    })).json);
    const cancelToken = cancelClaim.data.submit_token;

    const longSleepCmd = process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30';
    const runningCmdPromise = postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'workspace_run_command',
        arguments: { task_id: cancelId, submit_token: cancelToken, command: longSleepCmd, timeout_seconds: 30 },
      },
    });
    // Wait briefly so the child process has spawned, then fire dot_cancel
    await new Promise((r) => setTimeout(r, 600));
    const cancelRes = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'dot_cancel', arguments: { task_id: cancelId, reason: 'User aborted runaway task' } },
    })).json);
    assert.equal(cancelRes.isError, false);
    assert.equal(cancelRes.data.cancelled, true);
    assert.equal(cancelRes.data.status, 'cancelled');
    assert.ok(cancelRes.data.killed_processes >= 1);
    assert.equal(cancelRes.data.cancel_webhook_push.succeeded, 1);
    assert.ok(cancelWebhooks.some((w) => w.name === 'local_task.cancelled' && w.data.task_id === cancelId));

    const killedCmdResult = parseToolPayload((await runningCmdPromise).json);
    assert.equal(killedCmdResult.data.cancelled, true);

    // All subsequent read/write/exec/submit/redeliver calls on cancelled task are rejected
    const postCancelRead = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'workspace_read_file', arguments: { task_id: cancelId, rel_path: 'big.txt' } },
    })).json);
    assert.equal(postCancelRead.isError, true);

    const postCancelSubmit = parseToolPayload((await postJson(dotUrl, {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: {
        name: 'submit_task_result',
        arguments: {
          task_id: cancelId,
          submit_token: cancelToken,
          status: 'completed',
          raw_result: 'too late',
          actual_model: 'gpt-6.2-astra',
          actual_effort: 'max',
          submitted_by: 'subagent',
        },
      },
    })).json);
    assert.equal(postCancelSubmit.isError, true);
    assert.equal(postCancelSubmit.data.already_cancelled, true);

    const cancelAudit = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: { name: 'dot_audit_log', arguments: { task_id: cancelId, limit: 20 } },
    })).json);
    assert.ok(cancelAudit.data.security_events.some((e) => e.event_type === 'task_cancelled'));

    // 4. Slot capacity warning when >= 6 active non-terminal tasks exist
    for (let i = 0; i < 5; i += 1) {
      await postJson(agyUrl, {
        jsonrpc: '2.0',
        id: 250 + i,
        method: 'tools/call',
        params: { name: 'dot_dispatch', arguments: { prompt: `Slot fill ${i}` } },
      });
    }
    const seventh = parseToolPayload((await postJson(agyUrl, {
      jsonrpc: '2.0',
      id: 260,
      method: 'tools/call',
      params: { name: 'dot_dispatch', arguments: { prompt: 'Over 6 active slots' } },
    })).json);
    assert.match(seventh.data.slot_capacity_warning, /6 concurrent native subagent slots/);
  } finally {
    await bridge.stop();
    await new Promise((r) => cancelCallbackServer.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Native TLS mode on dotPort works end-to-end while localPort stays plain HTTP', async (t) => {
  // Locate openssl (PATH or Git for Windows bundled openssl) to generate an ephemeral self-signed test cert
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-bridge-tls-'));
  const keyPath = path.join(tmpDir, 'key.pem');
  const certPath = path.join(tmpDir, 'cert.pem');
  const opensslCandidates = [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
  ];
  let generated = false;
  for (const bin of opensslCandidates) {
    try {
      execFileSync(bin, [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-days', '1', '-subj', '/CN=localhost',
      ], { stdio: 'ignore' });
      generated = true;
      break;
    } catch {
      // try next candidate
    }
  }
  if (!generated) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    t.skip('openssl CLI not available for ephemeral TLS test cert');
    return;
  }

  const secret = crypto.randomBytes(32).toString('hex');
  const bridge = createBridgeServer({
    host: '127.0.0.1',
    localPort: 0,
    dotPort: 0,
    bridgeSecret: secret,
    dbPath: ':memory:',
    skipPersistConfig: true,
    localTokens: { test: localToken },
    dotTls: { enabled: true, certPath, keyPath, minVersion: 'TLSv1.2' },
    security: { expectedPublicHost: '', trustLocalProxy: false, stealth404: true },
    log: () => {},
  });

  const addrs = await bridge.start();
  try {
    assert.equal(addrs.dotProtocol, 'https');
    // Local AGY port remains plain HTTP
    const healthUrl = `http://127.0.0.1:${addrs.local.port}/health`;
    assert.equal((await fetch(healthUrl)).status, 401);
    const healthRes = await fetch(healthUrl, { headers: { Authorization: 'Bearer ' + localToken } });
    const healthJson = await healthRes.json();
    assert.equal(healthJson.dotTlsEnabled, true);

    // Dot port serves HTTPS with HSTS header
    const tlsResp = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port: addrs.dot.port,
          path: `/dot/${secret}/mcp`,
          method: 'POST',
          rejectUnauthorized: false,
          headers: { 'Content-Type': 'application/json' },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({
            status: res.statusCode,
            headers: res.headers,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          }));
        }
      );
      req.on('error', reject);
      req.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
      req.end();
    });
    assert.equal(tlsResp.status, 200);
    assert.ok(tlsResp.headers['strict-transport-security']);
    assert.deepEqual(tlsResp.body.result, {});
  } finally {
    await bridge.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
