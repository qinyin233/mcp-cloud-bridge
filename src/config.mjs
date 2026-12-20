import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  localPort: 18765,
  remotePort: 18766,
  defaultProvider: '',
  localTokens: {},
  providers: {},
  dbPath: './data/bridge.db',
  publicBaseUrl: '',
  defaultModel: 'auto',
  defaultReasoningEffort: 'auto',
  subscriptionTtlHours: 168,
  webhookTimeoutMs: 15000,
  webhookMaxRetries: 3,
  allowedWorkspaceRoots: [],
  allowWorkspaceWrite: true,
  allowCommandExec: true,
  maxHttpBodyBytes: 25165824, // 24 MiB (supports base64 multimodal payloads)
  remoteTls: {
    enabled: false,
    certPath: '',
    keyPath: '',
    minVersion: 'TLSv1.2',
  },
  security: {
    expectedPublicHost: '',
    trustLocalProxy: true,
    allowBearerRoute: false,
    stealth404: true,
    allowedClientCidrs: [],
    rateLimitPerMinute: 300,
    authFailThreshold: 5,
    authFailWindowMs: 600000,
    authBanMinutes: 15,
  },
  readOnlyLimits: {
    maxFileBytes: 262144,
    maxLinesPerRead: 1500,
    maxListEntries: 1000,
    maxSearchMatches: 500,
    maxSearchFiles: 10000,
    maxSearchFileBytes: 2097152,
  },
  writeLimits: {
    maxFileBytes: 2097152,
    maxWritesPerTask: 150,
    maxTotalBytesPerTask: 20971520,
  },
  mediaLimits: {
    maxMediaBytes: 10485760,
    maxAttachmentsPerTask: 8,
  },
  execLimits: {
    maxCommandsPerTask: 100,
    defaultTimeoutSeconds: 120,
    maxTimeoutSeconds: 900,
    maxOutputBytes: 131072,
  },
};

