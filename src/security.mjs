import net from 'node:net';

export function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let ip = raw.trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  // Strip IPv6 zone id if any
  const pct = ip.indexOf('%');
  if (pct !== -1) ip = ip.slice(0, pct);
  return ip;
}

export function isLoopbackIp(raw) {
  const ip = normalizeIp(raw);
  return ip === '127.0.0.1' || ip === '::1';
}

export function extractClientIp(req, { trustLocalProxy = true } = {}) {
  const remote = normalizeIp(req.socket?.remoteAddress || '');
  if (trustLocalProxy && isLoopbackIp(remote)) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && net.isIP(normalizeIp(cfIp))) {
      return normalizeIp(cfIp);
    }
    return 'unknown';
  }
  return remote || 'unknown';
}

function ipv4ToBigInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return null;
  return (
    (BigInt(parts[0]) << 24n) |
    (BigInt(parts[1]) << 16n) |
    (BigInt(parts[2]) << 8n) |
    BigInt(parts[3])
  );
}

function ipv6ToBigInt(ip) {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];

  // Handle IPv4-mapped tail if present
  const expandV4Tail = (arr) => {
    if (arr.length > 0 && arr[arr.length - 1].includes('.')) {
      const v4 = ipv4ToBigInt(arr.pop());
      if (v4 === null) return null;
      arr.push(((v4 >> 16n) & 0xffffn).toString(16));
      arr.push((v4 & 0xffffn).toString(16));
    }
    return arr;
  };

  if (expandV4Tail(left) === null || expandV4Tail(right) === null) return null;

  let groups;
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }

  let acc = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    acc = (acc << 16n) | BigInt(parseInt(g, 16));
  }
  return acc;
}

export function ipMatchesCidr(ipStr, cidrStr) {
  const ip = normalizeIp(ipStr);
  const ipVer = net.isIP(ip);
  if (!ipVer) return false;

  const [netPartRaw, prefixRaw] = String(cidrStr).trim().split('/');
  const netPart = normalizeIp(netPartRaw);
  const netVer = net.isIP(netPart);
  if (!netVer || netVer !== ipVer) return false;

  const totalBits = ipVer === 4 ? 32 : 128;
  const prefix = prefixRaw === undefined ? totalBits : Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > totalBits) return false;

  const ipInt = ipVer === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);
  const netInt = ipVer === 4 ? ipv4ToBigInt(netPart) : ipv6ToBigInt(netPart);
  if (ipInt === null || netInt === null) return false;
  if (prefix === 0) return true;

  const shift = BigInt(totalBits - prefix);
  return (ipInt >> shift) === (netInt >> shift);
}

export class RemoteSecurityGuard {
  constructor(securityConfig = {}, store = null) {
    this.cfg = securityConfig;
    this.store = store;
    this.nextSweep = 0;
    this.rateBuckets = new Map(); // ip -> number[] timestamps
    this.authFailures = new Map(); // ip -> { count, windowStartMs, bannedUntilMs }
  }

  get capacity() {
    const limit = this.cfg.maxTrackedIps;
    return Number.isSafeInteger(limit) && limit > 0 ? limit : 8192;
  }

  sweep(now) {
    const windowMs = Math.max(10000, Number(this.cfg.authFailWindowMs) || 600000);
    for (const [ip, ts] of this.rateBuckets) {
      if (!ts.length || now - ts.at(-1) >= 60000) this.rateBuckets.delete(ip);
    }
    for (const [ip, rec] of this.authFailures) {
      if (now >= rec.bannedUntilMs && now - rec.windowStartMs >= windowMs) this.authFailures.delete(ip);
    }
    this.nextSweep = now + 10000;
  }

