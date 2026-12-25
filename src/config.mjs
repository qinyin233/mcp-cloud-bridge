import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ALLOWED_WEBHOOK_HOSTS } from './webhooks.mjs';
import { applySettings } from '../scripts/settings.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  localPort: 18765,
  maxConcurrentTasks: 6,
  dotPort: 18766,
  bridgeSecret: '',
  localTokens: {},
  providers: {},
  dbPath: './data/dot-bridge.db',
  publicBaseUrl: '',
  defaultModel: 'gpt-6.2-astra',
  defaultReasoningEffort: 'max',
  subscriptionTtlHours: 168,
  webhookTimeoutMs: 15000,
  webhookMaxRetries: 3,
  allowedWorkspaceRoots: [],
  allowWorkspaceWrite: true,
  allowCommandExec: true,
  maxHttpBodyBytes: 25165824, // 24 MiB (supports base64 multimodal payloads)
  dotTls: {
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
    allowedWebhookHosts: {
      dot: [...DEFAULT_ALLOWED_WEBHOOK_HOSTS.dot],
      claude: [...DEFAULT_ALLOWED_WEBHOOK_HOSTS.claude],
      grok: [...DEFAULT_ALLOWED_WEBHOOK_HOSTS.grok],
    },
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
    maxJobTimeoutSeconds: 3600,
    maxOutputBytes: 131072,
  },
};

export function loadConfig(overrides = {}) {
  const configPath = overrides.configPath
    ? path.resolve(overrides.configPath)
    : process.env.DOT_BRIDGE_CONFIG
      ? path.resolve(process.env.DOT_BRIDGE_CONFIG)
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
    // Use the same reserved example host as setup-auth. Never reuse credentials from a template.
    const template = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config.example.json'), 'utf8'));
    const generated = {
      ...template,
      bridgeSecret: crypto.randomBytes(32).toString('hex'),
      localTokens: { default: crypto.randomBytes(32).toString('hex') },
    };
    for (const settings of Object.values(generated.providers)) settings.secret = crypto.randomBytes(32).toString('hex');
    applySettings([{ file: configPath, before: null, after: JSON.stringify(generated, null, 2) + '\n' }]);
    fileConfig = generated;
    createdConfigFile = true;
  }

  // Backward-compat: migrate legacy single `port` into `localPort`
  const legacyLocalPort = fileConfig.port ?? overrides.port;

  const merged = {
    ...DEFAULT_CONFIG,
    ...fileConfig,
    localPort: overrides.localPort ?? fileConfig.localPort ?? legacyLocalPort ?? DEFAULT_CONFIG.localPort,
    dotPort: overrides.dotPort ?? fileConfig.dotPort ?? DEFAULT_CONFIG.dotPort,
    dotTls: {
      ...DEFAULT_CONFIG.dotTls,
      ...(fileConfig.dotTls || {}),
      ...(overrides.dotTls || {}),
    },
    security: {
      ...DEFAULT_CONFIG.security,
      ...(fileConfig.security || {}),
      ...(overrides.security || {}),
    },
    readOnlyLimits: {
      ...DEFAULT_CONFIG.readOnlyLimits,
      ...(fileConfig.readOnlyLimits || {}),
      ...(overrides.readOnlyLimits || {}),
    },
    writeLimits: {
      ...DEFAULT_CONFIG.writeLimits,
      ...(fileConfig.writeLimits || {}),
      ...(overrides.writeLimits || {}),
    },
    mediaLimits: {
      ...DEFAULT_CONFIG.mediaLimits,
      ...(fileConfig.mediaLimits || {}),
      ...(overrides.mediaLimits || {}),
    },
    execLimits: {
      ...DEFAULT_CONFIG.execLimits,
      ...(fileConfig.execLimits || {}),
      ...(overrides.execLimits || {}),
    },
    ...overrides,
  };

  // Re-apply nested merges if overrides contained them
  merged.dotTls = {
    ...DEFAULT_CONFIG.dotTls,
    ...(fileConfig.dotTls || {}),
    ...(overrides.dotTls || {}),
  };
  merged.security = {
    ...DEFAULT_CONFIG.security,
    ...(fileConfig.security || {}),
    ...(overrides.security || {}),
  };
  const overrideWebhookHosts = overrides.security?.allowedWebhookHosts;
  const fileWebhookHosts = fileConfig.security?.allowedWebhookHosts;
  const isPlainObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (overrideWebhookHosts !== undefined && !isPlainObj(overrideWebhookHosts)) {
    merged.security.allowedWebhookHosts = overrideWebhookHosts;
  } else if (overrideWebhookHosts === undefined && fileWebhookHosts !== undefined && !isPlainObj(fileWebhookHosts)) {
    merged.security.allowedWebhookHosts = fileWebhookHosts;
  } else {
    merged.security.allowedWebhookHosts = {
      dot: [...DEFAULT_ALLOWED_WEBHOOK_HOSTS.dot],
      claude: [...DEFAULT_ALLOWED_WEBHOOK_HOSTS.claude],
      grok: [...DEFAULT_ALLOWED_WEBHOOK_HOSTS.grok],
      ...(isPlainObj(fileWebhookHosts) ? fileWebhookHosts : {}),
      ...(isPlainObj(overrideWebhookHosts) ? overrideWebhookHosts : {}),
    };
  }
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

  if (process.env.DOT_BRIDGE_HOST) merged.host = process.env.DOT_BRIDGE_HOST;
  if (process.env.DOT_BRIDGE_LOCAL_PORT) merged.localPort = Number(process.env.DOT_BRIDGE_LOCAL_PORT);
  if (process.env.DOT_BRIDGE_PORT) merged.localPort = Number(process.env.DOT_BRIDGE_PORT);
  if (process.env.DOT_BRIDGE_DOT_PORT) merged.dotPort = Number(process.env.DOT_BRIDGE_DOT_PORT);
  if (process.env.DOT_BRIDGE_SECRET) merged.bridgeSecret = process.env.DOT_BRIDGE_SECRET;
  if (process.env.DOT_BRIDGE_DB) merged.dbPath = process.env.DOT_BRIDGE_DB;
  if (process.env.DOT_BRIDGE_PUBLIC_URL) merged.publicBaseUrl = process.env.DOT_BRIDGE_PUBLIC_URL;
  if (process.env.DOT_BRIDGE_TLS_CERT) merged.dotTls.certPath = process.env.DOT_BRIDGE_TLS_CERT;
  if (process.env.DOT_BRIDGE_TLS_KEY) merged.dotTls.keyPath = process.env.DOT_BRIDGE_TLS_KEY;
  if (process.env.DOT_BRIDGE_TLS_ENABLED === '1') merged.dotTls.enabled = true;


  const baseDir = path.dirname(configPath);
  merged.resolvedDbPath = merged.dbPath === ':memory:'
    ? ':memory:'
    : path.resolve(baseDir, merged.dbPath);

  if (merged.dotTls.certPath) {
    merged.dotTls.resolvedCertPath = path.resolve(baseDir, merged.dotTls.certPath);
  }
  if (merged.dotTls.keyPath) {
    merged.dotTls.resolvedKeyPath = path.resolve(baseDir, merged.dotTls.keyPath);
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
    overrides.allowLocalWebhook ?? (process.env.DOT_BRIDGE_ALLOW_LOCAL_WEBHOOK === '1');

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
