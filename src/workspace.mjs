import { scanText, utf8Prefix } from './text-scan.mjs';
import { currentStamp, fileStamp, loadVersion, writeReceipt } from './workspace-version.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'target',
  '.idea',
  '.vs',
  'coverage',
  '.cache',
]);

export function isIgnoredDirectory(name) {
  return DEFAULT_IGNORED_DIRS.has(name);
}

const BLOCKED_WRITE_DIRS = new Set([
  '.git',
  '.github',
  '.vscode',
  '.idea',
  '.vs',
  '.agents',
  '.agent',
  '_agents',
  '_agent',
  '.gemini',
  '.claude',
  '.codex',
  '.cursor',
  'node_modules',
]);

const SENSITIVE_EXACT_NAMES = new Set([
  '.env',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'auth.json',
  'credentials.json',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.htpasswd',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.kdbx',
  '.ppk',
]);

const BLOCKED_WRITE_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.sys',
  '.drv',
  '.msi',
  '.msp',
  '.com',
  '.scr',
  '.cpl',
  '.lnk',
  '.pif',
  '.reg',
  '.hta',
  '.vbs',
  '.vbe',
  '.wsf',
  '.wsh',
  '.jar',
]);

const ALLOWED_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const MEDIA_MIME_BY_EXT = {
  '.png': { mimeType: 'image/png', kind: 'image' },
  '.jpg': { mimeType: 'image/jpeg', kind: 'image' },
  '.jpeg': { mimeType: 'image/jpeg', kind: 'image' },
  '.webp': { mimeType: 'image/webp', kind: 'image' },
  '.gif': { mimeType: 'image/gif', kind: 'image' },
  '.bmp': { mimeType: 'image/bmp', kind: 'image' },
  '.wav': { mimeType: 'audio/wav', kind: 'audio' },
  '.mp3': { mimeType: 'audio/mpeg', kind: 'audio' },
  '.ogg': { mimeType: 'audio/ogg', kind: 'audio' },
  '.m4a': { mimeType: 'audio/mp4', kind: 'audio' },
  '.flac': { mimeType: 'audio/flac', kind: 'audio' },
  '.pdf': { mimeType: 'application/pdf', kind: 'resource' },
  '.svg': { mimeType: 'image/svg+xml', kind: 'resource' },
  '.mp4': { mimeType: 'video/mp4', kind: 'resource' },
  '.webm': { mimeType: 'video/webm', kind: 'resource' },
};

const MEDIA_KIND_BY_MIME = Object.fromEntries(
  Object.values(MEDIA_MIME_BY_EXT).map((entry) => [entry.mimeType, entry.kind])
);

export function detectMediaType(filename, explicitMimeType = null) {
  if (explicitMimeType && typeof explicitMimeType === 'string') {
    const normMime = explicitMimeType.trim().toLowerCase();
    if (MEDIA_KIND_BY_MIME[normMime]) {
      return { mimeType: normMime, kind: MEDIA_KIND_BY_MIME[normMime] };
    }
  }
  const ext = path.extname(String(filename || '')).toLowerCase();
  return MEDIA_MIME_BY_EXT[ext] || null;
}

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInside(rootDir, targetPath) {
  const root = normalizeForCompare(rootDir);
  const target = normalizeForCompare(targetPath);
  if (root === target) return true;
  const withSep = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(withSep);
}

function getHardDeniedRoots() {
  const home = os.homedir();
  const list = [
    path.join(home, '.ssh'),
    path.join(home, '.codex'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, '.kube'),
    path.join(home, '.gemini', 'config'),
    path.join(home, '.agents', 'mcp'),
    path.join(home, '.claude'),
    path.join(home, '.grok'),
  ];
  if (process.platform === 'win32') {
    list.push('C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData');
  } else {
    list.push('/etc', '/root', '/proc', '/sys');
  }
  return list;
}

