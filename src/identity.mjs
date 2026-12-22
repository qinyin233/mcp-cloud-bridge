import fs from 'node:fs';
import net from 'node:net';
import { timingSafeEqualStr } from './db.mjs';
import { ipMatchesCidr, isLoopbackIp } from './security.mjs';
import { isValidWebhookHostPattern } from './webhooks.mjs';

const PROVIDER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isValidProviderName(name) {
  return typeof name === 'string' && PROVIDER_NAME_RE.test(name);
}

export function principalFor(provider) {
  return String(provider || 'default');
}

function validateCidrList(list, label) {
  if (
    !Array.isArray(list) ||
    !list.length ||
    list.some((cidr) => {
      if (typeof cidr !== 'string' || !/^[a-f0-9:.]+\/[1-9][0-9]{0,2}$/i.test(cidr)) return true;
      const address = cidr.split('/')[0];
      return !net.isIP(address) || !ipMatchesCidr(address, cidr);
    })
  ) {
    throw new Error('Missing or invalid egress CIDRs for ' + label);
  }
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
  for (const [name, key] of local) register(key, `localTokens.${name}`);

  const providerEntries = Object.entries(config.providers || {});
  if (!providerEntries.length) {
    throw new Error('Missing providers configuration. Configure at least one remote provider.');
  }

  const enabledProviders = new Map();
  const configuredProviders = [];

  for (const [name, settings] of providerEntries) {
    if (!isValidProviderName(name)) {
      throw new Error(`Invalid provider name "${name}": use lowercase alphanumeric, hyphen, or underscore.`);
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error(`Invalid settings object for provider "${name}".`);
    }
    register(settings.secret, `providers.${name}.secret`);
    configuredProviders.push(name);
    if (settings.allowedWebhookHosts !== undefined) {
      if (
        !Array.isArray(settings.allowedWebhookHosts) ||
        settings.allowedWebhookHosts.some((p) => !isValidWebhookHostPattern(p))
      ) {
        throw new Error(`Invalid allowedWebhookHosts pattern for provider "${name}".`);
      }
    }
    if (settings.enabled === true) {
      enabledProviders.set(name, settings.secret);
    }
  }

  if (enabledProviders.size === 0) {
    throw new Error('No remote providers are enabled. Enable at least one entry in config.providers.');
  }

  if (config.defaultProvider) {
    if (!enabledProviders.has(config.defaultProvider)) {
      throw new Error(`defaultProvider "${config.defaultProvider}" is not enabled in config.providers.`);
    }
  } else {
    config.defaultProvider = enabledProviders.keys().next().value;
  }

  if (config.security?.allowedWebhookHosts !== undefined) {
    const map = config.security.allowedWebhookHosts;
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw new Error('security.allowedWebhookHosts must be an object keyed by provider.');
    }
    for (const [name, list] of Object.entries(map)) {
      if (!configuredProviders.includes(name)) {
        throw new Error('Unknown provider in security.allowedWebhookHosts: ' + name);
      }
      if (!Array.isArray(list) || list.some((p) => !isValidWebhookHostPattern(p))) {
        throw new Error('Invalid security.allowedWebhookHosts pattern for provider: ' + name);
      }
    }
  }

  config.configuredProviders = configuredProviders;
  config.enabledProviders = enabledProviders;
  config.redactions = [...seen];

  if (config.security.trustLocalProxy === false && (config.publicBaseUrl || config.security.expectedPublicHost)) {
    throw new Error('Public deployments require the reverse-proxy / Cloudflare proxy and provider egress checks.');
  }

  if (config.security.trustLocalProxy !== false) {
    if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(config.security.expectedPublicHost || '')) {
      throw new Error('A public hostname is required for the tunneled remote listener.');
    }
    const feed = testEgress ?? JSON.parse(fs.readFileSync(new URL('../deploy/egress.json', import.meta.url), 'utf8'));
    const resolvedEgress = {};
    for (const name of enabledProviders.keys()) {
      const settings = config.providers[name];
      const list = Array.isArray(settings.egressCidrs)
        ? settings.egressCidrs
        : feed[settings.egressKey || name];
      validateCidrList(list, name);
      resolvedEgress[name] = list;
    }
    config.egress = resolvedEgress;
  }
}

export function authenticateLocal(req, config) {
  const match = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '');
  if (!match) return null;
  return Object.entries(config.localTokens).find(([, key]) => timingSafeEqualStr(key, match[1]))?.[0] || null;
}

export function authorizeRemote(req, reqPath, config, ip) {
  const match = /^\/([a-z0-9][a-z0-9_-]{0,31})\/(?:([a-f0-9]{64})\/)?mcp\/?$/i.exec(reqPath);
  if (!match) return null;
  const provider = match[1].toLowerCase();
  const pathSecret = match[2];
  const secret = config.enabledProviders.get(provider);
  if (!secret) return null;
  if (config.egress && !config.egress[provider].some((cidr) => ipMatchesCidr(ip, cidr))) return null;
  let credential = pathSecret;
  if (!credential && config.security.allowBearerRoute === true) {
    credential = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '')?.[1];
  }
  if (!timingSafeEqualStr(secret, credential)) return null;
  return { provider, principal: principalFor(provider) };
}
