import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PROJECT_ROOT, loadConfig } from '../src/config.mjs';
import { checkIdentities } from '../src/identity.mjs';

const configPath = process.env.MCP_BRIDGE_CONFIG
  ? path.resolve(process.env.MCP_BRIDGE_CONFIG)
  : path.join(PROJECT_ROOT, 'config.json');
const examplePath = path.join(PROJECT_ROOT, 'config.example.json');

const verify = process.argv.includes('--check');
const install = process.argv.includes('--install');

if (!fs.existsSync(configPath)) {
  if (!install || verify) {
    console.error(`Config file not found: ${configPath}. Run "npm run setup-auth" to initialize from config.example.json.`);
    process.exit(1);
  }
  const template = fs.readFileSync(examplePath, 'utf8');
  fs.writeFileSync(configPath, template, { encoding: 'utf8', mode: 0o600 });
  console.log(`Initialized ${configPath} from config.example.json.`);
}

const original = fs.readFileSync(configPath, 'utf8');
const config = JSON.parse(original);
const freshKey = () => crypto.randomBytes(32).toString('hex');
const url = 'http://127.0.0.1:' + (config.localPort || 18765) + '/local/mcp';

const clients = [
  ['codex', '.codex/config.toml', 'http_headers'],
  ['grok', '.grok/config.toml', 'headers'],
  ['agents', '.agents/mcp.json'],
  ['claude', '.claude.json'],
  ['cursor', '.cursor/mcp.json'],
  ['vscode', 'AppData/Roaming/Code/User/mcp.json'],
];

const changes = [];
config.localTokens ??= {};
config.providers ??= {};

for (const [name, settings] of Object.entries(config.providers)) {
  if (!settings || typeof settings !== 'object') continue;
  if (!settings.secret || String(settings.secret).startsWith('REPLACE_WITH_') || !/^[a-f0-9]{64}$/i.test(settings.secret)) {
    settings.secret = freshKey();
    console.log(`Generated secret for provider "${name}".`);
  }
}

function injectJson(text, name, bearer) {
  const doc = JSON.parse(text);
  const server = doc[name === 'vscode' ? 'servers' : 'mcpServers']?.['mcp-cloud-bridge'];
  if (server?.url !== url) throw new Error(name + ': unexpected mcp-cloud-bridge URL');
  if (server.headers?.Authorization === bearer) return text;
  if (server.headers) throw new Error(name + ': existing headers, refusing to overwrite');
  const anchor = /"mcp-cloud-bridge"\s*:\s*\{/g;
  if (Array.from(text.matchAll(anchor)).length !== 1) throw new Error(name + ': ambiguous server entry');
  const after = text.replace(anchor, (match) => match + '"headers":' + JSON.stringify({ Authorization: bearer }) + ',');
  server.headers = { Authorization: bearer };
  if (!isDeepStrictEqual(doc, JSON.parse(after))) throw new Error(name + ': settings mismatch');
  return after;
}

function injectToml(text, name, field, bearer) {
  const blocks = [...text.matchAll(/^\[mcp_servers\.mcp-cloud-bridge\][^\n]*\n(?:^(?!\[)[^\n]*\n?)*/gm)];
  if (blocks.length !== 1) throw new Error(name + ': ambiguous server table');
  const block = blocks[0][0];
  if (!block.includes('"' + url + '"')) throw new Error(name + ': unexpected URL');
  const header = field + ' = { Authorization = "' + bearer + '" }';
  if (block.includes(header)) return text;
  if (/^(?:http_headers|headers|bearer_token_env_var|env_http_headers)\s*=/m.test(block)) {
    throw new Error(name + ': existing headers, refusing to overwrite');
  }
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  return text.replace(block, block.replace(/^(url\s*=[^\r\n]*)/m, '$1' + newline + header));
}

for (const [name, relative, field] of clients) {
  const file = path.join(os.homedir(), relative);
  if (!fs.existsSync(file)) continue;
  const before = fs.readFileSync(file, 'utf8');
  if (!before.includes(url)) continue;
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error(name + ': symlinked config');
  config.localTokens[name] ??= freshKey();
  const bearer = 'Bearer ' + config.localTokens[name];
  const after = field ? injectToml(before, name, field, bearer) : injectJson(before, name, bearer);
  if (!after.includes(bearer)) throw new Error(name + ': no matching entry');
  if (after !== before) changes.push({ file, before, after });
  console.log(name + (before === after ? ' OK' : ' pending'));
}

if (!Object.keys(config.localTokens).length) {
  config.localTokens.default = freshKey();
}

checkIdentities(loadConfig({ ...config, configPath }));

if (!isDeepStrictEqual(config, JSON.parse(original))) {
  changes.unshift({ file: configPath, before: original, after: JSON.stringify(config, null, 2) + '\n' });
}

if (install && !verify) {
  const written = [];
  try {
    for (const change of changes) {
      const { file, before, after } = change;
      if (fs.readFileSync(file, 'utf8') !== before) throw new Error('Settings changed during setup');
      fs.writeFileSync(file, after, 'utf8');
      written.push(change);
      if (fs.readFileSync(file, 'utf8') !== after) throw new Error('Write verification failed');
    }
  } catch (err) {
    for (const { file, before, after } of written.reverse()) {
      if (fs.readFileSync(file, 'utf8') === after) fs.writeFileSync(file, before);
    }
    throw err;
  }
  console.log('Updated ' + written.length + ' settings file(s). No credentials printed.');
} else {
  console.log('Pending updates: ' + changes.length);
  if (verify && changes.length) process.exitCode = 1;
}
