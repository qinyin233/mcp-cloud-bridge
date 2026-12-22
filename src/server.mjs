import { localVersions, remoteVersions, version } from './protocol.mjs';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { loadConfig, redactText } from './config.mjs';
import { BridgeStore } from './db.mjs';
import { checkIdentities, authenticateLocal, authorizeRemote } from './identity.mjs';
import { detectCommandShell, shutdownCommands } from './exec.mjs';
import { createLocalMcpHandler } from './mcp-local.mjs';
import { createRemoteMcpHandler } from './mcp-remote.mjs';
import { RemoteSecurityGuard, isLoopbackIp } from './security.mjs';

const DEFAULT_MAX_BODY_BYTES = 24 * 1024 * 1024; // 24 MiB

function hasProxyHeaders(headers) {
  return ['x-forwarded-for', 'x-real-ip', 'forwarded', 'cf-connecting-ip'].some((h) => h in headers);
}

function readRawBody(req, maxBodyBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBodyBytes) {
        reject(Object.assign(new Error(`Request body too large (limit ${maxBodyBytes} bytes).`), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, body, extraHeaders = {}, isTls = false) {
  const payload = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  if (isTls) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  res.writeHead(statusCode, headers);
  res.end(payload);
}

function sendStealthNotFound(res, isTls = false) {
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (isTls) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  res.writeHead(404, headers);
  res.end('Not Found');
}

async function dispatchMcpHttp(req, res, rpcHandler, context = {}, isTls = false) {
  // Both endpoints serve authenticated machine clients, never browser origins.
  if (req.headers.origin !== undefined) {
    sendJson(res, 403, { error: 'Browser origins are not accepted.' }, {}, isTls);
    return;
  }
  const protocol = req.headers['mcp-protocol-version'];
  const supported = context.provider ? remoteVersions : localVersions;
  if (protocol !== undefined && !supported.includes(protocol)) {
    sendJson(res, 400, { error: 'Unsupported MCP-Protocol-Version.' }, {}, isTls);
    return;
  }
  if (req.method === 'DELETE') {
    context.log?.(`MCP DELETE ip=${context.clientIp || 'local'} -> 204`);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'OPTIONS') {
    context.log?.(`MCP OPTIONS ip=${context.clientIp || 'local'} -> 204`);
    res.writeHead(204, { Allow: 'POST, DELETE, OPTIONS' });
    res.end();
    return;
  }

  if (req.method === 'GET') {
    context.log?.(`MCP GET ip=${context.clientIp || 'local'} accept=${req.headers.accept || '-'} -> 405`);
    res.writeHead(405, { Allow: 'POST, DELETE' });
    res.end('Method Not Allowed: use POST for Streamable HTTP MCP requests.');
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST, DELETE' });
    res.end('Method Not Allowed');
    return;
  }

  let raw;
  try {
    raw = await readRawBody(req, context.maxBodyBytes || DEFAULT_MAX_BODY_BYTES);
  } catch (err) {
    sendJson(res, err.statusCode || 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: err.message },
    }, {}, isTls);
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: invalid JSON.' },
    }, {}, isTls);
    return;
  }

  const reqProtocolHeader = req.headers['mcp-protocol-version'];
  const responseHeaders = {};
  if (typeof reqProtocolHeader === 'string' && reqProtocolHeader.trim() !== '') {
    responseHeaders['MCP-Protocol-Version'] = reqProtocolHeader.trim();
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: empty batch.' },
      }, {}, isTls);
      return;
    }
    const responses = [];
    for (const item of parsed) {
      const out = await rpcHandler(item, context);
      context.log?.(
        `MCP BATCH ${req.method} ip=${context.clientIp || 'local'} method=${item?.method} -> ${out === null ? 'notif' : (out?.error ? `RPC_ERR(${out.error.code}:${out.error.message})` : '200 OK')}`
      );
      if (out !== null && out !== undefined) responses.push(out);
    }
    if (responses.length === 0) {
      res.writeHead(202, responseHeaders);
      res.end();
      return;
    }
    sendJson(res, 200, responses, responseHeaders, isTls);
    return;
  }

  const out = await rpcHandler(parsed, context);
  if (out === null || out === undefined) {
    context.log?.(`MCP ${req.method} method=${parsed.method} -> 202 (notification)`);
    res.writeHead(202, responseHeaders);
    res.end();
    return;
  }
  if (out?.result?.protocolVersion) {
    responseHeaders['MCP-Protocol-Version'] = out.result.protocolVersion;
  }
  context.log?.(
    `MCP ${req.method} ip=${context.clientIp || 'local'} proto=${reqProtocolHeader || parsed?.params?.protocolVersion || '-'} method=${parsed.method} -> ${out?.error ? `RPC_ERR(${out.error.code}:${out.error.message})` : '200 OK'}`
  );
  sendJson(res, 200, out, responseHeaders, isTls);
}

