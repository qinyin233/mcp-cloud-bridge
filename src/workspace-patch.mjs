import fs from 'node:fs';
import crypto from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { resolveSafeWriteTarget, atomicWriteBuffer } from './workspace.mjs';
import { utf8Prefix } from './text-scan.mjs';

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const conflict = (path) => new Error('Version conflict: read ' + path + ' again before patching.');

function loadVersion(target, expected, max) {
  const { targetPath, relPosix } = target;
  if (!target.existed) throw conflict(relPosix);
  const fd = fs.openSync(targetPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > max)
      throw new Error('Patch requires an existing regular file within the write size limit.');
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const n = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!n) throw conflict(relPosix);
      offset += n;
    }
    if (fs.fstatSync(fd).size !== data.length || sha(data) !== expected) throw conflict(relPosix);
    if (data.includes(0) || !isUtf8(data)) throw new Error('Patch requires UTF-8 text.');
    return { data, mode: stat.mode };
  } finally {
    fs.closeSync(fd);
  }
}

// All edits use the original snapshot, never text newly inserted by another edit.
// Match LF input to CRLF on Windows, leaving unedited bytes untouched.
function editText(original, edits, maxBytes) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 64) throw new Error('Supply 1–64 edits per file.');
  const eol = original.match(/\r?\n/)?.[0] || '\n';
  let inputBytes = 0,
    resultBytes = Buffer.byteLength(original);
  const changes = edits
    .map(({ old_text: old, new_text: replacement }) => {
      if (typeof old !== 'string' || old === '' || typeof replacement !== 'string' || replacement.includes('\0')) {
        throw new Error('Each edit requires nonempty old_text and UTF-8 new_text.');
      }
      inputBytes += Buffer.byteLength(old) + Buffer.byteLength(replacement);
      if (inputBytes > maxBytes * 2) throw new Error('Patch input exceeds limit.');
      const match = old.replace(/\r?\n/g, eol);
      const next = replacement.replace(/\r?\n/g, eol);
      const at = original.indexOf(match);
      if (at < 0 || original.indexOf(match, at + 1) !== -1)
        throw new Error('old_text must match exactly once. Include more context.');
      resultBytes += Buffer.byteLength(next) - Buffer.byteLength(match);
      return { at, end: at + match.length, next };
    })
    .sort((a, b) => a.at - b.at);
  if (resultBytes > maxBytes) throw new Error('Patched file exceeds write limit.');
  const text = [];
  let pos = 0;
  for (const { at, end, next } of changes) {
    if (at < pos) throw new Error('Patch edits overlap.');
    text.push(original.slice(pos, at), next);
    pos = end;
  }
  text.push(original.slice(pos));
  return text.join('');
}

// Produce a single unified hunk per file, bounded independently of the patch payload.
function preview(path, before, after, limit) {
  const a = before.split('\n'),
    b = after.split('\n');
  let front = 0,
    back = 0;
  const min = Math.min(a.length, b.length);
  while (front < min && a[front] === b[front]) front++;
  while (front + back < min && a[a.length - 1 - back] === b[b.length - 1 - back]) back++;
  const oldCount = a.length - front - back,
    newCount = b.length - front - back;
  let diff = '',
    remaining = limit,
    truncated = false;
  function append(line) {
    const n = Buffer.byteLength(line);
    if (n > remaining) {
      diff += utf8Prefix(line, remaining);
      truncated = true;
      return;
    }
    diff += line;
    remaining -= n;
  }
  append(
    '--- a/' +
      path +
      '\n+++ b/' +
      path +
      '\n@@ -' +
      (front + Number(oldCount > 0)) +
      ',' +
      oldCount +
      ' +' +
      (front + Number(newCount > 0)) +
      ',' +
      newCount +
      ' @@\n',
  );
  for (let i = front; i < a.length - back && !truncated; i++) append('-' + a[i] + '\n');
  for (let i = front; i < b.length - back && !truncated; i++) append('+' + b[i] + '\n');
  return { diff, diff_truncated: truncated };
}