export function validateWorkspaceRoot(workspacePath, config) {
  if (!workspacePath || typeof workspacePath !== 'string') {
    throw new Error('workspace must be a non-empty directory path.');
  }

  const resolved = path.resolve(workspacePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Workspace directory does not exist: ${workspacePath}`);
  }
  const realRoot = fs.realpathSync(resolved);
  const stat = fs.statSync(realRoot);
  if (!stat.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${workspacePath}`);
  }

  if (path.parse(realRoot).root === realRoot) {
    throw new Error('Filesystem root cannot be used directly as a task workspace.');
  }

  if (normalizeForCompare(realRoot) === normalizeForCompare(os.homedir())) {
    throw new Error('User home directory cannot be used directly as a task workspace; pass a project subdirectory.');
  }

  for (const denied of getHardDeniedRoots()) {
    if (isPathInside(denied, realRoot)) {
      throw new Error(`Workspace is inside a restricted system/credential directory: ${denied}`);
    }
    if (isPathInside(realRoot, denied)) {
      throw new Error(`Workspace cannot contain restricted directory: ${denied}`);
    }
  }

  const allowList = Array.isArray(config?.allowedWorkspaceRoots) ? config.allowedWorkspaceRoots : [];
  if (allowList.length === 0) throw new Error('No workspace access. Configure allowedWorkspaceRoots.');
  {
    const allowed = allowList.some((entry) => {
      try {
        const realAllowed = fs.realpathSync(path.resolve(entry));
        return isPathInside(realAllowed, realRoot);
      } catch {
        return false;
      }
    });
    if (!allowed) {
      throw new Error('Workspace path is outside configured allowedWorkspaceRoots.');
    }
  }

  return realRoot;
}

export function validateWriteSubdir(workspaceRoot, writeSubdir, config = null) {
  if (writeSubdir === undefined || writeSubdir === null || String(writeSubdir).trim() === '') {
    return null;
  }
  const realRoot = validateWorkspaceRoot(workspaceRoot, config);
  const raw = String(writeSubdir).trim();
  if (raw.includes('\u0000') || path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\') || raw.startsWith('/')) {
    throw new Error('write_subdir must be a relative path inside the workspace.');
  }
  const candidate = path.resolve(realRoot, raw);
  if (!isPathInside(realRoot, candidate)) {
    throw new Error('write_subdir escapes workspace root.');
  }
  const relPosix = toPosixRelative(realRoot, candidate);
  if (relPosix === '.') return null;

  const segments = relPosix.split('/');
  for (const seg of segments) {
    if (BLOCKED_WRITE_DIRS.has(seg.toLowerCase())) {
      throw new Error(`write_subdir cannot target protected directory "${seg}".`);
    }
    if (WINDOWS_RESERVED_NAMES.test(seg)) {
      throw new Error(`write_subdir contains reserved filename "${seg}".`);
    }
  }

  if (fs.existsSync(candidate)) {
    const lst = fs.lstatSync(candidate);
    if (lst.isSymbolicLink()) {
      throw new Error('write_subdir cannot be a symbolic link.');
    }
    if (!lst.isDirectory()) {
      throw new Error('write_subdir exists and is not a directory.');
    }
    const realSub = fs.realpathSync(candidate);
    if (!isPathInside(realRoot, realSub)) {
      throw new Error('write_subdir realpath escapes workspace root.');
    }
  }

  return relPosix;
}