export function createBridgeServer(overrides = {}) {
  const config = loadConfig(overrides);
  checkIdentities(config, overrides.testEgress);
  const store = new BridgeStore(config.resolvedDbPath);
  const rawLog = overrides.log || ((msg) => console.error(`[mcp-cloud-bridge ${new Date().toISOString()}] ${msg}`));
  const log = (msg) => rawLog(redactText(msg, config.redactions));

  const guard = new RemoteSecurityGuard(config.security, store);
  const handleRemoteRpc = createRemoteMcpHandler({ store, config, log });
  const handleLocalRpc = createLocalMcpHandler({ store, config, log });

  // Listener 1: Strictly local loopback-only HTTP server for local MCP clients (/local/mcp, /health)
  const localServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (!isLoopbackIp(req.socket.remoteAddress) || hasProxyHeaders(req.headers)) {
        sendJson(res, 403, { error: 'Forbidden: local port rejects non-loopback or proxied traffic.' });
        return;
      }

      if (pathname === '/health' || pathname === '/local/mcp' || pathname === '/local/mcp/') {
        const port = req.socket.localPort;
        const hosts = ['127.0.0.1', '[::1]', 'localhost'].map((host) => host + ':' + port);
        const host = (req.headers.host || '').toLowerCase();
        if (!hosts.includes(host) || req.headers.origin !== undefined || req.url !== pathname) {
          sendJson(res, 403, { error: 'Forbidden' });
          return;
        }
        const client = authenticateLocal(req, config);
        if (!client) {
          sendJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
          return;
        }

        if (pathname === '/health') {
          sendJson(res, 200, {
            status: 'ok',
            service: 'mcp-cloud-bridge',
            providers: [...config.enabledProviders.keys()],
            remoteTlsEnabled: Boolean(config.remoteTls?.enabled),
            allowWorkspaceWrite: config.allowWorkspaceWrite !== false,
            allowCommandExec: config.allowCommandExec !== false,
            execShell: detectCommandShell().version,
          });
          return;
        }
        if (req.method === 'POST' && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
          sendJson(res, 415, { error: 'Expected application/json' });
          return;
        }
        await dispatchMcpHttp(req, res, handleLocalRpc, {
          client,
          maxBodyBytes: config.maxHttpBodyBytes || DEFAULT_MAX_BODY_BYTES,
        });
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      log(`Unhandled local HTTP error: ${err?.message || err}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal Server Error' });
      }
    }
  });

  // Listener 2: Dedicated remote cloud agent face (HTTP behind Cloudflare Tunnel / reverse proxy, or native TLS)
  const remoteIsTls = Boolean(config.remoteTls?.enabled);
  const handleRemoteHttp = async (req, res) => {
    try {
      const pre = guard.checkPreAuth(req);
      if (!pre.allowed) {
        log(`Remote pre-auth blocked: method=${req.method} host=${req.headers.host || '-'} ip=${pre.clientIp} status=${pre.status} reason=${pre.reason}`);
        if (pre.status === 404) {
          sendStealthNotFound(res, remoteIsTls);
        } else {
          sendJson(res, pre.status, { error: pre.reason }, {}, remoteIsTls);
        }
        return;
      }

      const remoteAuth = authorizeRemote(req, req.url, config, pre.clientIp);
      if (!remoteAuth) {
        // Never log a raw request target: it may contain partial or encoded credentials.
        guard.recordAuthFailure(pre.clientIp);
        if (config.security?.stealth404 !== false) {
          sendStealthNotFound(res, remoteIsTls);
        } else {
          sendJson(res, 401, { error: 'Unauthorized' }, {}, remoteIsTls);
        }
        return;
      }

      await dispatchMcpHttp(
        req,
        res,
        handleRemoteRpc,
        { ...remoteAuth, clientIp: pre.clientIp, log, maxBodyBytes: config.maxHttpBodyBytes || DEFAULT_MAX_BODY_BYTES },
        remoteIsTls
      );
    } catch (err) {
      log(`Unhandled remote HTTP error: ${err?.message || err}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal Server Error' }, {}, remoteIsTls);
      }
    }
  };

  let remoteServer;
  if (remoteIsTls) {
    const cert = overrides.remoteTlsCert || fs.readFileSync(config.remoteTls.resolvedCertPath);
    const key = overrides.remoteTlsKey || fs.readFileSync(config.remoteTls.resolvedKeyPath);
    remoteServer = https.createServer(
      {
        cert,
        key,
        minVersion: config.remoteTls.minVersion || 'TLSv1.2',
      },
      handleRemoteHttp
    );
  } else {
    remoteServer = http.createServer(handleRemoteHttp);
  }

  return {
    config,
    store,
    guard,
    localServer,
    remoteServer,
    async start() {
      await new Promise((resolve, reject) => {
        localServer.once('error', reject);
        localServer.listen(config.localPort, config.host, resolve);
      });
      try {
        await new Promise((resolve, reject) => {
          remoteServer.once('error', reject);
          remoteServer.listen(config.remotePort, config.host, resolve);
        });
      } catch (err) {
        await new Promise((r) => localServer.close(r));
        throw err;
      }
      store.scheduler.start();
      return {
        local: localServer.address(),
        remote: remoteServer.address(),
        remoteProtocol: remoteIsTls ? 'https' : 'http',
      };
    },
    async stop() {
      await store.scheduler.stop();
      await shutdownCommands();
      await Promise.all([
        new Promise((r) => localServer.close(() => r())),
        new Promise((r) => remoteServer.close(() => r())),
      ]);
      store.close();
    },
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const instance = createBridgeServer();
  instance.start().then((addrs) => {
    const { config } = instance;
    const localUrl = `http://${addrs.local.address}:${addrs.local.port}/local/mcp`;
    const remoteLocal = `${addrs.remoteProtocol}://${addrs.remote.address}:${addrs.remote.port}`;
    const enabled = [...config.enabledProviders.keys()];
    console.error('================================================================');
    console.error(`mcp-cloud-bridge v${version} started (dual authenticated loopback listeners)`);
    console.error(`  Config file : ${config.configPath}${config.createdConfigFile ? ' (created)' : ''}`);
    console.error(`  SQLite DB   : ${config.resolvedDbPath}`);
    console.error(`  Local Port  : ${localUrl}  (loopback-only, never tunneled)`);
    console.error(`  Remote Port : ${remoteLocal}/<provider>/<secret>/mcp  (tunnel this port ONLY)`);
    console.error(`  Remote TLS  : ${config.remoteTls.enabled ? 'ENABLED (end-to-end TLS passthrough ready)' : 'disabled (terminated at tunnel/proxy)'}`);
    console.error(`  Write Mode  : ${config.allowWorkspaceWrite ? 'opt-in per task (allow_write=true)' : 'globally disabled'}`);
    console.error(`  Exec Mode   : ${config.allowCommandExec ? `opt-in per task (allow_exec=true, shell=${detectCommandShell().version})` : 'globally disabled'}`);
    console.error(`  Stealth 404 : ${config.security.stealth404 ? 'on' : 'off'} | Rate limit: ${config.security.rateLimitPerMinute}/min | Auth ban: ${config.security.authFailThreshold} fails -> ${config.security.authBanMinutes}m`);
    console.error(`  Providers   : ${enabled.join(', ')} (default: ${config.defaultProvider})`);
    if (config.publicBaseUrl) {
      const cleanPublic = config.publicBaseUrl.replace(/\/+$/, '');
      console.error(`  Public Base : ${cleanPublic}/<provider>/<secret>/mcp`);
    }
    console.error(`  Defaults    : model=${config.defaultModel}, effort=${config.defaultReasoningEffort}`);
    console.error('================================================================');
  }).catch((err) => {
    console.error('Failed to start mcp-cloud-bridge:', err);
    process.exit(1);
  });

  const shutdown = () => {
    instance.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