export function loadConfig(overrides = {}) {
  const configPath = overrides.configPath
    ? path.resolve(overrides.configPath)
    : process.env.MCP_BRIDGE_CONFIG
      ? path.resolve(process.env.MCP_BRIDGE_CONFIG)
      : path.join(PROJECT_ROOT, 'config.json');

  let fileConfig = {};
  let createdConfigFile = false;

  if (!overrides.skipPersistConfig && fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    fileConfig = JSON.parse(raw);
  } else if (overrides.configPath && fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    fileConfig = JSON.parse(raw);
  } else if (!overrides.skipPersistConfig) {
    const generated = {
      ...DEFAULT_CONFIG,
      defaultProvider: 'openai',
      localTokens: { default: crypto.randomBytes(32).toString('hex') },
      providers: {
        openai: {
          enabled: true,
          secret: crypto.randomBytes(32).toString('hex'),
          egressKey: 'openai',
          allowedWebhookHosts: ['connectors.api.openai.com'],
          defaultModel: 'auto',
          defaultReasoningEffort: 'auto',
        },
        claude: {
          enabled: false,
          secret: crypto.randomBytes(32).toString('hex'),
          egressKey: 'claude',
          allowedWebhookHosts: [],
          defaultModel: 'auto',
          defaultReasoningEffort: 'auto',
        },
        grok: {
          enabled: false,
          secret: crypto.randomBytes(32).toString('hex'),
          egressKey: 'grok',
          allowedWebhookHosts: [],
          defaultModel: 'auto',
          defaultReasoningEffort: 'auto',
        },
      },
    };
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(generated, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    fileConfig = generated;
    createdConfigFile = true;
  }

  const merged = {
    ...DEFAULT_CONFIG,
    ...fileConfig,
    localPort: overrides.localPort ?? fileConfig.localPort ?? DEFAULT_CONFIG.localPort,
    remotePort: overrides.remotePort ?? fileConfig.remotePort ?? DEFAULT_CONFIG.remotePort,
    ...overrides,
  };

  merged.remoteTls = {
    ...DEFAULT_CONFIG.remoteTls,
    ...(fileConfig.remoteTls || {}),
    ...(overrides.remoteTls || {}),
  };
  merged.security = {
    ...DEFAULT_CONFIG.security,
    ...(fileConfig.security || {}),
    ...(overrides.security || {}),
  };
  merged.readOnlyLimits = {
    ...DEFAULT_CONFIG.readOnlyLimits,
    ...(fileConfig.readOnlyLimits || {}),
    ...(overrides.readOnlyLimits || {}),
  };
  merged.writeLimits = {
    ...DEFAULT_CONFIG.writeLimits,
    ...(fileConfig.writeLimits || {}),
    ...(overrides.writeLimits || {}),
  };
  merged.mediaLimits = {
    ...DEFAULT_CONFIG.mediaLimits,
    ...(fileConfig.mediaLimits || {}),
    ...(overrides.mediaLimits || {}),
  };
  merged.execLimits = {
    ...DEFAULT_CONFIG.execLimits,
    ...(fileConfig.execLimits || {}),
    ...(overrides.execLimits || {}),
  };

  if (process.env.MCP_BRIDGE_HOST) merged.host = process.env.MCP_BRIDGE_HOST;
  if (process.env.MCP_BRIDGE_LOCAL_PORT) merged.localPort = Number(process.env.MCP_BRIDGE_LOCAL_PORT);
  if (process.env.MCP_BRIDGE_REMOTE_PORT) merged.remotePort = Number(process.env.MCP_BRIDGE_REMOTE_PORT);
  if (process.env.MCP_BRIDGE_DB) merged.dbPath = process.env.MCP_BRIDGE_DB;
  if (process.env.MCP_BRIDGE_PUBLIC_URL) merged.publicBaseUrl = process.env.MCP_BRIDGE_PUBLIC_URL;
  if (process.env.MCP_BRIDGE_TLS_CERT) merged.remoteTls.certPath = process.env.MCP_BRIDGE_TLS_CERT;
  if (process.env.MCP_BRIDGE_TLS_KEY) merged.remoteTls.keyPath = process.env.MCP_BRIDGE_TLS_KEY;
  if (process.env.MCP_BRIDGE_TLS_ENABLED === '1') merged.remoteTls.enabled = true;

  const baseDir = path.dirname(configPath);
  merged.resolvedDbPath = merged.dbPath === ':memory:'
    ? ':memory:'
    : path.resolve(baseDir, merged.dbPath);

  if (merged.remoteTls.certPath) {
    merged.remoteTls.resolvedCertPath = path.resolve(baseDir, merged.remoteTls.certPath);
  }
  if (merged.remoteTls.keyPath) {
    merged.remoteTls.resolvedKeyPath = path.resolve(baseDir, merged.remoteTls.keyPath);
  }

  // Derive expectedPublicHost automatically from publicBaseUrl if not explicitly configured
  const explicitExpectedHost =
    (overrides.security && Object.prototype.hasOwnProperty.call(overrides.security, 'expectedPublicHost')) ||
    (fileConfig.security && Object.prototype.hasOwnProperty.call(fileConfig.security, 'expectedPublicHost'));
  if (!explicitExpectedHost && !merged.security.expectedPublicHost && merged.publicBaseUrl) {
    try {
      const u = new URL(merged.publicBaseUrl);
      if (u.hostname && !u.hostname.endsWith('.example.com')) {
        merged.security.expectedPublicHost = u.host.toLowerCase();
      }
    } catch {
      // ignore invalid publicBaseUrl
    }
  }

  merged.allowLocalWebhook =
    overrides.allowLocalWebhook ?? (process.env.MCP_BRIDGE_ALLOW_LOCAL_WEBHOOK === '1');

  merged.configPath = configPath;
  merged.createdConfigFile = createdConfigFile;

  return merged;
}

export function maskSecret(value) {
  if (!value || typeof value !== 'string') return '***';
  if (value.length <= 10) return '***';
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

export function redactText(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (s && typeof s === 'string' && s.length >= 8) {
      out = out.split(s).join(maskSecret(s));
    }
  }
  out = out.replace(/whsec_[A-Za-z0-9+/=_-]{8,}/g, 'whsec_***');
  out = out.replace(/stk_[A-Za-z0-9_-]{8,}/g, 'stk_***');
  return out;
}