  checkPreAuth(req) {
    if (Date.now() >= this.nextSweep) this.sweep(Date.now());
    const clientIp = extractClientIp(req, { trustLocalProxy: this.cfg.trustLocalProxy !== false });
    const now = Date.now();
    if (this.cfg.trustLocalProxy === false && (!isLoopbackIp(clientIp) ||
        ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip', 'forwarded'].some(h => h in req.headers))) {
      return { allowed: false, status: 404, clientIp, reason: 'Direct local connections only.' };
    }
    if (this.cfg.trustLocalProxy !== false && (!isLoopbackIp(req.socket.remoteAddress) || clientIp === 'unknown')) {
      return { allowed: false, status: 404, clientIp, reason: 'Missing trusted Cloudflare address.' };
    }

    // 1. Check active auth-failure ban
    const failRec = this.authFailures.get(clientIp);
    if (failRec && failRec.bannedUntilMs > now) {
      return {
        allowed: false,
        status: this.cfg.stealth404 !== false ? 404 : 429,
        clientIp,
        reason: 'IP temporarily banned due to repeated auth failures.',
      };
    }

    // 2. Host header validation (anti-DNS-rebinding & anti-Host-injection)
    const expectedHost = (this.cfg.expectedPublicHost || '').trim().toLowerCase();
    if (expectedHost) {
      const reqHost = String(req.headers.host || '').trim().toLowerCase();
      if (reqHost !== expectedHost && reqHost !== expectedHost + ':443') {
        this._audit('host_mismatch', clientIp, `Rejected Host header "${reqHost}" (expected "${expectedHost}").`);
        return {
          allowed: false,
          status: 404,
          clientIp,
          reason: 'Unexpected Host header.',
        };
      }
    }

    // 3. Optional CIDR allowlist (e.g. remote provider outbound IP ranges)
    const cidrs = Array.isArray(this.cfg.allowedClientCidrs) ? this.cfg.allowedClientCidrs.filter(Boolean) : [];
    if (cidrs.length > 0) {
      const matched = cidrs.some((cidr) => ipMatchesCidr(clientIp, cidr));
      if (!matched) {
        this._audit('ip_not_allowed', clientIp, 'Client IP not in allowedClientCidrs.');
        return {
          allowed: false,
          status: this.cfg.stealth404 !== false ? 404 : 403,
          clientIp,
          reason: 'Client IP not allowed.',
        };
      }
    }

    // 4. Sliding-window rate limit per IP
    const limitPerMin = Math.max(5, Number(this.cfg.rateLimitPerMinute) || 90);
    const windowMs = 60000;
    // Do not evict a live ban or rate window to admit a new address.
    if ((!this.rateBuckets.has(clientIp) && this.rateBuckets.size >= this.capacity) ||
        (!this.authFailures.has(clientIp) && this.authFailures.size >= this.capacity)) {
      return { allowed: false, status: 429, clientIp, reason: 'Request capacity exceeded.' };
    }
    let timestamps = this.rateBuckets.get(clientIp) || [];
    timestamps = timestamps.filter((t) => now - t < windowMs);
    if (timestamps.length >= limitPerMin) {
      this.rateBuckets.set(clientIp, timestamps);
      this._audit('rate_limited', clientIp, `Exceeded ${limitPerMin} req/min.`);
      return {
        allowed: false,
        status: 429,
        clientIp,
        reason: 'Rate limit exceeded.',
      };
    }
    timestamps.push(now);
    this.rateBuckets.set(clientIp, timestamps);

    return { allowed: true, clientIp };
  }

  recordAuthFailure(clientIp, detail = 'Invalid credentials') {
    const now = Date.now();
    const threshold = Math.max(1, Number(this.cfg.authFailThreshold) || 5);
    const windowMs = Math.max(10000, Number(this.cfg.authFailWindowMs) || 600000);
    const banMs = Math.max(1, Number(this.cfg.authBanMinutes) || 15) * 60000;

    let rec = this.authFailures.get(clientIp);
    if (!rec && this.authFailures.size >= this.capacity) return null;
    if (!rec || now - rec.windowStartMs > windowMs) {
      rec = { count: 0, windowStartMs: now, bannedUntilMs: 0 };
    }
    rec.count += 1;
    if (rec.count >= threshold) {
      rec.bannedUntilMs = now + banMs;
      this._audit('ip_banned', clientIp, `Banned for ${this.cfg.authBanMinutes || 15}m after ${rec.count} failed auth attempts (${detail}).`);
    } else {
      this._audit('auth_failure', clientIp, `Failed auth (${rec.count}/${threshold}): ${detail}`);
    }
    this.authFailures.set(clientIp, rec);
    return rec;
  }

  _audit(eventType, clientIp, detail) {
    try {
      this.store?.recordSecurityEvent({ eventType, clientIp, detail });
    } catch {
      // never crash request path on audit write failure
    }
  }
}