export function patchFiles({ files }, { task, store, config }, apply) {
  if (!Array.isArray(files) || !files.length || files.length > 16) throw new Error('Supply 1–16 files.');
  if (apply && (!task.allowWrite || config.allowWorkspaceWrite === false)) throw new Error('Write denied.');
  const limits = config.writeLimits || {};
  const maxFile = limits.maxFileBytes || 2097152;
  const maxTotal = limits.maxTotalBytesPerTask || 20971520;
  const stats = apply ? store.getWorkspaceWriteStats(task.taskId) : { count: 0, totalBytes: 0 };
  if (stats.count + files.length > (limits.maxWritesPerTask || 150)) throw new Error('Task write count exceeded.');
  const seen = new Set();
  const resolve = (rel) => resolveSafeWriteTarget(task.workspace, rel, { writeSubdir: task.writeSubdir }, config);
  const diffLimit = Math.floor((config.readOnlyLimits?.maxFileBytes || 262144) / files.length);
  let input = 0,
    output = stats.totalBytes;
  const plans = files.map((file) => {
    const { rel_path, expected_sha256, edits } = file;
    if (typeof rel_path !== 'string' || /[:\r\n]/.test(rel_path)) throw new Error('Invalid rel_path.');
    if (typeof expected_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expected_sha256))
      throw new Error('Supply expected_sha256 from workspace_read_file.');
    const target = resolve(rel_path);
    const key = process.platform === 'win32' ? target.targetPath.toLowerCase() : target.targetPath;
    if (seen.has(key)) throw new Error('Group all edits for a file in one entry.');
    seen.add(key);
    const { data: before } = loadVersion(target, expected_sha256, maxFile);
    input += before.length;
    if (input > maxTotal) throw new Error('Patch input exceeds cumulative limit.');
    const original = before.toString('utf8');
    const next = editText(original, edits, maxFile);
    const after = Buffer.from(next);
    if (after.equals(before)) throw new Error('Patch has no effect: ' + target.relPosix);
    output += after.length;
    if (output > maxTotal) throw new Error('Task cumulative write volume exceeded.');
    const result = {
      path: target.relPosix,
      before_sha256: expected_sha256,
      sha256: sha(after),
      bytes: after.length,
      edits: edits.length,
      ...preview(target.relPosix, original, next, diffLimit),
    };
    return { result, before, after };
  });
  const response = { applied: apply, files: plans.map((p) => p.result), bytes: output - stats.totalBytes };
  if (!apply) return response;

  // Synchronous critical section, no awaits. A DB savepoint covers the audit records.
  // This is rollback on failure, not a crash-atomic transaction across files.
  const written = [];
  store.db.exec('SAVEPOINT workspace_patch');
  try {
    for (const plan of plans) {
      const { result } = plan;
      const target = resolve(result.path);
      const { mode } = loadVersion(target, result.before_sha256, maxFile);
      atomicWriteBuffer(target.targetPath, target.realRoot, plan.after, mode);
      written.push(plan);
      store.recordWorkspaceWrite({
        taskId: task.taskId,
        action: 'edit',
        relPath: result.path,
        createdNew: false,
        bytes: result.bytes,
        sha256: result.sha256,
      });
    }
    store.db.exec('RELEASE workspace_patch');
  } catch (error) {
    const failed = [];
    for (const { result, before } of written.reverse()) {
      try {
        const target = resolve(result.path);
        const { mode } = loadVersion(target, result.sha256, maxFile);
        atomicWriteBuffer(target.targetPath, target.realRoot, before, mode);
      } catch {
        failed.push(result.path);
      }
    }
    store.db.exec('ROLLBACK TO workspace_patch; RELEASE workspace_patch');
    if (failed.length) throw new Error('Patch rollback incomplete. Inspect: ' + failed.join(', '));
    throw error;
  }
  return response;
}
