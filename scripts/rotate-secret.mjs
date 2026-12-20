import crypto from 'node:crypto';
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

const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const idx = process.argv.indexOf('--provider');
const provider = idx >= 0 && process.argv[idx + 1]
  ? process.argv[idx + 1].trim().toLowerCase()
  : (cfg.defaultProvider || Object.keys(cfg.providers || {})[0]);

if (!provider || !cfg.providers?.[provider]) {
  console.error(`Unknown provider "${provider}". Available: ${Object.keys(cfg.providers || {}).join(', ')}`);
  process.exit(1);
}

const oldMasked = maskSecret(cfg.providers[provider].secret);
const nextSecret = crypto.randomBytes(32).toString('hex');
cfg.providers[provider].secret = nextSecret;

fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', {
  encoding: 'utf8',
  mode: 0o600,
});

const cfConfigPath = path.join(PROJECT_ROOT, 'cloudflared', 'config.yml');
if (fs.existsSync(cfConfigPath)) {
  const yml = fs.readFileSync(cfConfigPath, 'utf8');
  const pattern = new RegExp(`path:\\s*\\^\\/${provider}\\/[^/]+\\/mcp\\$`, 'g');
  const updatedYml = yml.replace(pattern, `path: ^/${provider}/${nextSecret}/mcp$`);
  fs.writeFileSync(cfConfigPath, updatedYml, 'utf8');
  console.log(`  Synced : ${cfConfigPath}`);
}

console.log(`Provider secret rotated successfully for "${provider}".`);
console.log(`  Config : ${configPath}`);
console.log(`  Old    : ${oldMasked}`);
console.log(`  New    : ${maskSecret(nextSecret)} (inspect config.json locally to copy full value)`);
console.log('Next steps:');
console.log('  1. Restart the local bridge and tunnel services.');
console.log(`  2. Update the remote MCP connector URL for "${provider}" and re-subscribe events.`);
