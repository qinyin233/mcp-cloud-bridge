import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { timingSafeEqualStr } from './db.mjs';

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
const FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export const DEFAULT_ALLOWED_WEBHOOK_HOSTS = Object.freeze({
  dot: Object.freeze(['connectors.api.openai.com']),
  claude: Object.freeze([]),
  grok: Object.freeze([]),
});

function createPolicyError(message) {
  return Object.assign(new Error(message), { webhookPolicyBlocked: true });
}

export function isValidWebhookHostPattern(pattern) {
  if (typeof pattern !== 'string' || pattern !== pattern.trim()) return false;
  const trimmed = pattern.toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith('*.')) {
    const suffix = trimmed.slice(2);
    return FQDN_RE.test(suffix) && net.isIP(suffix) === 0;
  }
  return FQDN_RE.test(trimmed) && net.isIP(trimmed) === 0;
}

export function hostMatchesAllowedPattern(host, pattern) {
  if (typeof host !== 'string' || typeof pattern !== 'string') return false;
  const normalizedHost = host.trim().toLowerCase();
  const normalizedPattern = pattern.trim().toLowerCase();
  if (!normalizedHost || !isValidWebhookHostPattern(normalizedPattern)) return false;
  if (normalizedPattern.startsWith('*.')) {
    const suffix = normalizedPattern.slice(2);
    return normalizedHost.endsWith('.' + suffix) && normalizedHost.length > suffix.length + 1;
  }
  return normalizedHost === normalizedPattern;
}

export function getAllowedWebhookHosts(config, provider) {
  const configured = config?.security?.allowedWebhookHosts;
  if (configured && Object.prototype.hasOwnProperty.call(configured, provider) && Array.isArray(configured[provider])) {
    return configured[provider];
  }
  const fallback = DEFAULT_ALLOWED_WEBHOOK_HOSTS[provider];
  return Array.isArray(fallback) ? [...fallback] : [];
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function deriveSubscriptionId({ principal = 'default', callbackUrl, eventName, argumentsObj = {} }) {
  const input = canonicalJson({
    principal,
    callbackUrl,
    eventName,
    arguments: argumentsObj || {},
  });
  const digest = crypto.createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 24);
  return `sub_${digest}`;
}

export function decodeWhsecSecret(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) {
    throw new Error('Webhook signing secret must start with "whsec_".');
  }
  const b64 = secret.slice('whsec_'.length);
  if (!b64) {
    throw new Error('Webhook signing secret has empty key material.');
  }
  const keyBytes = Buffer.from(b64, 'base64');
  if (keyBytes.length < 16 || keyBytes.length > 128) {
    throw new Error(`Invalid webhook secret byte length (${keyBytes.length}); expected 24-64 bytes.`);
  }
  return keyBytes;
}

function isLoopbackHost(host) {
  const clean = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

export function validateCallbackUrl(
  urlStr,
  { allowLocalWebhook = false, allowedHosts = null, provider = null } = {}
) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) {
    throw createPolicyError('Invalid callback URL.');
  }
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw createPolicyError('Invalid callback URL.');
  }

  if (parsed.username || parsed.password) {
    throw createPolicyError('Callback URL must not contain embedded credentials.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host.endsWith('.')) {
    throw createPolicyError(`Callback host "${host}" is not valid.`);
  }

  const isLoopback = isLoopbackHost(host);
  if (allowLocalWebhook && isLoopback && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return parsed.toString();
  }

  if (parsed.protocol !== 'https:') {
    throw createPolicyError('Callback URL must use HTTPS.');
  }

  if (parsed.port && parsed.port !== '443') {
    throw createPolicyError(`Callback URL port "${parsed.port}" is not allowed (must use default HTTPS port 443).`);
  }

  if (isPrivateOrLocalHost(host)) {
    throw createPolicyError(`Callback host "${host}" is not allowed (private/local address).`);
  }

  if (allowedHosts !== null && allowedHosts !== undefined) {
    const scope = provider ? ` for provider "${provider}"` : '';
    if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) {
      throw createPolicyError(`Callback host "${host}" is not allowed (no allowedWebhookHosts configured${scope}).`);
    }
    const matched = allowedHosts.some((pattern) => hostMatchesAllowedPattern(host, pattern));
    if (!matched) {
      throw createPolicyError(`Callback host "${host}" is not in allowedWebhookHosts${scope}.`);
    }
  }

  return parsed.toString();
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  if (parts[0] >= 224) return true;
  return false;
}

