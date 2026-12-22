import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { partition } from '../src/waf.mjs';

const project = path.resolve(import.meta.dirname, '..');
const windows = process.platform === 'win32';
const server = 'mcp-cloud-bridge';
const localUrl = 'http://127.0.0.1:18765/local/mcp';
const provider = 'provider_a';
const secretOf = cfg => cfg.providers[provider].secret;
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
      if (!/\.(?:mjs|ps1|sh)$/.test(rel)) continue;
      fs.mkdirSync(path.dirname(file(path.join(name, rel))), { recursive: true });
      fs.copyFileSync(path.join(src, rel), file(path.join(name, rel)));
    }
  }
  for (const name of ['.codex', 'data', 'cloudflared']) fs.mkdirSync(file(name));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir };
  for (const key of Object.keys(env)) if (/^(MCP|DOT)_BRIDGE_/.test(key)) delete env[key];
  const config = file('config.json'), client = file('.codex/config.toml'), tunnel = file('cloudflared/config.yml');
  const doc = json(file('config.example.json'));
  doc.publicBaseUrl = '';
  doc.security = { expectedPublicHost: '', trustLocalProxy: false };
  doc.allowedWorkspaceRoots = [dir];
  fs.writeFileSync(config, JSON.stringify(doc));
  const run = (exe, args) => spawnSync(exe, args, { cwd: dir, env, windowsHide: true, timeout: 30000, encoding: 'utf8' });
  const setup = (arg = '--install') => run(process.execPath, ['scripts/setup-auth.mjs', arg]);
  const rotate = () => run(process.execPath, ['scripts/rotate-secret.mjs']);
  return { file, dir, setup, rotate, config, client, tunnel, run };
}
const ok = result => assert.equal(result.status, 0, result.stderr);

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
    const old = { custom: ['198.51.100.1/32'], grok: ['192.0.2.1/32'], openai: ['192.0.2.2/32'] };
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
      ...old, openai: ['198.51.100.0/24', '2001:db8::/32'], grok: ['192.0.2.5/32', '2001:db8:1::/48'],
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
