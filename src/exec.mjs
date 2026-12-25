import { OutputTail } from './exec-output.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { redactText } from './config.mjs';
import { resolveSafePath } from './workspace.mjs';

let cachedShellInfo = null;

export function detectCommandShell() {
  if (cachedShellInfo) return cachedShellInfo;
  if (process.platform === 'win32') {
    const probe = spawnSync('pwsh.exe', ['--version'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (!probe.error && probe.status === 0) {
      const version = String(probe.stdout || '').trim() || 'PowerShell 7+';
      cachedShellInfo = {
        exe: 'pwsh.exe',
        label: `${version} (pwsh; supports && and ||, UTF-8 without BOM)`,
        version,
        isPwsh: true,
      };
      return cachedShellInfo;
    }
    cachedShellInfo = {
      exe: 'powershell.exe',
      label: 'Windows PowerShell 5.1 (avoid bash &&; use ; and check $LASTEXITCODE)',
      version: 'Windows PowerShell 5.1',
      isPwsh: false,
    };
    return cachedShellInfo;
  }
  cachedShellInfo = {
    exe: '/bin/sh',
    label: 'POSIX sh',
    version: 'sh',
    isPwsh: false,
  };
  return cachedShellInfo;
}

const SENSITIVE_ENV_KEY_PATTERNS = [
  /(_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_CREDENTIAL|PRIVATE_KEY|COOKIE|SESSION_ID|AUTH_HEADER|DATABASE_URL|CONN_STR)$/i,
  /^(OPENAI_|ANTHROPIC_|GEMINI_|GOOGLE_API|AWS_|AZURE_|GH_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|NPM_TOKEN|PYPI_TOKEN|DOT_BRIDGE_|MCP_BRIDGE_|CF_API|CLOUDFLARE_|HUGGINGFACE_|HF_TOKEN)/i,
];

const PROTECTED_ENV_OVERRIDES = new Set([
  'path',
  'pathext',
  'comspec',
  'systemroot',
  'windir',
  'psmodulepath',
  'userprofile',
  'appdata',
  'localappdata',
  'homedrive',
  'homepath',
  'home',
  'shell',
]);

// High-risk catastrophic or credential-theft command patterns blocked even in full-auto Plan C
const BLOCKED_COMMAND_RULES = [
  {
    reason: 'Destructive disk or OS power/boot command is blocked.',
    pattern: /\b(format(\.com)?|diskpart|bcdedit|shutdown(\.exe)?|restart-computer|stop-computer|clear-disk|initialize-disk)\b/i,
  },
  {
    reason: 'Cipher free-space wipe command is blocked.',
    pattern: /\bcipher(\.exe)?\s+\/w\b/i,
  },
  {
    reason: 'Windows user/group/registry/scheduled-task persistence command is blocked.',
    pattern: /\b(net(\.exe)?\s+(user|localgroup)|schtasks(\.exe)?|reg(\.exe)?\s+(add|delete|import|save)|register-scheduledtask|new-localuser|add-localgroupmember)\b/i,
  },
  {
    reason: 'Encoded PowerShell command obfuscation (-EncodedCommand) is blocked.',
    pattern: /(?:(?:^|\s)-enc(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?\b|\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-e(?:c)?\b)/i,
  },
  {
    reason: 'Direct access to dot-bridge-mcp service config, secrets, or credential directories is blocked.',
    pattern: /(dot-bridge-mcp|mcp-cloud-bridge|localTokens|bridgeSecret|(\\|\/|^|\s|~|\$env:USERPROFILE|\$HOME)\.(ssh|aws|gnupg|kube)(\\|\/|\s|"|'|$)|\.agents[\\/]+mcp\b|\.gemini[\\/]+config\b|\.codex[\\/]+auth\.json)/i,
  },
  {
    reason: 'Recursive deletion of filesystem root or user home directory is blocked.',
    pattern: /\b(rm\s+-[a-z]*r[a-z]*\s+([\/~]|C:\\|\/etc|\/root)\b|remove-item\b[^\n]*-recurse[^\n]*(\s+['"]?(C:\\|~|\$env:USERPROFILE|\$HOME)['"]?(\s|$)|[\\/]\*))/i,
  },
];

export function checkBlockedCommand(command) {
  if (!command || typeof command !== 'string' || command.trim() === '') {
    throw new Error('command must be a non-empty string.');
  }
  if (command.includes('\u0000')) {
    throw new Error('Command contains NUL bytes.');
  }
  if (command.length > 8192) {
    throw new Error('Command exceeds maximum length (8192 chars).');
  }
  for (const rule of BLOCKED_COMMAND_RULES) {
    if (rule.pattern.test(command)) {
      throw new Error(`Command blocked by security policy: ${rule.reason}`);
    }
  }
}

export function buildSafeEnv(baseEnv = process.env, extraEnv = null) {
  const safe = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined || v === null) continue;
    if (SENSITIVE_ENV_KEY_PATTERNS.some((re) => re.test(k))) continue;
    safe[k] = String(v);
  }
  // Clean deterministic UTF-8 defaults for Python/CLI tools on Windows
  safe.PYTHONUTF8 = '1';
  safe.PYTHONIOENCODING = 'utf-8';
  safe.PIP_DISABLE_PIP_VERSION_CHECK = '1';
  safe.CI = '1';
  safe.NO_COLOR = '1';

  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof k !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        throw new Error(`Invalid environment variable name: "${String(k)}".`);
      }
      if (PROTECTED_ENV_OVERRIDES.has(k.toLowerCase())) {
        throw new Error(`Overriding protected environment variable "${k}" is blocked.`);
      }
      if (SENSITIVE_ENV_KEY_PATTERNS.some((re) => re.test(k))) {
        throw new Error(`Setting sensitive environment variable "${k}" is blocked.`);
      }
      safe[k] = String(v ?? '');
    }
  }

  return safe;
}

async function killProcessTree(pid) {
  if (!pid || pid <= 0) return false;
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = spawn(exe, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      killer.once('error', () => resolve(false));
      killer.once('close', code => resolve(code === 0));
    });
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
  return false;
}

const activeProcsByTask = new Map();

export function activeCommandCount(taskId) {
  return activeProcsByTask.get(taskId)?.size ?? 0;
}

export function hasActiveCommands(taskId) {
  return activeCommandCount(taskId) > 0;
}

function registerActiveProc(taskId, entry) {
  if (!taskId) return;
  let set = activeProcsByTask.get(taskId);
  if (!set) {
    set = new Set();
    activeProcsByTask.set(taskId, set);
  }
  set.add(entry);
}

function unregisterActiveProc(taskId, entry) {
  if (!taskId) return;
  const set = activeProcsByTask.get(taskId);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) activeProcsByTask.delete(taskId);
}

// All synchronous and asynchronous commands reserve a slot before any await.
// A terminal task drops its buffered logs, while an explicit pause can retain them.
export const backgroundJobsByTask = new Map();

// A closed shell alone is not proof that the request to terminate its tree succeeded.
export async function stopCommandTrees(taskId, { preserveJobs = false } = {}) {
  const active = [...(activeProcsByTask.get(taskId) || [])];
  if (!preserveJobs) backgroundJobsByTask.delete(taskId);
  const results = await Promise.allSettled(active.map(async entry => {
    await entry.stop();
    return entry.treeStop;
  }));
  return {
    targeted: active.length,
    confirmed: results.every(r => r.status === 'fulfilled' && r.value === true),
  };
}

export async function cancelTaskCommands(taskId, options) {
  return (await stopCommandTrees(taskId, options)).targeted;
}

export async function shutdownCommands() {
  const tasks = new Set([...activeProcsByTask.keys(), ...backgroundJobsByTask.keys()]);
  await Promise.all([...tasks].map(taskId => cancelTaskCommands(taskId)));
}

export async function runWorkspaceCommand(workspaceRoot, options, config) {
  return startWorkspaceCommand(workspaceRoot, options, config).done;
}

export function startWorkspaceCommand(
  workspaceRoot,
  {
    taskId = null,
    background = false,
    stdin = false,
    command,
    relCwd = '.',
    timeoutSeconds = null,
    env = null,
    currentCommandCount = 0,
    redactSecrets = [],
  } = {},
  config = {}
) {
  checkBlockedCommand(command);

  const limits = config.execLimits || {};
  const maxCommands = Number(limits.maxCommandsPerTask) || 100;
  const defaultTimeout = Number(limits.defaultTimeoutSeconds) || 120;
  const maxTimeout = background
    ? Math.min(86400, Number(limits.maxJobTimeoutSeconds) || 3600)
    : Number(limits.maxTimeoutSeconds) || 900;
  const configuredBytes = Number(limits.maxOutputBytes) || 131072;
  const maxOutputBytes = background ? Math.max(1, Math.min(262144, configuredBytes)) : configuredBytes;

  if (currentCommandCount + (activeProcsByTask.get(taskId)?.size || 0) >= maxCommands) {
    throw new Error(`Execution rejected: task reached maximum command limit (${maxCommands}).`);
  }

  const { realRoot, realTarget: cwdPath } = resolveSafePath(workspaceRoot, relCwd || '.', config);
  if (!fs.statSync(cwdPath).isDirectory()) {
    throw new Error(`rel_cwd is not a directory: ${relCwd}`);
  }

  const relPosix = (() => {
    const r = path.relative(realRoot, cwdPath);
    return r === '' ? '.' : r.split(path.sep).join('/');
  })();

  const requestedTimeout = timeoutSeconds === null || timeoutSeconds === undefined
    ? defaultTimeout
    : Number(timeoutSeconds);
  if (!Number.isFinite(requestedTimeout) || requestedTimeout <= 0) {
    throw new Error('timeout_seconds must be a positive number.');
  }
  const effectiveTimeoutSec = Math.min(requestedTimeout, maxTimeout);
  const effectiveTimeoutMs = Math.round(effectiveTimeoutSec * 1000);

  const safeEnv = buildSafeEnv(process.env, env);

  const shellInfo = detectCommandShell();
  let shellExe = shellInfo.exe;
  let shellArgs;
  if (process.platform === 'win32') {
    const wrapped = [
      'try { $utf8NoBom = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = $utf8NoBom; [Console]::OutputEncoding = $utf8NoBom; $OutputEncoding = $utf8NoBom } catch {}',
      command,
    ].join('\n');
    shellArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', wrapped];
  } else {
    shellArgs = ['-lc', command];
  }

  const secrets = [...(config.redactions || [config.bridgeSecret]), ...redactSecrets].filter(Boolean);
  const startedAt = Date.now();
  const child = spawn(shellExe, shellArgs, {
    cwd: cwdPath,
    env: safeEnv,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });

  // Keep the legacy synchronous response format. Async reads use a tail
  // buffer so a failed build's final diagnostic survives a long preamble.
  const capture = (pipe) => {
    if (background) {
      const log = new OutputTail(maxOutputBytes, secrets);
      pipe.on('data', chunk => log.write(chunk));
      return log;
    }
    const chunks = [];
    let bytes = 0;
    pipe.on('data', chunk => {
      const free = maxOutputBytes - bytes;
      if (free > 0) chunks.push(chunk.subarray(0, free));
      bytes += chunk.length;
    });
    return {
      end() {},
      read: () => ({
        text: redactText(Buffer.concat(chunks).toString('utf8'), secrets),
        truncated: bytes > maxOutputBytes,
      }),
    };
  };
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  let timedOut = false;
  let cancelled = false;
  let closed = false;
  let spawnFailed = false;
  let stopping;
  function stop(timeout = false) {
    if (!closed && !stopping) {
      timedOut = timeout;
      cancelled = !timeout;
      stopping = killProcessTree(child.pid).catch(() => false);
    }
    return handle.done;
  }
  const handle = {
    stdout, stderr, stop, stdin: child.stdin,
    get treeStop() { return stopping; },
    timeout_seconds: effectiveTimeoutSec, startedAt,
  };
  // The process can close its pipe before a pending write completes.
  child.stdin?.on('error', () => child.stdin.destroy());
  registerActiveProc(taskId, handle);
  handle.done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { stop(true); }, effectiveTimeoutMs);
    child.once('error', () => { spawnFailed = true; });
    child.once('close', (code, signal) => {
      closed = true;
      clearTimeout(timer);
      unregisterActiveProc(taskId, handle);
      stdout.end();
      stderr.end();
      if (spawnFailed && !background) return reject(new Error('Failed to spawn command.'));
      const out = stdout.read({ tail_bytes: 500 });
      const err = stderr.read({ tail_bytes: 500 });
      resolve({
        cwd: relPosix,
        shell: shellInfo.exe,
        shell_version: shellInfo.version,
        command: redactText(command, secrets),
        exit_code: (timedOut || cancelled || spawnFailed) ? null : (typeof code === 'number' ? code : null),
        signal: signal || null,
        timed_out: timedOut,
        cancelled,
        timeout_seconds: effectiveTimeoutSec,
        duration_ms: Date.now() - startedAt,
        stdout: out.text,
        stderr: spawnFailed ? 'Failed to spawn command.' : err.text,
        stdout_truncated: out.truncated,
        stderr_truncated: err.truncated,
      });
    });
  });
  return handle;
}