function extractMappedIpv4FromIpv6(cleanIpv6) {
  const lower = cleanIpv6.toLowerCase();
  const dotted = /^(?:(?:0{1,4}:){5}|::)ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted && net.isIP(dotted[1]) === 4) {
    return dotted[1];
  }
  const hexPair = /^(?:(?:0{1,4}:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexPair) {
    const hi = parseInt(hexPair[1], 16);
    const lo = parseInt(hexPair[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function isPrivateOrLocalHost(host) {
  const clean = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (
    clean === 'localhost' ||
    clean.endsWith('.localhost') ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal')
  ) {
    return true;
  }
  const ipVer = net.isIP(clean);
  if (ipVer === 4) {
    return isPrivateIpv4(clean);
  }
  if (ipVer === 6) {
    const mapped = extractMappedIpv4FromIpv6(clean);
    if (mapped) return isPrivateIpv4(mapped);
    if (
      clean === '::1' ||
      clean === '::' ||
      clean.startsWith('fc') ||
      clean.startsWith('fd') ||
      /^fe[89ab]/i.test(clean) ||
      clean.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }
  return false;
}

export async function assertPublicCallbackResolution(
  urlStr,
  { allowLocalWebhook = false, lookupFn = dns.promises.lookup } = {}
) {
  const host = new URL(urlStr).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (allowLocalWebhook && isLoopbackHost(host)) {
    return [{ address: host === 'localhost' ? '127.0.0.1' : host, family: host === '::1' ? 6 : 4 }];
  }
  const records = net.isIP(host) ? [host] : await lookupFn(host, { all: true, verbatim: true });
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (!list.length) throw createPolicyError('Callback DNS returned no addresses.');
  return list.map(rec => {
    const address = typeof rec === 'string' ? rec : rec?.address;
    const family = typeof address === 'string' ? net.isIP(address) : 0;
    if (!family || address.includes('%')) throw createPolicyError('Callback DNS returned an invalid address.');
    if (isPrivateOrLocalHost(address)) {
      throw createPolicyError(`Callback host "${host}" resolved to disallowed private/local address "${address}".`);
    }
    return { address, family };
  });
}

// One budget covers resolution, connect, TLS and reading. Preserve Host, SNI
// and certificate checks on the original URL. Never resolve a second time or
// borrow an existing connection with a different set of approved addresses.
async function postWebhook(url, { headers, body, timeoutMs, allowLocalWebhook, lookupFn, challenge = false }) {
  const controller = new AbortController();
  const { signal } = controller;
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 120000) : 15000;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timeout after ${budget}ms`));
      controller.abort();
    }, budget);
  });
  try {
    const records = await Promise.race([
      assertPublicCallbackResolution(url, { allowLocalWebhook, lookupFn }), deadline,
    ]);
    const transport = new URL(url).protocol === 'https:' ? https : http;
    const result = new Promise((resolve, reject) => {
      const req = transport.request(url, {
        method: 'POST', agent: false, signal,
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
        lookup(_host, opts, done) {
          if (opts.all) done(null, records);
          else done(null, records[0].address, records[0].family);
        },
      }, res => {
        const status = res.statusCode;
        const ok = status >= 200 && status < 300;
        res.on('error', reject);
        // Never retain callback errors (they may contain credentials).
        if (!challenge || !ok) {
          resolve({ status, ok });
          res.destroy();
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > 65536) {
            reject(new Error('Challenge response exceeds 64 KiB limit.'));
            res.destroy();
          } else chunks.push(chunk);
        });
        res.on('end', () => resolve({ status, ok, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.once('error', reject);
      req.end(body);
    });
    return await Promise.race([result, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function signStandardWebhook({ secret, webhookId, timestampSec, rawBody }) {
  const keyBytes = decodeWhsecSecret(secret);
  const signingInput = `${webhookId}.${timestampSec}.${rawBody}`;
  const mac = crypto.createHmac('sha256', keyBytes).update(signingInput, 'utf8').digest('base64');
  return `v1,${mac}`;
}

export function verifyStandardWebhookSignature({ secret, webhookId, timestampSec, rawBody, signatureHeader }) {
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  const expected = signStandardWebhook({ secret, webhookId, timestampSec, rawBody });
  const candidates = signatureHeader.split(/\s+/).filter(Boolean);
  return candidates.some((candidate) => timingSafeEqualStr(candidate, expected));
}

export async function verifyWebhookChallenge({
  callbackUrl,
  secret,
  subscriptionId,
  timeoutMs = 15000,
  allowLocalWebhook = false,
  allowedHosts = null,
  provider = null,
  lookupFn = dns.promises.lookup,
}) {
  const validatedUrl = validateCallbackUrl(callbackUrl, { allowLocalWebhook, allowedHosts, provider });
  decodeWhsecSecret(secret);

  const challenge = crypto.randomBytes(24).toString('base64url');
  const webhookId = `msg_${crypto.randomUUID().replace(/-/g, '')}`;
  const timestampSec = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    type: 'verification',
    challenge,
  });
  const signature = signStandardWebhook({
    secret,
    webhookId,
    timestampSec,
    rawBody,
  });

  const res = await postWebhook(validatedUrl, {
      timeoutMs, allowLocalWebhook, lookupFn, challenge: true,
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': String(timestampSec),
        'webhook-signature': signature,
        'X-MCP-Subscription-Id': subscriptionId,
      },
      body: rawBody,
  });
  if (res.status >= 300 && res.status < 400) {
    throw createPolicyError(`Challenge callback redirect blocked (HTTP ${res.status}).`);
  }
  if (!res.ok) throw new Error(`Challenge callback returned HTTP ${res.status}.`);
  let parsed;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    throw new Error('Challenge callback did not return valid JSON.');
  }
  if (!parsed || typeof parsed.challenge !== 'string' || !timingSafeEqualStr(parsed.challenge, challenge)) {
    throw new Error('Challenge callback response did not echo the expected challenge value.');
  }
  return { ok: true, httpStatus: res.status };
}

export async function deliverWebhookEvent({
  subscription,
  eventName,
  data,
  cursor = null,
  timeoutMs = 15000,
  maxRetries = 3,
  allowLocalWebhook = false,
  allowedHosts = null,
  provider = null,
  lookupFn = dns.promises.lookup,
}) {
  const eventId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
  let validatedUrl;
  try {
    validatedUrl = validateCallbackUrl(subscription.callbackUrl, { allowLocalWebhook, allowedHosts, provider });
  } catch (err) {
    return {
      eventId,
      ok: false,
      httpStatus: null,
      attempts: 0,
      error: err?.message || String(err),
      blocked: Boolean(err?.webhookPolicyBlocked),
    };
  }

  const payload = {
    eventId,
    name: eventName,
    timestamp: new Date().toISOString(),
    data,
    cursor,
  };
  const rawBody = JSON.stringify(payload);
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_WEBHOOK_BODY_BYTES) {
    throw new Error(`Webhook payload exceeds 256 KiB limit (${Buffer.byteLength(rawBody, 'utf8')} bytes).`);
  }

  let lastStatus = null;
  let lastError = null;
  const totalAttempts = Math.min(8, Math.max(1, Math.floor(Number(maxRetries)) || 1));

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    const timestampSec = Math.floor(Date.now() / 1000);
    const signature = signStandardWebhook({
      secret: subscription.secret,
      webhookId: eventId,
      timestampSec,
      rawBody,
    });

    try {
      const res = await postWebhook(validatedUrl, {
        timeoutMs, allowLocalWebhook, lookupFn,
        headers: {
          'Content-Type': 'application/json',
          'webhook-id': eventId,
          'webhook-timestamp': String(timestampSec),
          'webhook-signature': signature,
          'X-MCP-Subscription-Id': subscription.id,
        },
        body: rawBody,
      });
      lastStatus = res.status;
      if (res.status >= 300 && res.status < 400) {
        return {
          eventId,
          ok: false,
          httpStatus: res.status,
          attempts: attempt,
          error: `Webhook redirect blocked (HTTP ${res.status}).`,
          blocked: true,
        };
      }
      if (res.ok) {
        return { eventId, ok: true, httpStatus: res.status, attempts: attempt, error: null, blocked: false };
      }
      lastError = `HTTP ${res.status}`;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        return { eventId, ok: false, httpStatus: res.status, attempts: attempt, error: lastError, blocked: false };
      }
    } catch (err) {
      lastError = String(err?.message || err);
      if (err?.webhookPolicyBlocked) {
        return { eventId, ok: false, httpStatus: null, attempts: attempt, error: lastError, blocked: true };
      }
    }

    if (attempt < totalAttempts) {
      await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt - 1)));
    }
  }

  return { eventId, ok: false, httpStatus: lastStatus, attempts: totalAttempts, error: lastError, blocked: false };
}
