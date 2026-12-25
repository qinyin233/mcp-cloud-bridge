import fs from 'node:fs';
import net from 'node:net';
import { timingSafeEqualStr } from './db.mjs';
import { ipMatchesCidr, isLoopbackIp } from './security.mjs';
import { isValidWebhookHostPattern } from './webhooks.mjs';

export const PROVIDERS = ['dot', 'claude', 'grok'];

// Retain the original Dot subscription identity, so refresh keeps its ID.
export function principalFor(provider) {
  return provider === 'dot' ? 'dot-path-secret' : provider;
}

export function checkIdentities(config, testEgress) {
  if (!isLoopbackIp(config.host)) throw new Error('The bridge must bind to loopback.');
  if (config.allowedWorkspaceRoots !== undefined && (!Array.isArray(config.allowedWorkspaceRoots) ||
      config.allowedWorkspaceRoots.some(root => typeof root !== 'string' || !root.trim()))) {
    throw new Error('allowedWorkspaceRoots must be an array of non-empty directory paths.');
  }
  const seen = new Set();
  function register(key, name) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/i.test(key) || seen.has(key)) {
      throw new Error('Missing, malformed or duplicate bridge credential: ' + name);
    }
    seen.add(key);
  }
  const local = Object.entries(config.localTokens || {});
  if (!local.length) throw new Error('Missing localTokens. Run npm run setup-auth.');
  for (const [name, key] of local) register(key, name);
  register(config.bridgeSecret, 'dot');
  const providers = new Map([['dot', config.bridgeSecret]]);
  for (const [name, settings] of Object.entries(config.providers || {})) {
    if (!['claude', 'grok'].includes(name)) throw new Error('Unknown provider configuration.');
    register(settings.secret, name);
    if (settings.enabled === true) providers.set(name, settings.secret);
  }
  if (config.defaultProvider != null && !providers.has(config.defaultProvider)) {
    throw new Error('defaultProvider must identify an enabled provider.');
  }
  config.defaultProvider ??= 'dot';
  config.enabledProviders = providers;
  config.redactions = [...seen];
  const webhookHosts = config.security?.allowedWebhookHosts;
  if (webhookHosts !== undefined) {
    if (!webhookHosts || typeof webhookHosts !== 'object' || Array.isArray(webhookHosts)) {
      throw new Error('security.allowedWebhookHosts must be an object keyed by provider.');
    }
    for (const [name, list] of Object.entries(webhookHosts)) {
      if (!PROVIDERS.includes(name)) {
        throw new Error('Unknown provider in security.allowedWebhookHosts: ' + name);
      }
      if (!Array.isArray(list) || list.some((pattern) => !isValidWebhookHostPattern(pattern))) {
        throw new Error('Invalid security.allowedWebhookHosts pattern for provider: ' + name);
      }
    }
  }
  if (config.security.trustLocalProxy === false && (config.publicBaseUrl || config.security.expectedPublicHost)) {
    throw new Error('Public deployments require the Cloudflare proxy and provider egress checks.');
  }
  if (config.security.trustLocalProxy !== false) {
    if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(config.security.expectedPublicHost || '')) {
      throw new Error('A public hostname is required for the Cloudflare listener.');
    }
    const ranges = testEgress ?? JSON.parse(fs.readFileSync(new URL('../deploy/egress.json', import.meta.url), 'utf8'));
    for (const name of providers.keys()) {
      const list = ranges[name];
      if (!Array.isArray(list) || !list.length || list.some(cidr => {
        if (typeof cidr !== 'string' || !/^[a-f0-9:.]+\/[1-9][0-9]{0,2}$/i.test(cidr)) return true;
        const address = cidr.split('/')[0];
        return !net.isIP(address) || !ipMatchesCidr(address, cidr);
      })) throw new Error('Missing or invalid egress CIDRs for ' + name);
    }
    config.egress = ranges;
  }
}

export function authenticateLocal(req, config) {
  const match = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '');
  if (!match) return null;
  return Object.entries(config.localTokens).find(([, key]) => timingSafeEqualStr(key, match[1]))?.[0] || null;
}

export function authorizeRemote(req, path, config, ip) {
  const match = /^\/(dot|claude|grok)\/(?:([a-f0-9]{64})\/)?mcp\/?$/i.exec(path);
  if (!match) return null;
  const [, provider, pathSecret] = match;
  const secret = config.enabledProviders.get(provider);
  if (!secret) return null;
  if (config.egress && !config.egress[provider].some(cidr => ipMatchesCidr(ip, cidr))) return null;
  let credential = pathSecret;
  if (!credential && config.security.allowBearerRoute === true) {
    credential = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '')?.[1];
  }
  if (!timingSafeEqualStr(secret, credential)) return null;
  return { provider, principal: principalFor(provider) };
}
