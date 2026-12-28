import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { partition } from '../src/waf.mjs';
import { createBridgeServer } from '../src/server.mjs';
import { verifyController } from '../scripts/verify-controller.mjs';

const project = path.resolve(import.meta.dirname, '..');
const windows = process.platform === 'win32';
const server = 'dot-bridge';
const localUrl = 'http://127.0.0.1:18765/agy/mcp';
const provider = 'dot';
const secretOf = cfg => cfg.bridgeSecret;
const windowsDir = 'deploy/windows';
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(temp, 'bridge ops-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), temp);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = name => path.join(dir, name);
  for (const name of ['src', 'scripts', 'package.json', 'config.example.json', 'deploy']) {
    const src = path.join(project, name);
    if (!fs.statSync(src).isDirectory()) {
      fs.copyFileSync(src, file(name));
      continue;
    }
    for (const rel of fs.readdirSync(src, { recursive: true })) {
      if (!/\.(?:mjs|ps1|sh)$/.test(rel) && rel !== 'egress.json') continue;
      fs.mkdirSync(path.dirname(file(path.join(name, rel))), { recursive: true });
      fs.copyFileSync(path.join(src, rel), file(path.join(name, rel)));
    }
  }
  for (const name of ['.codex', 'data', 'cloudflared']) fs.mkdirSync(file(name));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, CODEX_HOME: file('.codex'),
    APPDATA: file('AppData/Roaming'), XDG_CONFIG_HOME: file('.config') };
  for (const key of Object.keys(env)) if (/^(MCP|DOT)_BRIDGE_/.test(key)) delete env[key];
  const config = file('config.json'), client = file('.codex/config.toml'), tunnel = file('cloudflared/config.yml');
  const doc = json(file('config.example.json'));
  doc.publicBaseUrl = '';
  doc.security = { expectedPublicHost: '', trustLocalProxy: false };
  doc.allowedWorkspaceRoots = [dir];
  fs.writeFileSync(config, JSON.stringify(doc));
  const run = (exe, args) => spawnSync(exe, args, { cwd: dir, env, windowsHide: true, timeout: 30000, encoding: 'utf8' });
  const setup = (arg = '--install', ...args) => run(process.execPath, ['scripts/setup-auth.mjs', arg, ...args]);
  const rotate = () => run(process.execPath, ['scripts/rotate-secret.mjs']);
  return { file, dir, setup, rotate, config, client, tunnel, run, env };
}
const ok = result => assert.equal(result.status, 0, result.stderr);

test('first start without config creates an authenticated Dot listener and preserves credentials on restart', async t => {
  const { config } = fixture(t);
  fs.unlinkSync(config);
  const options = { configPath: config, dbPath: ':memory:', localPort: 0, dotPort: 0, log() {} };
  const first = createBridgeServer(options);
  const { local } = await first.start();
  try {
    const saved = json(config);
    assert.equal(first.config.createdConfigFile, true);
    assert.ok(first.config.egress.dot.length);
    assert.notEqual(saved.bridgeSecret, saved.localTokens.default);
    await verifyController('http://127.0.0.1:' + local.port + '/agy/mcp', saved.localTokens.default);
  } finally {
    await first.stop();
  }
  const before = read(config);
  const second = createBridgeServer(options);
  await second.start();
  try {
    assert.equal(second.config.createdConfigFile, false);
    assert.equal(read(config), before);
  } finally {
    await second.stop();
  }
});

