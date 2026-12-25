import crypto from 'node:crypto';
import { applySettings, pendingSettings, readSettings } from './settings.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { configureToml } from './client-toml.mjs';
import { verifyController } from './verify-controller.mjs';
import { PROJECT_ROOT, loadConfig } from '../src/config.mjs';
import { checkIdentities } from '../src/identity.mjs';

const configPath = process.env.DOT_BRIDGE_CONFIG
  ? path.resolve(process.env.DOT_BRIDGE_CONFIG)
  : path.join(PROJECT_ROOT, 'config.json');
const examplePath = path.join(PROJECT_ROOT, 'config.example.json');

const { values: { check: verify, install, client, live } } = parseArgs({ options: {
  check: { type: 'boolean' }, install: { type: 'boolean' },
  client: { type: 'string' }, live: { type: 'boolean' },
} });
if ((client !== undefined && client !== 'codex') || (verify && install) || (live && (!verify || client !== 'codex')))
  throw Error('Use --install or --check with optional --client codex. --live requires npm run check-codex.');
const setupCommand = client ? 'npm run setup-codex' : 'npm run setup-auth';
const original = fs.existsSync(configPath) ? readSettings(configPath) : null;
if (original === null && !install) {
  console.error('Config file not found. Run ' + setupCommand + ' to initialize it.');
  process.exit(1);
}
let config;
try {
  config = JSON.parse(original ?? fs.readFileSync(examplePath, 'utf8'));
} catch {
  throw Error('Cannot read the bridge configuration. Check the JSON syntax.');
}
if ('remotePort' in config && !('dotPort' in config))
  throw Error('Found a generic bridge configuration. Install Dot Bridge in a separate directory and use a fresh config.json.');
const freshKey = () => crypto.randomBytes(32).toString('hex');
const runtime = loadConfig({ ...config, configPath, skipPersistConfig: true });
const port = Number(runtime.localPort);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid local MCP port');
const host = runtime.host === '::1' ? '[::1]' : '127.0.0.1';
const url = 'http://' + host + ':' + port + '/agy/mcp';

const clients = [
  ['codex', '.codex/config.toml', 'http_headers'],
  ['grok', '.grok/config.toml', 'headers'],
  ['agents', '.agents/mcp.json'],
  ['claude', '.claude.json'],
  ['antigravity', '.gemini/config/mcp_config.json'],
  ['cursor', '.cursor/mcp.json'],
  ['vscode', path.join(process.platform === 'win32' ? process.env.APPDATA || path.join(os.homedir(), 'AppData/Roaming')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Application Support')
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Code/User/mcp.json')],
];

const changes = [];
config.localTokens ??= {};
config.providers ??= {};

if (!config.bridgeSecret || config.bridgeSecret.startsWith('REPLACE_WITH_')) config.bridgeSecret = freshKey();
for (const name of ['claude', 'grok']) {
  config.providers[name] ??= { enabled: false, secret: freshKey() };
}

function injectJson(text, name, bearer) {
  const doc = JSON.parse(text);
  const server = doc[name === 'vscode' ? 'servers' : 'mcpServers']?.['dot-bridge'];
  if (server?.url !== url) throw new Error(name + ': unexpected dot-bridge URL');
  if (server.headers?.Authorization === bearer) return text;
  if (server.headers) throw new Error(name + ': existing headers, refusing to overwrite');
  const anchor = /"dot-bridge"\s*:\s*\{/g;
  if (Array.from(text.matchAll(anchor)).length !== 1) throw new Error(name + ': ambiguous server entry');
  const after = text.replace(anchor, (match) => match + '"headers":' + JSON.stringify({ Authorization: bearer }) + ',');
  server.headers = { Authorization: bearer };
  if (!isDeepStrictEqual(doc, JSON.parse(after))) throw new Error(name + ': settings mismatch');
  return after;
}

for (const [name, relative, field] of clients) {
  if (client && client !== name) continue;
  const file = name === 'codex' && process.env.CODEX_HOME
    ? path.resolve(process.env.CODEX_HOME, 'config.toml')
    : path.resolve(os.homedir(), relative);
  const before = fs.existsSync(file) ? readSettings(file) : null;
  if (!client && !before?.includes(url)) continue;
  config.localTokens[name] ??= freshKey();
  const bearer = 'Bearer ' + config.localTokens[name];
  const after = field ? configureToml(before ?? '', name, field, url, bearer, Boolean(client)) : injectJson(before, name, bearer);
  if (!after.includes(bearer)) throw new Error(name + ': no matching entry');
  changes.push({ file, before, after });
  console.log(name + (before === after ? ' OK' : ' pending') + ' (' + url + ')');
}

if (!changes.length) {
  console.error('No recognized local MCP client at ' + url + '. The cloud worker cannot dispatch. For Codex run npm run setup-codex. For manual clients verify the local registration separately.');
  if (verify) process.exitCode = 1;
}

if (!Object.keys(config.localTokens).length) {
  config.localTokens.default = freshKey();
}

checkIdentities({ ...runtime, bridgeSecret: process.env.DOT_BRIDGE_SECRET || config.bridgeSecret,
  localTokens: config.localTokens, providers: config.providers });

changes.unshift({
  file: configPath, before: original,
  after: original !== null && isDeepStrictEqual(config, JSON.parse(original)) ? original : JSON.stringify(config, null, 2) + '\n',
});
if (install && !verify) {
  const updated = applySettings(changes);
  console.log('Updated ' + updated + ' settings file(s). No credentials printed.');
  if (client) console.log('Start or restart the bridge, run npm run check-codex -- --live, then reconnect Codex and find dot_dispatch.');
} else {
  const pending = pendingSettings(changes);
  console.log('Pending updates including permissions: ' + pending.length);
  if (verify && pending.length) {
    console.error('Local configuration incomplete. Run ' + setupCommand + ' and restart the bridge.');
    process.exitCode = 1;
  } else if (live) {
    await verifyController(url, config.localTokens.codex);
  }
}
