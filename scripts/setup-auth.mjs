import crypto from 'node:crypto';
import { applySettings, pendingSettings, readSettings } from './settings.mjs';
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
  fs.writeFileSync(configPath, template, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  console.log(`Initialized ${configPath} from config.example.json.`);
}

const original = readSettings(configPath);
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

// Only edit an unambiguous single-line TOML URL assignment in our own server table.
function injectToml(text, name, field, bearer) {
  const server = 'mcp_servers.mcp-cloud-bridge';
  const lines = text.split('\n');
  const header = field + ' = { Authorization = "' + bearer + '" }';
  function inspect(rows) {
    let seen = false, inside = false, anchor = -1, hasHeader = false;
    for (const [i, raw] of rows.entries()) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (/"""|'''/.test(line)) throw Error(name + ': cannot safely edit multiline TOML');
      if (line.startsWith('[')) {
        const table = /^\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
        const key = table?.[1].replace(/\s+/g, '').replace(/['"]/g, '');
        inside = key === server;
        if (inside && seen) throw Error(name + ': ambiguous server table');
        if (key?.startsWith(server + '.') && /^(?:http_headers|headers|env_http_headers)$/.test(key.slice(server.length+1)))
          throw Error(name + ': existing header table');
        if (inside) seen = true;
        continue;
      }
      if (!inside) continue;
      const assignment = /^(["']?)([\w-]+)\1\s*=\s*(.*)$/.exec(line);
      if (!assignment) throw Error(name + ': ambiguous server setting');
      const [, , key, value] = assignment;
      if (key === 'url') {
        const endpoint = /^(["'])([^"']+)\1\s*(?:#.*)?$/.exec(value);
        if (anchor !== -1 || endpoint?.[2] !== url) throw Error(name + ': unexpected or duplicate URL');
        anchor = i;
      }
      if (['http_headers','headers','bearer_token_env_var','env_http_headers'].includes(key)) {
        if (hasHeader || line !== header) throw Error(name + ': existing headers, refusing to overwrite');
        hasHeader = true;
      }
    }
    if (anchor === -1) throw Error(name + ': no active URL in server table');
    return { anchor, hasHeader };
  }
  const { anchor, hasHeader } = inspect(lines);
  if (hasHeader) return text;
  const end = text.includes('\r\n') ? '\r' : '';
  if (anchor === lines.length - 1) lines[anchor] += end;
  lines.splice(anchor + 1, 0, header + (anchor === lines.length - 1 ? '' : end));
  if (!inspect(lines).hasHeader) throw Error(name + ': settings mismatch');
  return lines.join('\n');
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
  changes.push({ file, before, after });
  console.log(name + (before === after ? ' OK' : ' pending'));
}

if (!Object.keys(config.localTokens).length) {
  config.localTokens.default = freshKey();
}

checkIdentities(loadConfig({ ...config, configPath }));

changes.unshift({
  file: configPath, before: original,
  after: isDeepStrictEqual(config, JSON.parse(original)) ? original : JSON.stringify(config, null, 2) + '\n',
});
if (install && !verify) {
  const updated = applySettings(changes);
  console.log('Updated ' + updated + ' settings file(s). No credentials printed.');
} else {
  const pending = pendingSettings(changes);
  console.log('Pending updates including permissions: ' + pending.length);
  if (verify && pending.length) process.exitCode = 1;
}