test('Codex check contacts the authenticated controller without creating tasks and a new dispatch needs no ID', async t => {
  const { client, config, dir, env, setup } = fixture(t);
  const worker = '[mcp_servers.cloud]\r\nurl = "https://other.invalid/mcp"\r\n';
  fs.writeFileSync(client, worker + '[mcp_servers."desk"]\r\nurl = "' + localUrl + '"');
  ok(setup('--install', '--client', 'codex'));
  const saved = read(client);
  assert.ok(saved.startsWith(worker));
  assert.ok(!saved.includes('[mcp_servers.dot-bridge]'));
  const bridge = createBridgeServer({ configPath: config, dbPath: ':memory:', localPort: 0, dotPort: 0, log() {} });
  const { local, dot } = await bridge.start();
  t.after(() => bridge.stop());
  const url = 'http://127.0.0.1:' + local.port + '/agy/mcp';
  env.DOT_BRIDGE_LOCAL_PORT = String(local.port);
  fs.writeFileSync(client, saved.replace(localUrl, url));
  const args = ['scripts/setup-auth.mjs', '--check', '--client', 'codex', '--live'];
  const { stdout, stderr } = await promisify(execFile)(process.execPath, args, { cwd: dir, env, timeout: 30000 });
  assert.match(stdout, /dot-bridge-local OK.*dot_dispatch.*dot_subscriptions/);
  assert.doesNotMatch(stdout + stderr, /[a-f0-9]{64}/i);
  assert.equal(bridge.store.listTasks().length, 0);
  await assert.rejects(verifyController(url, '0'.repeat(64)), /authentication failed/);
  await assert.rejects(verifyController('https://other.invalid/agy/mcp', 'unused'), /local Dot Bridge/);
  const authorization = /Authorization = "([^"]+)"/.exec(saved)[1];
  const call = async (target, name, params, headers) => {
    const response = await fetch(target, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: params } }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  };
  const { task_id } = await call(url, 'dot_dispatch', { prompt: 'local smoke', caller_mode: 'readonly' }, { authorization });
  assert.ok(task_id);
  const remote = 'http://127.0.0.1:' + dot.port + '/dot/' + json(config).bridgeSecret + '/mcp';
  const claim = await call(remote, 'get_local_task', { task_id });
  assert.equal(claim.prompt, 'local smoke');
});

test('explicit setup refuses disabled, ambiguous and conflicting entries without changing either file', t => {
  const { config, client, setup } = fixture(t);
  const before = read(config);
  const entry = '[mcp_servers.dot-bridge]\nurl = "' + localUrl + '"\n';
  for (const sample of [
    entry + 'enabled = false',
    entry + 'disabled_tools = ["dot_dispatch"]',
    entry + 'enabled_tools = ["dot_dispatch"]',
    entry + 'bearer_token_env_var = "UNRELATED"',
    entry + '[mcp_servers.second]\nurl = "' + localUrl + '"',
    entry.replace(localUrl, 'https://other.invalid/mcp'),
    entry.replace('dot-bridge', 'dot-bridge.http_headers'),
  ]) {
    fs.writeFileSync(client, sample);
    assert.equal(setup('--install', '--client', 'codex').status, 1);
    assert.equal(read(config), before);
    assert.equal(read(client), sample);
  }
});

test('a worker connection alone does not pass local registration checks', t => {
  const { client, config, setup } = fixture(t);
  const worker = '[mcp_servers.cloud]\nurl = "https://other.invalid/mcp"\n';
  fs.writeFileSync(client, worker);
  const installed = setup();
  ok(installed);
  assert.equal(read(client), worker);
  const snapshot = read(config);
  for (const args of [[], ['--client', 'codex']]) {
    const check = setup('--check', ...args);
    assert.equal(check.status, 1, 'missing controller must not pass check');
    assert.match(check.stderr, /setup-codex/);
  }
  assert.equal(read(client), worker);
  assert.equal(read(config), snapshot);
  assert.match(installed.stderr, /setup-codex/);
});

test('platform launcher starts a fresh installation, reports the running instance and stops it without a tunnel', async t => {
  const { file, setup, run, env, config } = fixture(t);
  fs.unlinkSync(config);
  ok(setup('--install', '--client', 'codex'));
  // Never bind the default ports of an existing installation on the test machine.
  env.DOT_BRIDGE_LOCAL_PORT = '0';
  env.DOT_BRIDGE_DOT_PORT = '0';
  const invoke = action => {
    if (!windows) return run('/bin/sh', ['deploy/unix/' + action + '-local.sh']);
    const args = ['-NoProfile', '-NonInteractive', '-File', windowsDir + '/' + action + '-local.ps1'];
    // Windows background processes may inherit pipe handles from a launcher.
    if (action === 'start') return spawnSync('pwsh.exe', args, {
      cwd: path.dirname(config), env, windowsHide: true, stdio: 'ignore', timeout: 30000,
    });
    return run('pwsh.exe', args);
  };
  try {
    ok(invoke('start'));
    const status = invoke('status');
    ok(status);
    assert.match(status.stdout, /bridge RUNNING/);
    assert.match(status.stdout, /cloudflared STOPPED/);
    const url = read(file('data/bridge.err.log')).match(/http:\/\/127\.0\.0\.1:\d+\/agy\/mcp/)?.[0];
    assert.ok(url, 'local listener missing');
    await verifyController(url, json(config).localTokens.codex);
  } finally {
    ok(invoke('stop'));
  }
  assert.ok(!fs.existsSync(file('data/bridge.pid')));
});