export function isSensitiveFile(absPath, config) {
  if (config?.configPath && normalizeForCompare(absPath) === normalizeForCompare(config.configPath)) {
    return true;
  }
  if (config?.resolvedDbPath && config.resolvedDbPath !== ':memory:') {
    const normAbs = normalizeForCompare(absPath);
    const normDb = normalizeForCompare(config.resolvedDbPath);
    if (normAbs === normDb || normAbs === `${normDb}-wal` || normAbs === `${normDb}-shm`) {
      return true;
    }
  }

  const base = path.basename(absPath).toLowerCase();
  if (ALLOWED_ENV_TEMPLATES.has(base)) return false;
  if (SENSITIVE_EXACT_NAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  const ext = path.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

export function resolveSafePath(workspaceRoot, relPath = '.', config = null) {
  const realRoot = validateWorkspaceRoot(workspaceRoot, config);
  const raw = typeof relPath === 'string' && relPath.trim() !== '' ? relPath.trim() : '.';

  if (raw.includes('\u0000') || path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\') || raw.startsWith('/')) {
    throw new Error('Path must be relative to the task workspace root.');
  }

  const candidate = path.resolve(realRoot, raw);
  if (!isPathInside(realRoot, candidate)) {
    throw new Error('Access denied: path escapes the task workspace root.');
  }

  if (!fs.existsSync(candidate)) {
    throw new Error(`Path not found in workspace: ${raw}`);
  }

  const realTarget = fs.realpathSync(candidate);
  if (!isPathInside(realRoot, realTarget)) {
    throw new Error('Access denied: symlink target escapes the task workspace root.');
  }

  return { realRoot, realTarget };
}

function toPosixRelative(root, target) {
  const rel = path.relative(root, target);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '::GLOBSTAR_DIR::')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/::GLOBSTAR_DIR::/g, '(?:.*/)?')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

export function resolveSafeWriteTarget(workspaceRoot, relPath, { writeSubdir = null } = {}, config = {}) {
  if (!relPath || typeof relPath !== 'string' || relPath.trim() === '') {
    throw new Error('rel_path is required.');
  }
  const realRoot = validateWorkspaceRoot(workspaceRoot, config);
  const validatedSubdir = validateWriteSubdir(realRoot, writeSubdir, config);
  const effectiveWriteRoot = validatedSubdir ? path.resolve(realRoot, validatedSubdir) : realRoot;

  const raw = relPath.trim();
  if (raw.includes('\u0000') || path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\') || raw.startsWith('/')) {
    throw new Error('rel_path must be a relative path inside the workspace.');
  }

  const candidate = path.resolve(realRoot, raw);
  if (!isPathInside(realRoot, candidate)) {
    throw new Error('Access denied: write path escapes workspace root.');
  }
  if (!isPathInside(effectiveWriteRoot, candidate)) {
    throw new Error(`Access denied: write path is outside allowed write_subdir "${validatedSubdir}".`);
  }
  if (normalizeForCompare(candidate) === normalizeForCompare(realRoot) ||
      normalizeForCompare(candidate) === normalizeForCompare(effectiveWriteRoot)) {
    throw new Error('rel_path must point to a file, not the workspace root directory.');
  }

  const relPosix = toPosixRelative(realRoot, candidate);
  const segments = relPosix.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Invalid path segment "${seg}".`);
    }
    if (WINDOWS_RESERVED_NAMES.test(seg) || /[. ]$/.test(seg)) {
      throw new Error(`Invalid or reserved filename segment "${seg}".`);
    }
    if (i < segments.length - 1 && BLOCKED_WRITE_DIRS.has(seg.toLowerCase())) {
      throw new Error(`Access denied: writing inside protected directory "${seg}" is blocked.`);
    }
  }

  const fileName = segments[segments.length - 1];
  const ext = path.extname(fileName).toLowerCase();
  if (BLOCKED_WRITE_EXTENSIONS.has(ext)) {
    throw new Error(`Access denied: writing executable/system file extension "${ext}" is blocked.`);
  }
  if (isSensitiveFile(candidate, config)) {
    throw new Error('Access denied: writing sensitive credential/secret files is blocked.');
  }

  // Walk every existing path segment from realRoot down to candidate and block any symlink/junction
  let cur = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    if (fs.existsSync(cur)) {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new Error(`Access denied: symbolic link encountered in write path ("${segments[i]}").`);
      }
      const realCur = fs.realpathSync(cur);
      if (!isPathInside(realRoot, realCur)) {
        throw new Error('Access denied: resolved path escapes workspace root.');
      }
      if (i < segments.length - 1 && !lst.isDirectory()) {
        throw new Error(`Parent path component is not a directory: ${segments.slice(0, i + 1).join('/')}`);
      }
      if (i === segments.length - 1 && lst.isDirectory()) {
        throw new Error(`Target path is a directory, not a file: ${relPosix}`);
      }
    }
  }

  return {
    realRoot,
    effectiveWriteRoot,
    targetPath: candidate,
    relPosix,
    existed: fs.existsSync(candidate),
  };
}

export function atomicWriteBuffer(targetPath, realRoot, buf, mode = null, expectedStamp) {
  const original = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  const before = fileStamp(original);
  if (original && !original.isFile()) throw new Error('Expected an ordinary file.');
  if (expectedStamp !== undefined && expectedStamp !== before)
    throw new Error('Version conflict: file changed before writing.');
  const permissions = mode ?? (original ? Number(original.mode & 0o777n) : 0o600);
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true });

  const realParent = fs.realpathSync(parentDir);
  if (!isPathInside(realRoot, realParent)) {
    throw new Error('Access denied: parent directory realpath escapes workspace root.');
  }

  const tmpPath = path.join(realParent, `.mcpbridge.tmp.${crypto.randomBytes(8).toString('hex')}`);
  try {
    fs.writeFileSync(tmpPath, buf, { flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(tmpPath, permissions & 0o777);
    if (currentStamp(targetPath) !== before) throw new Error('Version conflict: file changed during write.');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  const after = currentStamp(targetPath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { bytes: buf.length, sha256, [writeReceipt]: { before, after } };
}

export function workspaceWriteFile(
  workspaceRoot,
  { relPath, content, overwrite = false, writeSubdir = null, currentWriteCount = 0, currentTotalBytes = 0 } = {},
  config = {}
) {
  if (typeof content !== 'string') {
    throw new Error('content must be a UTF-8 string.');
  }
  if (content.includes('\u0000')) {
    throw new Error('Refusing to write binary content containing NUL bytes.');
  }

  const limits = config.writeLimits || {};
  const maxFileBytes = limits.maxFileBytes || 2097152;
  const maxWrites = limits.maxWritesPerTask || 150;
  const maxTotalBytes = limits.maxTotalBytesPerTask || 20971520;

  const byteLen = Buffer.byteLength(content, 'utf8');
  if (byteLen > maxFileBytes) {
    throw new Error(`Write rejected: file size (${byteLen} bytes) exceeds limit (${maxFileBytes} bytes).`);
  }
  if (currentWriteCount >= maxWrites) {
    throw new Error(`Write rejected: task reached maximum write operations limit (${maxWrites}).`);
  }
  if (currentTotalBytes + byteLen > maxTotalBytes) {
    throw new Error(`Write rejected: task cumulative write volume exceeds limit (${maxTotalBytes} bytes).`);
  }

  const resolved = resolveSafeWriteTarget(workspaceRoot, relPath, { writeSubdir }, config);
  if (resolved.existed && !overwrite) {
    throw new Error(
      `File already exists: "${resolved.relPosix}". Set overwrite=true to replace it, or use workspace_edit_file for targeted edits.`
    );
  }

  return {
    path: resolved.relPosix,
    created: !resolved.existed,
    overwritten: resolved.existed,
    ...atomicWriteBuffer(resolved.targetPath, resolved.realRoot, Buffer.from(content), null, resolved.existed ? undefined : null),
  };
}

export function workspaceEditFile(
  workspaceRoot,
  { relPath, oldText, newText, replaceAll = false, writeSubdir = null, currentWriteCount = 0, currentTotalBytes = 0 } = {},
  config = {}
) {
  if (typeof oldText !== 'string' || oldText.length === 0 || !oldText.isWellFormed()) {
    throw new Error('old_text must be a non-empty UTF-8 string.');
  }
  if (typeof newText !== 'string' || !newText.isWellFormed()) {
    throw new Error('new_text must be a UTF-8 string.');
  }
  if (newText.includes('\u0000')) {
    throw new Error('Refusing to write binary content containing NUL bytes.');
  }

  const limits = config.writeLimits || {};
  const maxFileBytes = limits.maxFileBytes || 2097152;
  const maxWrites = limits.maxWritesPerTask || 150;
  const maxTotalBytes = limits.maxTotalBytesPerTask || 20971520;

  if (currentWriteCount >= maxWrites) {
    throw new Error(`Edit rejected: task reached maximum write operations limit (${maxWrites}).`);
  }

  const resolved = resolveSafeWriteTarget(workspaceRoot, relPath, { writeSubdir }, config);
  if (!resolved.existed) {
    throw new Error(`File does not exist: ${resolved.relPosix}`);
  }

  const before = loadVersion(resolved, null, maxFileBytes);
  const existingText = before.data.toString('utf8');
  let occurrences = 0;
  for (let i = existingText.indexOf(oldText); i !== -1; i = existingText.indexOf(oldText, i + oldText.length))
    occurrences++;
  if (occurrences === 0) {
    throw new Error(`old_text not found in ${resolved.relPosix}.`);
  }
  if (occurrences > 1 && !replaceAll) {
    throw new Error(
      `old_text matched ${occurrences} times in ${resolved.relPosix}; include more surrounding context or set replace_all=true.`
    );
  }

  const byteLen = before.data.length + occurrences * (Buffer.byteLength(newText) - Buffer.byteLength(oldText));
  if (byteLen > maxFileBytes) {
    throw new Error(`Edit rejected: resulting file size (${byteLen} bytes) exceeds limit (${maxFileBytes} bytes).`);
  }
  if (currentTotalBytes + byteLen > maxTotalBytes) {
    throw new Error(`Edit rejected: task cumulative write volume exceeds limit (${maxTotalBytes} bytes).`);
  }

  const updatedText = existingText.replaceAll(oldText, () => newText);
  return {
    path: resolved.relPosix,
    replacements: occurrences,
    ...atomicWriteBuffer(resolved.targetPath, resolved.realRoot, Buffer.from(updatedText), before.mode, before.stamp),
  };
}

export function workspaceDeleteFile(
  workspaceRoot,
  { relPath, writeSubdir = null, lookupOwner } = {},
  config = {}
) {
  const resolved = resolveSafeWriteTarget(workspaceRoot, relPath, { writeSubdir }, config);
  if (!resolved.existed) {
    throw new Error(`File does not exist: ${resolved.relPosix}`);
  }
  const owned = lookupOwner?.(resolved.relPosix);
  if (!owned?.owned_version || !owned.sha256)
    throw new Error('Delete denied: current file version is not owned by this task.');
  if (currentStamp(resolved.targetPath) !== owned.owned_version)
    throw new Error('Delete denied: file changed since this task wrote it.');
  const current = loadVersion(resolved, owned.sha256, owned.bytes, false);
  if (current.stamp !== owned.owned_version || currentStamp(resolved.targetPath) !== owned.owned_version)
    throw new Error('Delete denied: file changed while checking ownership.');
  fs.unlinkSync(resolved.targetPath);
  return {
    path: resolved.relPosix,
    deleted: true,
  };
}

export function workspaceListFiles(workspaceRoot, { relDir = '.', maxDepth = 3, maxEntries = null } = {}, config = {}) {
  const limits = config.readOnlyLimits || {};
  const entryCap = Math.max(1, Math.min(Number(maxEntries) || limits.maxListEntries || 1000, limits.maxListEntries || 1000));
  const depthCap = Math.max(1, Math.min(Number(maxDepth) || 3, 8));

  const { realRoot, realTarget } = resolveSafePath(workspaceRoot, relDir, config);
  if (!fs.statSync(realTarget).isDirectory()) {
    throw new Error(`Target is not a directory: ${relDir}`);
  }

  const entries = [];
  let truncated = false;

  function walk(currentDir, depth) {
    if (entries.length >= entryCap) {
      truncated = true;
      return;
    }
    let dirItems;
    try {
      dirItems = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirItems.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of dirItems) {
      if (entries.length >= entryCap) {
        truncated = true;
        return;
      }
      const fullPath = path.join(currentDir, item.name);
      let realItem;
      try {
        realItem = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      if (!isPathInside(realRoot, realItem)) continue;

      let st;
      try {
        st = fs.statSync(realItem);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        if (isIgnoredDirectory(item.name)) continue;
        entries.push({
          path: toPosixRelative(realRoot, realItem) + '/',
          type: 'dir',
        });
        if (depth < depthCap) {
          walk(realItem, depth + 1);
        }
      } else if (st.isFile()) {
        if (isSensitiveFile(realItem, config)) continue;
        entries.push({
          path: toPosixRelative(realRoot, realItem),
          type: 'file',
          bytes: st.size,
        });
      }
    }
  }

  walk(realTarget, 1);
  return {
    baseDir: toPosixRelative(realRoot, realTarget),
    entries,
    truncated,
  };
}

export function workspaceReadFile(workspaceRoot, { relPath, startLine = 1, startByte = 0, endLine = null, tailLines = null, deadline } = {}, config = {}) {
  if (!relPath || typeof relPath !== 'string') throw new Error('rel_path is required.');
  const limits = config.readOnlyLimits || {};
  const maxBytes = limits.maxFileBytes || 262144;
  const maxLines = limits.maxLinesPerRead || 1500;
  const { realRoot, realTarget } = resolveSafePath(workspaceRoot, relPath, config);
  if (isSensitiveFile(realTarget, config)) throw new Error('Access denied: reading sensitive credential/secret files is blocked.');
  if (!fs.statSync(realTarget).isFile()) throw new Error('Target is not a regular file.');
  const tail = tailLines != null;
  if (!Number.isSafeInteger(startByte) || startByte < 0 || (tail && startByte))
    throw new Error('start_byte must be a nonnegative integer for a line read.');
  const start = Math.max(1, Math.floor(Number(startLine) || 1));
  const end = Math.min(start + maxLines - 1, endLine == null ? Infinity : Math.max(start, Number(endLine)));
  const cap = tail ? Math.max(1, Math.min(maxLines, Math.floor(Number(tailLines) || 50))) : maxLines;
  const selected = [];
  let used = 0, clipped = false, full = false, omitted = false, resumeByte = null;
  const meta = scanText(realTarget, {
    startLine: start, startByte, hash: true, lineBytes: maxBytes, maxBytes: limits.maxScanBytes || 256 * 1024 * 1024,
    deadline: deadline ?? Date.now() + 8000,
  }, (line, no, overflow, last) => {
    if (tail ? (last && !line && no > 1) : (full || no < start || no > end)) return;
    let text = no + ': ' + line;
    let bytes = Buffer.byteLength(text) + 1;
    if (!tail && selected.length && (overflow || used + bytes > maxBytes)) {
      full = true;
      return;
    }
    if (bytes > maxBytes || overflow) {
      text = utf8Prefix(text, maxBytes - 1);
      bytes = Buffer.byteLength(text) + 1;
      clipped = true;
      if (!tail) {
        const taken = bytes - 1 - Buffer.byteLength(no + ': ');
        if (taken > 0) resumeByte = startByte + taken;
        full = true;
      }
    }
    while (tail && selected.length && (selected.length >= cap || used + bytes > maxBytes)) {
      omitted = true;
      used -= selected.shift().bytes;
    }
    selected.push({ no, text, bytes });
    used += bytes;
  });
  const actualEnd = selected.at(-1)?.no ?? start - 1;
  const next = resumeByte != null ? actualEnd : !tail && actualEnd < meta.totalLines ? actualEnd + 1 : null;
  return {
    path: toPosixRelative(realRoot, realTarget),
    startLine: selected[0]?.no ?? start,
    endLine: actualEnd,
    ...meta,
    truncated: clipped || omitted || next != null,
    lineTruncated: clipped,
    nextStartLine: next,
    nextStartByte: resumeByte ?? (next != null ? 0 : null),
    content: selected.map(item => item.text).join('\n'),
  };
}

export function workspaceSearch(
  workspaceRoot,
  { query, relDir = '.', glob = null, caseSensitive = false, regex = false, maxMatches = null, cursor = null, filterLine } = {},
  config = {}
) {
  if (!query || typeof query !== 'string' || query.length > 2048) throw new Error('query is required (max 2048 characters).');
  const limits = config.readOnlyLimits || {};
  const matchCap = Math.max(1, Math.min(Number(maxMatches) || limits.maxSearchMatches || 500, limits.maxSearchMatches || 500));
  const maxFiles = limits.maxSearchFiles || 10000;
  const chunkBytes = limits.maxSearchFileBytes || 2097152;
  const byteCap = limits.maxFileBytes || 262144;
  const scanCap = limits.maxScanBytes || 256 * 1024 * 1024;
  const { realRoot, realTarget } = resolveSafePath(workspaceRoot, relDir, config);
  if (!fs.statSync(realTarget).isDirectory()) throw new Error('Search root is not a directory.');
  if (glob && (typeof glob !== 'string' || glob.length > 256)) throw new Error('Invalid glob.');
  const globRe = glob ? globToRegExp(glob) : null;
  const pattern = new RegExp(regex ? query : query.replace(/[.*+?$^{}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i');
  const test = filterLine || ((line) => {
    const hit = pattern.exec(line);
    return hit && { column: hit.index + 1 };
  });
  const matches = [];
  const skipped = {};
  const skip = reason => { skipped[reason] = (skipped[reason] || 0) + 1; };
  const encode = (file, line) => Buffer.from(JSON.stringify([file, line])).toString('base64url');
  let resume = null;
  if (cursor != null) {
    if (typeof cursor !== 'string' || cursor.length > 8192) throw new Error('Invalid cursor.');
    try { resume = JSON.parse(Buffer.from(cursor, 'base64url')); } catch { throw new Error('Invalid cursor.'); }
    if (!Array.isArray(resume) || typeof resume[0] !== 'string' || !Number.isSafeInteger(resume[1]) || resume[1] < 1) throw new Error('Invalid cursor.');
  }
  const deadline = Date.now() + 8000;
  let filesScanned = 0, scannedBytes = 0, outputBytes = 0, entries = 0;
  let stopped = false, nextCursor = null;
  function scanDir(current, depth) {
    if (depth > 64) { skip('depth'); return; }
    const children = [];
    try {
      const dir = fs.opendirSync(current);
      try {
        let item;
        while ((item = dir.readSync())) {
          if (++entries > 100000 || Date.now() > deadline) { skip('directoryBudget'); stopped = true; break; }
          children.push(item);
        }
      } finally { dir.closeSync(); }
    } catch { skip('unreadableDirectory'); return; }
    children.sort((a,b) => a.name.localeCompare(b.name));
    for (const item of children) {
      if (stopped) return;
      if (Date.now() > deadline) { skip('timeBudget'); stopped = true; return; }
      const file = path.join(current, item.name);
      if (item.isSymbolicLink()) { skip('symlink'); continue; }
      if (item.isDirectory() && isIgnoredDirectory(item.name)) continue;
      const rel = toPosixRelative(realRoot, file);
      if (item.isFile() && globRe && !globRe.test(rel) && !globRe.test(item.name)) continue;
      if (item.isFile() && isSensitiveFile(file, config)) continue;
      if (item.isFile() && resume && rel !== resume[0]) continue;
      try {
        const real = fs.realpathSync(file);
        if (!isPathInside(realRoot, real) || normalizeForCompare(real) !== normalizeForCompare(file)) { skip('symlink'); continue; }
        if (item.isDirectory()) { scanDir(real, depth + 1); continue; }
        if (!item.isFile()) continue;
        const from = resume?.[1] ?? 1;
        resume = null;
        const size = fs.statSync(real).size;
        if (size > scanCap) { skip('fileTooLarge'); continue; }
        if (filesScanned >= maxFiles || scannedBytes + size > scanCap) {
          nextCursor = encode(rel, from);
          stopped = true;
          return;
        }
        filesScanned++;
        scannedBytes += size;
        scanText(real, { chunkBytes, maxBytes: size, lineBytes: Math.min(chunkBytes, 1024 * 1024), deadline }, (line, no, overflow) => {
          if (no < from) return;
          if (overflow) skip('longLine');
          const hit = test(line);
          if (!hit) return;
          const index = (hit.column || 1) - 1;
          const width = Math.max(300, query.length);
          let start = Math.max(0, index - Math.floor((width - query.length) / 2));
          if (start && /[\uDC00-\uDFFF]/.test(line[start])) start--;
          let end = Math.max(start + width, index + query.length);
          if (end < line.length && /[\uDC00-\uDFFF]/.test(line[end])) end++;
          const row = {
            path: rel, line: no, text: line.slice(start, end), fragmentColumn: start + 1,
            byteOffset: Buffer.byteLength(line.slice(0, index)), ...hit,
          };
          let bytes = Buffer.byteLength(JSON.stringify(row));
          if (bytes > byteCap) {
            // Retain the match even with a small output budget. Resume on a new
            // page only if the full record would fit that page.
            row.fragmentColumn = index + 1;
            row.text = '';
            const available = byteCap - Buffer.byteLength(JSON.stringify(row));
            row.text = utf8Prefix(line.slice(index, end), Math.max(0, available));
            if (!row.text || (!regex && !filterLine && row.text.length < query.length)) {
              skip('outputBudget');
              return;
            }
            bytes = Buffer.byteLength(JSON.stringify(row));
          }
          if (matches.length >= matchCap || outputBytes + bytes > byteCap) {
            if (!matches.length) skip('outputBudget');
            else nextCursor = encode(rel, no);
            stopped = true;
            return true;
          }
          matches.push(row);
          outputBytes += bytes;
        });
      } catch (err) {
        skip(/binary file/.test(err.message) ? 'binary' : /time limit/.test(err.message) ? 'timeBudget' : 'unreadableFile');
      }
    }
  }
  scanDir(realTarget, 0);
  if (resume) throw new Error('Cursor no longer matches the search scope. Restart search.');
  const skippedCount = Object.values(skipped).reduce((a, b) => a + b, 0);
  const complete = !stopped && !skippedCount;
  return { query, baseDir: toPosixRelative(realRoot, realTarget), filesScanned, matches, truncated: !complete, complete, skippedCount, skipped, nextCursor };
}

export function workspaceReadMedia(workspaceRoot, { relPath } = {}, config = {}) {
  if (!relPath || typeof relPath !== 'string') {
    throw new Error('rel_path is required.');
  }
  const maxMediaBytes = Number(config.mediaLimits?.maxMediaBytes) || 10485760;
  const { realRoot, realTarget } = resolveSafePath(workspaceRoot, relPath, config);
  if (isSensitiveFile(realTarget, config)) {
    throw new Error('Access denied: reading sensitive credential/secret files is blocked.');
  }
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`Target is not a regular file: ${relPath}`);
  }
  const mediaInfo = detectMediaType(realTarget);
  if (!mediaInfo) {
    throw new Error(
      `Unsupported media file extension "${path.extname(realTarget) || '(none)'}". Supported: ${Object.keys(MEDIA_MIME_BY_EXT).join(', ')}`
    );
  }
  if (stat.size > maxMediaBytes) {
    throw new Error(`Media file size (${stat.size} bytes) exceeds limit (${maxMediaBytes} bytes).`);
  }
  const buf = fs.readFileSync(realTarget);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    path: toPosixRelative(realRoot, realTarget),
    mimeType: mediaInfo.mimeType,
    kind: mediaInfo.kind,
    bytes: buf.length,
    sha256,
    dataBase64: buf.toString('base64'),
  };
}

export function workspaceWriteMedia(
  workspaceRoot,
  { relPath, dataBase64, overwrite = false, writeSubdir = null, currentWriteCount = 0, currentTotalBytes = 0 } = {},
  config = {}
) {
  if (typeof dataBase64 !== 'string' || dataBase64.trim() === '') {
    throw new Error('data_base64 must be a non-empty base64 string.');
  }
  const resolved = resolveSafeWriteTarget(workspaceRoot, relPath, { writeSubdir }, config);
  const mediaInfo = detectMediaType(resolved.targetPath);
  if (!mediaInfo) {
    throw new Error(
      `Unsupported media file extension "${path.extname(resolved.targetPath) || '(none)'}". Supported: ${Object.keys(MEDIA_MIME_BY_EXT).join(', ')}`
    );
  }
  if (resolved.existed && !overwrite) {
    throw new Error(`File already exists: "${resolved.relPosix}". Set overwrite=true to replace it.`);
  }

  const cleaned = dataBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new Error('data_base64 is not valid base64.');
  }
  const buf = Buffer.from(cleaned, 'base64');

  const maxMediaBytes = Number(config.mediaLimits?.maxMediaBytes) || 10485760;
  const writeLimits = config.writeLimits || {};
  const maxWrites = Number(writeLimits.maxWritesPerTask) || 150;
  const maxTotalBytes = Number(writeLimits.maxTotalBytesPerTask) || 20971520;

  if (buf.length > maxMediaBytes) {
    throw new Error(`Media write rejected: decoded size (${buf.length} bytes) exceeds limit (${maxMediaBytes} bytes).`);
  }
  if (currentWriteCount >= maxWrites) {
    throw new Error(`Media write rejected: task reached maximum write operations limit (${maxWrites}).`);
  }
  if (currentTotalBytes + buf.length > maxTotalBytes) {
    throw new Error(`Media write rejected: task cumulative write volume exceeds limit (${maxTotalBytes} bytes).`);
  }

  return {
    path: resolved.relPosix,
    mimeType: mediaInfo.mimeType,
    kind: mediaInfo.kind,
    created: !resolved.existed,
    overwritten: resolved.existed,
    ...atomicWriteBuffer(resolved.targetPath, resolved.realRoot, buf, null, resolved.existed ? undefined : null),
  };
}

export function validateDispatchAttachments(attachments, workspaceRoot, config = {}) {
  if (!attachments) return [];
  if (!Array.isArray(attachments)) {
    throw new Error('attachments must be an array.');
  }
  const maxCount = Number(config.mediaLimits?.maxAttachmentsPerTask) || 8;
  const maxMediaBytes = Number(config.mediaLimits?.maxMediaBytes) || 10485760;
  if (attachments.length > maxCount) {
    throw new Error(`Too many attachments (${attachments.length}); max is ${maxCount}.`);
  }
  const normalized = [];
  for (let i = 0; i < attachments.length; i += 1) {
    const item = attachments[i];
    if (typeof item === 'string') {
      if (!workspaceRoot) {
        throw new Error(`attachments[${i}] ("${item}") requires a workspace to resolve relative path.`);
      }
      const media = workspaceReadMedia(workspaceRoot, { relPath: item }, config);
      normalized.push({
        source: 'workspace',
        rel_path: media.path,
        filename: path.basename(media.path),
        mime_type: media.mimeType,
        kind: media.kind,
        bytes: media.bytes,
        sha256: media.sha256,
      });
      continue;
    }
    if (!item || typeof item !== 'object') {
      throw new Error(`attachments[${i}] must be a workspace rel_path string or an attachment object.`);
    }
    if (item.rel_path) {
      if (!workspaceRoot) {
        throw new Error(`attachments[${i}].rel_path requires a workspace.`);
      }
      const media = workspaceReadMedia(workspaceRoot, { relPath: String(item.rel_path) }, config);
      normalized.push({
        source: 'workspace',
        rel_path: media.path,
        filename: path.basename(media.path),
        mime_type: media.mimeType,
        kind: media.kind,
        bytes: media.bytes,
        sha256: media.sha256,
      });
    } else if (item.data_base64) {
      const filename = String(item.filename || `attachment_${i + 1}`);
      const mediaInfo = detectMediaType(filename, item.mime_type || null);
      if (!mediaInfo) {
        throw new Error(`attachments[${i}] has unsupported media type (${item.mime_type || filename}).`);
      }
      const cleaned = String(item.data_base64).replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
        throw new Error(`attachments[${i}].data_base64 is not valid base64.`);
      }
      const buf = Buffer.from(cleaned, 'base64');
      if (buf.length > maxMediaBytes) {
        throw new Error(`attachments[${i}] size (${buf.length} bytes) exceeds limit (${maxMediaBytes} bytes).`);
      }
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      normalized.push({
        source: 'inline',
        rel_path: null,
        filename,
        mime_type: mediaInfo.mimeType,
        kind: mediaInfo.kind,
        bytes: buf.length,
        sha256,
        data_base64: cleaned,
      });
    } else {
      throw new Error(`attachments[${i}] must specify either rel_path or data_base64.`);
    }
  }
  return normalized;
}

export function mediaToMcpContentBlock({ kind, mimeType, dataBase64, pathOrName }) {
  if (kind === 'image') {
    return { type: 'image', data: dataBase64, mimeType };
  }
  if (kind === 'audio') {
    return { type: 'audio', data: dataBase64, mimeType };
  }
  return {
    type: 'resource',
    resource: {
      uri: `mcp-cloud-bridge://media/${encodeURIComponent(pathOrName || 'file')}`,
      mimeType,
      blob: dataBase64,
    },
  };
}
