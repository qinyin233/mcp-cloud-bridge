import { localVersions, remoteVersions, taskVersion, version } from './protocol.mjs';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { loadConfig, redactText } from './config.mjs';
import { BridgeStore } from './db.mjs';
import { checkIdentities, authenticateLocal, authorizeRemote } from './identity.mjs';
import { detectCommandShell, shutdownCommands } from './exec.mjs';
import { createAgyMcpHandler } from './mcp-agy.mjs';
import { createDotMcpHandler } from './mcp-dot.mjs';
import { DotSecurityGuard, isLoopbackIp } from './security.mjs';

const DEFAULT_MAX_BODY_BYTES = 24 * 1024 * 1024; // 24 MiB

function hasProxyHeaders(headers) {
  return ['x-forwarded-for', 'x-real-ip', 'forwarded', 'cf-connecting-ip'].some(h => h in headers);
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
  if (protocol !== undefined && !supported.includes(protocol) && !(context.client && protocol === taskVersion)) {
    if (context.client) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: {
        code: -32022, message: 'Unsupported protocol version.',
        data: { supported: [taskVersion, ...localVersions], requested: protocol },
      } });
      return;
    }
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

  if (context.client && (protocol === taskVersion ||
      parsed?.params?._meta?.['io.modelcontextprotocol/protocolVersion'] === taskVersion)) {
    return rpcHandler.tasks.handle(req, res, parsed, context.client,
      (code, body) => sendJson(res, code, body, responseHeaders));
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
  const rawLog = overrides.log || ((msg) => console.error(`[dot-bridge ${new Date().toISOString()}] ${msg}`));
  const log = (msg) => rawLog(redactText(msg, config.redactions));

  const guard = new DotSecurityGuard(config.security, store);
  const handleDotRpc = createDotMcpHandler({ store, config, log });
  const handleAgyRpc = createAgyMcpHandler({ store, config, log });

  // Listener 1: Strictly local loopback-only HTTP server for Antigravity App (/agy/mcp, /health)
  const localServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (!isLoopbackIp(req.socket.remoteAddress) || hasProxyHeaders(req.headers)) {
        sendJson(res, 403, { error: 'Forbidden: local Antigravity port rejects non-loopback or proxied traffic.' });
        return;
      }

      if (pathname === '/health' || pathname === '/agy/mcp' || pathname === '/agy/mcp/') {
        const port = req.socket.localPort;
        const hosts = ['127.0.0.1', '[::1]', 'localhost'].map(host => host + ':' + port);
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
            service: 'dot-bridge-mcp',
            dotTlsEnabled: Boolean(config.dotTls?.enabled),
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
        await dispatchMcpHttp(req, res, handleAgyRpc, { client, maxBodyBytes: config.maxHttpBodyBytes || DEFAULT_MAX_BODY_BYTES });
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

  // Listener 2: Dedicated Cloud Dot face (HTTP for VPS TLS termination, OR native TLS 1.3/1.2 for Zero-Trust VPS TCP passthrough)
  const dotIsTls = Boolean(config.dotTls?.enabled);
  const handleDotHttp = async (req, res) => {
    try {
      const pre = guard.checkPreAuth(req);
      if (!pre.allowed) {
        log(`Dot pre-auth blocked: method=${req.method} host=${req.headers.host || '-'} ip=${pre.clientIp} status=${pre.status} reason=${pre.reason}`);
        if (pre.status === 404) {
          sendStealthNotFound(res, dotIsTls);
        } else {
          sendJson(res, pre.status, { error: pre.reason }, {}, dotIsTls);
        }
        return;
      }

      const dotAuth = authorizeRemote(req, req.url, config, pre.clientIp);
      if (!dotAuth) {
        // Never log a raw request target: it may contain partial or encoded credentials.
        guard.recordAuthFailure(pre.clientIp);
        if (config.security?.stealth404 !== false) {
          sendStealthNotFound(res, dotIsTls);
        } else {
          sendJson(res, 401, { error: 'Unauthorized' }, {}, dotIsTls);
        }
        return;
      }

      await dispatchMcpHttp(
        req,
        res,
        handleDotRpc,
        { ...dotAuth, clientIp: pre.clientIp, log, maxBodyBytes: config.maxHttpBodyBytes || DEFAULT_MAX_BODY_BYTES },
        dotIsTls
      );
    } catch (err) {
      log(`Unhandled Dot HTTP error: ${err?.message || err}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal Server Error' }, {}, dotIsTls);
      }
    }
  };

  let dotServer;
  if (dotIsTls) {
    const cert = overrides.dotTlsCert || fs.readFileSync(config.dotTls.resolvedCertPath);
    const key = overrides.dotTlsKey || fs.readFileSync(config.dotTls.resolvedKeyPath);
    dotServer = https.createServer(
      {
        cert,
        key,
        minVersion: config.dotTls.minVersion || 'TLSv1.2',
      },
      handleDotHttp
    );
  } else {
    dotServer = http.createServer(handleDotHttp);
  }

  return {
    config,
    store,
    guard,
    localServer,
    dotServer,
    async start() {
      await new Promise((resolve, reject) => {
        localServer.once('error', reject);
        localServer.listen(config.localPort, config.host, resolve);
      });
      try {
        await new Promise((resolve, reject) => {
          dotServer.once('error', reject);
          dotServer.listen(config.dotPort, config.host, resolve);
        });
      } catch (err) {
        await new Promise((r) => localServer.close(r));
        throw err;
      }
      store.scheduler.start();
      return {
        local: localServer.address(),
        dot: dotServer.address(),
        dotProtocol: dotIsTls ? 'https' : 'http',
      };
    },
    async stop() {
      handleAgyRpc.tasks.close();
      await store.scheduler.stop();
      await shutdownCommands();
      await Promise.all([
        new Promise((r) => localServer.close(() => r())),
        new Promise((r) => dotServer.close(() => r())),
      ]);
      store.close();
    },
  };
}

const isMain = import.meta.main ?? (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]));
if (isMain) {
  const instance = createBridgeServer();
  instance.start().then((addrs) => {
    const { config } = instance;
    const agyUrl = `http://${addrs.local.address}:${addrs.local.port}/agy/mcp`;
    const dotLocal = `${addrs.dotProtocol}://${addrs.dot.address}:${addrs.dot.port}`;
    console.error('================================================================');
    console.error(`dot-bridge-mcp v${version} started (authenticated loopback listeners)`);
    console.error(`  Config file : ${config.configPath}${config.createdConfigFile ? ' (created)' : ''}`);
    console.error(`  SQLite DB   : ${config.resolvedDbPath}`);
    console.error(`  AGY Port    : ${agyUrl}  (loopback-only, never tunneled)`);
    console.error(`  Dot Port    : ${dotLocal}/dot/<secret>/mcp  (tunnel this port ONLY)`);
    console.error(`  Dot TLS     : ${config.dotTls.enabled ? 'ENABLED (end-to-end TLS passthrough ready)' : 'disabled (expecting VPS HTTPS proxy)'}`);
    console.error(`  Write Mode  : ${config.allowWorkspaceWrite ? 'opt-in per task (allow_write=true)' : 'globally disabled'}`);
    console.error(`  Exec Mode   : ${config.allowCommandExec ? `opt-in per task (allow_exec=true, shell=${detectCommandShell().version})` : 'globally disabled'}`);
    console.error(`  Stealth 404 : ${config.security.stealth404 ? 'on' : 'off'} | Rate limit: ${config.security.rateLimitPerMinute}/min | Auth ban: ${config.security.authFailThreshold} fails -> ${config.security.authBanMinutes}m`);
    console.error('  Providers   : ' + [...config.enabledProviders.keys()].join(', '));
    if (config.publicBaseUrl) {
      const cleanPublic = config.publicBaseUrl.replace(/\/+$/, '');
      console.error(`  Public Base : ${cleanPublic}/dot/<bridgeSecret>/mcp`);
    }
    console.error(`  Defaults    : model=${config.defaultModel}, effort=${config.defaultReasoningEffort}`);
    console.error('================================================================');
  }).catch((err) => {
    console.error('Failed to start dot-bridge-mcp:', err);
    process.exit(1);
  });

  const shutdown = () => {
    instance.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