test('Codex installation registers the controller in an empty custom home without touching other clients', t => {
  const { file, env, config, setup, client } = fixture(t);
  env.CODEX_HOME = file('custom home');
  env.DOT_BRIDGE_LOCAL_PORT = '29091';
  const target = file('custom home/config.toml');
  const unrelated = file('.claude.json');
  fs.writeFileSync(unrelated, JSON.stringify({ mcpServers: { [server]: { url: localUrl } } }));
  const original = read(unrelated);
  fs.unlinkSync(config);
  const run = arg => setup(arg, '--client', 'codex');
  assert.equal(run('--check').status, 1);
  assert.ok(!fs.existsSync(env.CODEX_HOME) && !fs.existsSync(config));
  const result = run('--install');
  ok(result);
  assert.ok(fs.existsSync(target), 'Codex registration missing');
  const saved = read(target), cfg = json(config);
  assert.deepEqual(Object.keys(cfg.localTokens), ['codex']);
  assert.ok(saved.includes('[mcp_servers.dot-bridge]'));
  assert.ok(saved.includes('url = "http://127.0.0.1:29091/agy/mcp"'));
  assert.ok(saved.includes('http_headers = { Authorization = "Bearer ' + cfg.localTokens.codex + '" }'));
  assert.doesNotMatch(result.stdout + result.stderr, /[a-f0-9]{64}/i);
  ok(run('--install'));
  ok(run('--check'));
  assert.equal(read(unrelated), original);
  assert.equal(read(target), saved);
  assert.ok(!fs.existsSync(client));
  if (!windows) assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test('setup rejects commented, mismatched and ambiguous TOML targets before changing any files', t => {
  const { setup, config, client } = fixture(t);
  const saved = read(config);
  for (const sample of [
    '# url = "' + localUrl + '"\nurl = "https://other.invalid/mcp"',
    'url = "' + localUrl + '"\n url = "' + localUrl + '"',
    'url = "' + localUrl + '"\n  headers = { Authorization = "existing" }',
    'url = "' + localUrl + '"\n  [mcp_servers.' + server + ']\nurl = "https://other.invalid/mcp"',
  ]) {
    const before = '[mcp_servers.' + server + ']\n' + sample + '\n';
    fs.writeFileSync(client, before);
    assert.notEqual(setup().status, 0);
    assert.equal(read(config), saved);
    assert.equal(read(client), before);
  }
});

test('setup preserves unrelated TOML, fixes existing permissions and is idempotent', t => {
  const { config, client, setup } = fixture(t);
  const line = '  url = "' + localUrl + '"  # active';
  const other = '  [mcp_servers.other]\r\nurl = "https://other.invalid"\r\n';
  fs.writeFileSync(client, '[mcp_servers.' + server + ']\r\n' + line + '\r\n' + other);
  if (!windows) for (const file of [client, config]) fs.chmodSync(file, 0o644);
  ok(setup());
  const text = read(client);
  assert.ok(text.includes(line + '\r\n'));
  assert.ok(text.endsWith(other));
  assert.ok(text.slice(0, -other.length).includes('Bearer ' + json(config).localTokens.codex));
  ok(setup('--check'));
  if (!windows) {
    for (const file of [client, config]) {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      fs.chmodSync(file, 0o644);
    }
    assert.notEqual(setup('--check').status, 0);
    ok(setup());
    for (const file of [client, config]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(read(client), text);
});

test('rotation synchronizes one exact quoted route, preserves comments and refuses ambiguities', t => {
  const { config, setup, tunnel, rotate } = fixture(t);
  ok(setup());
  const initial = read(config), secret = secretOf(json(config));
  const route = '^/' + provider + '/' + secret + '/mcp$';
  const ingress = 'ingress:\n  - hostname: bridge.example.com\n';
  const live = '    path: "' + route + '"  # live\n';
  for (const bad of ['# path: ' + route, live + live, live.replace(secret, 'a'.repeat(64))]) {
    const before = ingress + bad;
    fs.writeFileSync(tunnel, before);
    assert.notEqual(rotate().status, 0);
    assert.equal(read(config), initial);
    assert.equal(read(tunnel), before);
  }
  const comment = '    # path: ' + route + '\n';
  fs.writeFileSync(tunnel, ingress + live + comment);
  if (!windows) for (const file of [config, tunnel]) fs.chmodSync(file, 0o644);
  ok(rotate());
  const next = secretOf(json(config));
  assert.notEqual(secret, next);
  assert.equal(read(tunnel), ingress + live.replace(secret, next) + comment);
  if (!windows) for (const file of [config, tunnel]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.unlinkSync(tunnel);
  ok(rotate());
  assert.notEqual(next, secretOf(json(config)));
});

test('rotation rolls the first replacement back if publishing the second fails', async t => {
  const { file, dir } = fixture(t);
  const { applySettings } = await import('../scripts/settings.mjs');
  const a = file('one'), b = file('two');
  fs.writeFileSync(a, 'old-a');
  fs.writeFileSync(b, 'old-b');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, target) => {
    if (target === b) throw Error('simulated publish failure');
    return rename(src, target);
  });
  const entries = fs.readdirSync(dir);
  assert.throws(() => applySettings([{file:a,before:'old-a',after:'new-a'}, {file:b,before:'old-b',after:'new-b'}]), /simulated publish failure/);
  assert.deepEqual(fs.readdirSync(dir), entries);
  assert.equal(read(a), 'old-a');
  assert.equal(read(b), 'old-b');
});

test('WAF preserves IPv6 prefixes and compacts IPv4 singletons', () => {
  const addresses = partition(['2001:db8::/32', '2001:db8:3::/48', '192.0.2.5/32'])[0].addresses;
  assert.deepEqual(addresses, ['2001:db8::/32', '2001:db8:3::/48', '192.0.2.5']);
});

if (windows) {
  test('egress refresh validates both documented feeds before replacing the snapshot', t => {
    const { run, file } = fixture(t);
    const feed = file('deploy/egress.json');
    const old = { custom: ['198.51.100.1/32'], grok: ['192.0.2.1/32'], dot: ['192.0.2.2/32'] };
    fs.writeFileSync(feed, JSON.stringify(old));
    function refresh(fault) {
      const command = [
        "$ErrorActionPreference = 'Stop'",
        "$fault = '" + fault + "'",
        'function Invoke-RestMethod($Uri) {',
        '  if ($Uri -eq "https://openai.com/chatgpt-connectors.json") {',
        '    if ($fault -eq "format") { return @{prefixes=@(@{ipv4Prefix="198.51.100.0/94"})} }',
        '    return @{prefixes=@(@{ipv4Prefix="198.51.100.0/24"},@{ipv6Prefix="2001:db8::/32"})}',
        '  }',
        '  if ($Uri -ne "https://cursor.com/docs/ips.json") { throw "Unknown source" }',
        '  if ($fault -eq "network") { throw "Remote unavailable" }',
        '  $sample = [pscustomobject]@{version=1;cloudAgents=[pscustomobject]@{one=@("192.0.2.5/32");two=@("2001:db8:1::/48")};gitEgressProxy=@("198.51.100.100/32")}',
        '  if ($fault -eq "schema") { $sample.version = 2 }',
        '  if ($fault -eq "cluster") { $sample.cloudAgents.one = @("invalid") }',
        '  return $sample',
        '}',
        '& ./' + windowsDir + '/refresh-egress.ps1',
      ].join('\n');
      return run('pwsh.exe', ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', command]);
    }
    for (const fault of ['format', 'network', 'schema', 'cluster']) {
      assert.notEqual(refresh(fault).status, 0, fault);
      assert.equal(read(feed), JSON.stringify(old));
    }
    ok(refresh(''));
    assert.deepEqual(json(feed), {
      ...old, dot: ['198.51.100.0/24', '2001:db8::/32'], grok: ['192.0.2.5/32', '2001:db8:1::/48'],
    });
  });

  test('Windows stop refuses a bare PID without an instance record', t => {
    const { run, file } = fixture(t);
    const pidFile = file('data/bridge.pid');
    const result = run('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      'function Stop-Process { throw "stop attempted" }',
      'Set-Content -LiteralPath ./data/bridge.pid -Value $PID',
      '& ./' + windowsDir + '/stop-local.ps1',
    ].join('\n')]);
    assert.doesNotMatch(result.stderr, /stop attempted/);
    assert.match(result.stdout + result.stderr, /unverified|identity/i);
    assert.ok(fs.existsSync(pidFile));
  });

  test('Windows ignores a recycled PID owned by a newer unrelated process without stopping it', t => {
    const { run } = fixture(t);
    const command = [
      "$ErrorActionPreference = 'Stop'",
      "$projectRoot = (Get-Location).Path",
      "$dataDir = Join-Path $projectRoot 'data'",
      '. ./' + windowsDir + '/instance.ps1',
      "function Stop-Process { throw 'Unrelated process targeted' }",
      "$original = Get-Process -Id $PID",
      "foreach ($name in 'cloudflared','bridge') {",
      "  $exe = if ($name -eq 'bridge') { 'node.exe' } else { 'cloudflared.exe' }",
      "  $entry = if ($name -eq 'bridge') { 'src\\server.mjs' } else { 'cloudflared\\config.yml' }",
      "  $record = @{ pid=$PID; image=(Join-Path $projectRoot $exe); entry=(Join-Path $projectRoot $entry); started=$original.StartTime.ToUniversalTime().AddMinutes(-5).Ticks.ToString() }",
      '  Set-Content -LiteralPath "./data/$name.pid" -Value $PID',
      '  $record | ConvertTo-Json | Set-Content -LiteralPath "./data/$name.instance.json"',
      "  if ($null -ne (Get-BridgeInstance $name)) { throw 'Stale instance returned' }",
      "}",
      '& ./' + windowsDir + '/stop-local.ps1',
      "if ($original.HasExited) { throw 'Unrelated process exited' }",
      "Write-Output 'Recycled PIDs ignored'",
    ].join('\n');
    const result = run('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);
    ok(result);
    assert.match(result.stdout, /Recycled PIDs ignored/);
    assert.doesNotMatch(result.stderr, /Unrelated process targeted/);
  });

  test('Windows verifies the saved entry point and process creation time', t => {
    const { run } = fixture(t);
    const command = [
      "$ErrorActionPreference = 'Stop'",
      "$projectRoot = (Get-Location).Path",
      "$dataDir = Join-Path $projectRoot 'data'",
      "$entry = Join-Path $projectRoot 'src\\server.mjs'",
      '. ./' + windowsDir + '/instance.ps1',
      'Protect-BridgeDataDirectory',
      'Protect-BridgeDataDirectory',
      "if (!(Get-Acl -LiteralPath $dataDir).AreAccessRulesProtected) { throw 'Unprotected state folder' }",
      "$sample = [pscustomobject]@{Id=42; Path='C:\\test\\node.exe'; StartTime=[DateTime]::Now; HasExited=$false}",
      "$processInfo = @{Name='node.exe'; ExecutablePath=$sample.Path; CommandLine='node.exe \"' + $entry + '\"'}",
      'function Get-CimInstance { return $processInfo }',
      'function Get-Process { return $sample }',
      "Save-BridgeInstance 'bridge' $sample $entry",
      "if ((Get-BridgeInstance 'bridge').Id -ne 42) { throw 'Sample record failed' }",
      "function Assert-Mismatch {",
      "  try { Get-BridgeInstance 'bridge'; throw 'Unexpected process match' } catch {",
      "    if ($_.Exception.Message -notmatch 'Unverified') { throw }",
      "  }",
      "}",
      "$oldTime = $sample.StartTime",
      "$sample.StartTime = $oldTime.AddSeconds(1)",
      "Assert-Mismatch",
      "$sample.StartTime = $oldTime",
      "$processInfo.CommandLine = 'node.exe other-project\\src\\server.mjs'",
      "Assert-Mismatch",
    ].join('\n');
    ok(run('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', command]));
  });
}

if (!windows) {
  test('Unix scripts track the Node PID and reject mismatched instance records', async t => {
    const { run, file } = fixture(t);
    fs.writeFileSync(file('src/server.mjs'),
      'import fs from "node:fs"; fs.writeFileSync("data/actual",String(process.pid)); setTimeout(()=>{},15000);');
    const invoke = (shell, action) => run(shell, ['deploy/unix/' + action + '-local.sh']);
    for (const shell of ['/bin/sh', '/bin/bash']) {
      ok(invoke(shell, 'start'));
      const actual = read(file('data/actual'));
      assert.equal(read(file('data/bridge.pid')).trim(), actual);
      const record = file('data/bridge.instance'), original = read(record);
      fs.writeFileSync(record, 'stale');
      const refused = invoke(shell, 'stop');
      assert.match(refused.stdout + refused.stderr, /unverified|identity/i);
      process.kill(Number(actual), 0);
      fs.writeFileSync(record, original);
      ok(invoke(shell, 'stop'));
      assert.ok(!fs.existsSync(file('data/bridge.pid')));
      fs.unlinkSync(file('data/actual'));
    }
  });
}
