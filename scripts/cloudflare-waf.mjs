import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, loadConfig } from '../src/config.mjs';
import { checkIdentities } from '../src/identity.mjs';
import { buildRules } from '../src/waf.mjs';
import { applySettings, readSettings } from './settings.mjs';

const configPath = process.env.DOT_BRIDGE_CONFIG
  ? path.resolve(process.env.DOT_BRIDGE_CONFIG)
  : path.join(PROJECT_ROOT, 'config.json');

const config = loadConfig({ configPath, skipPersistConfig: true });
checkIdentities(config);
const rules = buildRules(config);
const outDir = path.join(PROJECT_ROOT, 'cloudflared');
fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
if (!fs.lstatSync(outDir).isDirectory()) throw new Error('Expected a real cloudflared directory.');
const preview = path.join(outDir, 'waf-rules.json');
applySettings([{
  file: preview,
  before: fs.existsSync(preview) ? readSettings(preview) : null,
  after: JSON.stringify(rules, null, 2) + '\n',
}]);
console.log('Generated cloudflared/waf-rules.json, lengths:', rules.map((r) => r.expression.length));
if (!process.argv.includes('--apply')) process.exit(0);

const { CLOUDFLARE_ZONE_ID: zone, CLOUDFLARE_API_TOKEN: token } = process.env;
if (!/^[a-f0-9]{32}$/i.test(zone || '') || !token) {
  throw new Error('Set CLOUDFLARE_ZONE_ID and a scoped Zone WAF Edit CLOUDFLARE_API_TOKEN.');
}

const phase = 'http_request_firewall_custom';
const entry = '/phases/' + phase + '/entrypoint';

async function api(endpoint, method = 'GET', body) {
  const res = await fetch('https://api.cloudflare.com/client/v4/zones/' + zone + '/rulesets' + endpoint, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  if (res.status === 404 && method === 'GET') return null;
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error('Cloudflare HTTP ' + res.status + ', codes ' + data.errors?.map((e) => e.code).join(','));
  }
  return data.result;
}

const same = (a, b) => a?.action === b.action && a.enabled && a.expression === b.expression;
const existing = await api(entry);
if (!existing) {
  await api('', 'POST', { name: 'Custom rules', kind: 'zone', phase, rules });
} else {
  const current = existing.rules || [];
  const prefix = 'dot-bridge ' + config.security.expectedPublicHost.toLowerCase() + ' ';
  const owned = current.filter((r) => r.description?.startsWith(prefix));
  if (
    owned.some((r) => r.action !== 'block' || !rules.some((x) => x.description === r.description)) ||
    new Set(owned.map((r) => r.description)).size !== owned.length
  ) {
    throw new Error('Conflicting or stale bridge rules. Review manually. No rules removed.');
  }
  const contiguous =
    owned.length === rules.length &&
    current.slice(0, rules.length).every((rule) => owned.includes(rule));
  for (const rule of rules.toReversed()) {
    const found = owned.find((r) => r.description === rule.description);
    if (contiguous && same(found, rule)) continue;
    const base = '/' + existing.id + '/rules';
    await api(found ? base + '/' + found.id : base, found ? 'PATCH' : 'POST', {
      ...rule,
      position: { index: 1 },
    });
  }
}

const latest = await api(entry);
const first = latest?.rules?.slice(0, rules.length) || [];
if (!rules.every((rule) => first.some((r) => r.description === rule.description && same(r, rule)))) {
  throw new Error('WAF verification failed. Check rule order and account limits.');
}
console.log('Verified active zone rules:', first.length);
