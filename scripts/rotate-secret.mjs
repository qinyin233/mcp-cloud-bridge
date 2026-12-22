import crypto from 'node:crypto';
import { applySettings, readSettings } from './settings.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, maskSecret } from '../src/config.mjs';

const configPath = process.env.MCP_BRIDGE_CONFIG
  ? path.resolve(process.env.MCP_BRIDGE_CONFIG)
  : path.join(PROJECT_ROOT, 'config.json');

if (!fs.existsSync(configPath)) {
  console.error(`Config file not found: ${configPath}`);
  process.exit(1);
}

const original = readSettings(configPath);
const cfg = JSON.parse(original);
const idx = process.argv.indexOf('--provider');
const provider = idx >= 0 && process.argv[idx + 1]
  ? process.argv[idx + 1].trim().toLowerCase()
  : (cfg.defaultProvider || Object.keys(cfg.providers || {})[0]);

if (!provider || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(provider) || !Object.hasOwn(cfg.providers ?? {}, provider)) {
  console.error(`Unknown provider "${provider}". Available: ${Object.keys(cfg.providers || {}).join(', ')}`);
  process.exit(1);
}

const previous = cfg.providers[provider].secret;
if (!/^[0-9a-f]{64}$/i.test(previous)) throw Error('Missing or invalid provider key. Run setup-auth first.');
const oldMasked = maskSecret(previous);
const nextSecret = crypto.randomBytes(32).toString('hex');
cfg.providers[provider].secret = nextSecret;

const changes = [{ file: configPath, before: original, after: JSON.stringify(cfg, null, 2) + '\n' }];
const cfConfigPath = path.join(PROJECT_ROOT, 'cloudflared', 'config.yml');
if (fs.existsSync(cfConfigPath)) {
  const before = readSettings(cfConfigPath);
  const lines = before.split('\n');
  const prefix = '^/' + provider + '/';
  const route = secret => prefix + secret + '/mcp$';
  function locate(expected) {
    let ingress = false, index = -1;
    for (const [i, line] of lines.entries()) {
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      if (/^ingress:\s*(?:#.*)?$/.test(line)) { ingress = true; continue; }
      if (/^[^\s-]/.test(line)) ingress = false;
      if (!ingress) continue;
      const active = /^\s*(?:-\s*)?path\s*:\s*(["']?)([^"'\s#]+)\1\s*(?:#.*)?$/.exec(line);
      if (!active?.[2].startsWith(prefix)) continue;
      if (index !== -1 || active[2] !== route(expected)) throw Error('Ambiguous or stale provider route. No changes made.');
      index = i;
    }
    if (index < 0) throw Error('No matching ingress route in cloudflared/config.yml. No changes made.');
    return index;
  }
  const match = locate(previous);
  lines[match] = lines[match].replace(route(previous), route(nextSecret));
  if (locate(nextSecret) !== match) throw Error('Updated route verification failed');
  changes.push({file: cfConfigPath, before, after: lines.join('\n')});
}
applySettings(changes);
if (changes.length > 1) console.log('Synchronized ' + cfConfigPath);

console.log(`Provider secret rotated successfully for "${provider}".`);
console.log(`  Config : ${configPath}`);
console.log(`  Old    : ${oldMasked}`);
console.log(`  New    : ${maskSecret(nextSecret)} (inspect config.json locally to copy full value)`);
console.log('Next steps:');
console.log('  1. Restart the local bridge and tunnel services.');
console.log(`  2. Update the remote MCP connector URL for "${provider}" and re-subscribe events.`);
