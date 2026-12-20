import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { timingSafeEqualStr } from './db.mjs';

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
const FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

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
  const providerCfg = config?.providers?.[provider];
  if (Array.isArray(providerCfg?.allowedWebhookHosts)) {
    return providerCfg.allowedWebhookHosts;
  }
  const securityOverride = config?.security?.allowedWebhookHosts?.[provider];
  if (Array.isArray(securityOverride)) {
    return securityOverride;
  }
  return [];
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
  const parsed = new URL(urlStr);
  const host = parsed.hostname.toLowerCase();
  if (allowLocalWebhook && isLoopbackHost(host)) {
    return;
  }
  if (net.isIP(host.replace(/^\[|\]$/g, '')) !== 0) {
    if (isPrivateOrLocalHost(host)) {
      throw createPolicyError(`Callback host "${host}" is not allowed (private/local address).`);
    }
    return;
  }
  const records = await lookupFn(host, { all: true, verbatim: true });
  const list = Array.isArray(records) ? records : records ? [records] : [];
  for (const rec of list) {
    const addr = typeof rec === 'string' ? rec : rec?.address;
    if (addr && isPrivateOrLocalHost(addr)) {
      throw createPolicyError(`Callback host "${host}" resolved to disallowed private/local address "${addr}".`);
    }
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
  await assertPublicCallbackResolution(validatedUrl, { allowLocalWebhook, lookupFn });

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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(validatedUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': String(timestampSec),
        'webhook-signature': signature,
        'X-MCP-Subscription-Id': subscriptionId,
      },
      body: rawBody,
      signal: controller.signal,
    });

    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel?.().catch(() => {});
      throw createPolicyError(`Challenge callback redirect blocked (HTTP ${res.status}).`);
    }

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Challenge callback returned HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Challenge callback did not return valid JSON.');
    }

    if (!parsed || typeof parsed.challenge !== 'string' || !timingSafeEqualStr(parsed.challenge, challenge)) {
      throw new Error('Challenge callback response did not echo the expected challenge value.');
    }

    return { ok: true, httpStatus: res.status };
  } finally {
    clearTimeout(timer);
  }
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
  const totalAttempts = Math.max(1, Number(maxRetries) || 1);

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    try {
      await assertPublicCallbackResolution(validatedUrl, { allowLocalWebhook, lookupFn });
    } catch (err) {
      if (err?.webhookPolicyBlocked) {
        return {
          eventId,
          ok: false,
          httpStatus: null,
          attempts: attempt,
          error: err.message,
          blocked: true,
        };
      }
      lastError = String(err?.message || err);
      if (attempt < totalAttempts) {
        await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt - 1)));
      }
      continue;
    }

    const timestampSec = Math.floor(Date.now() / 1000);
    const signature = signStandardWebhook({
      secret: subscription.secret,
      webhookId: eventId,
      timestampSec,
      rawBody,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(validatedUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          'webhook-id': eventId,
          'webhook-timestamp': String(timestampSec),
          'webhook-signature': signature,
          'X-MCP-Subscription-Id': subscription.id,
        },
        body: rawBody,
        signal: controller.signal,
      });
      lastStatus = res.status;
      if (res.status >= 300 && res.status < 400) {
        res.body?.cancel?.().catch(() => {});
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
      const errBody = (await res.text()).slice(0, 300);
      lastError = `HTTP ${res.status}: ${errBody}`;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        return { eventId, ok: false, httpStatus: res.status, attempts: attempt, error: lastError, blocked: false };
      }
    } catch (err) {
      lastError = err?.name === 'AbortError' ? `Timeout after ${timeoutMs}ms` : String(err?.message || err);
    } finally {
      clearTimeout(timer);
    }

    if (attempt < totalAttempts) {
      await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt - 1)));
    }
  }

  return { eventId, ok: false, httpStatus: lastStatus, attempts: totalAttempts, error: lastError, blocked: false };
}
