import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasActiveCommands } from './exec.mjs';
import { utf8Prefix } from './text-scan.mjs';
import {
  atomicWriteBuffer,
  isPathInside,
  isSensitiveFile,
  resolveSafeWriteTarget,
  validateWorkspaceRoot,
  validateWriteSubdir,
} from './workspace.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const limit = { files: 10000, bytes: 128 * 1024 * 1024, file: 16 * 1024 * 1024, changes: 500 };
const omitted = new Set([
  '.git',
  '.hg',
  '.svn',
  '.github',
  '.vscode',
  '.idea',
  '.vs',
  '.agents',
  '.agent',
  '_agents',
  '_agent',
  '.gemini',
  '.codex',
  '.claude',
  '.cursor',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'target',
  'coverage',
  '.cache',
  '.pytest_cache',
  '.ruff_cache',
  '.mypy_cache',
]);
const registry = new WeakMap();
const identity = (file) => {
  const s = fs.lstatSync(file, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink()) throw Error('Expected a real directory.');
  return s.dev + ':' + s.ino;
};
const active = (store) =>
  store.db
    .prepare(
      "SELECT workspace,allow_write,allow_exec,write_subdir FROM tasks WHERE workspace IS NOT NULL AND status NOT IN ('completed','failed','cancelled')",
    )
    .all();
const overlaps = (a, b) => isPathInside(a, b) || isPathInside(b, a);
const stat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });

function init(store) {
  if (registry.has(store)) return;
  store.db.exec(
    'CREATE TABLE IF NOT EXISTS task_isolation (task_id TEXT PRIMARY KEY, source TEXT NOT NULL, workspace TEXT UNIQUE NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, source_id TEXT NOT NULL, tree_id TEXT NOT NULL, git_marker TEXT, manifest TEXT NOT NULL, files INTEGER NOT NULL, bytes INTEGER NOT NULL, skipped INTEGER NOT NULL)',
  );
  store.db.exec(
    'CREATE TABLE IF NOT EXISTS isolation_merges (task_id TEXT NOT NULL, review_id TEXT NOT NULL, changes TEXT NOT NULL, created_at TEXT NOT NULL)',
  );
  registry.set(store, new Map());
}

function lookup(store, id, full = false) {
  init(store);
  const cols = full ? '*' : 'mode,workspace,source AS source_workspace,state,files,bytes,skipped';
  return store.db.prepare('SELECT ' + cols + ' FROM task_isolation WHERE task_id=?').get(id) ?? null;
}

export function isolationInfo(store, taskId) {
  return lookup(store, taskId);
}

// Extend a non-empty in-memory allowlist with this one generated directory.
// Never persist it to config.json or grant access to the surrounding temp folder.
function register(store, config, workspace) {
  const roots = config.allowedWorkspaceRoots;
  if (!Array.isArray(roots) || !roots.length || roots.includes(workspace)) return;
  config.allowedWorkspaceRoots = [...roots, workspace];
  registry.get(store).set(workspace, config);
}
function unregister(store, workspace) {
  const config = registry.get(store).get(workspace);
  if (config) config.allowedWorkspaceRoots = config.allowedWorkspaceRoots.filter((p) => p !== workspace);
  registry.get(store).delete(workspace);
}

function assertRoots(row, config) {
  const { source, workspace } = row;
  if (validateWorkspaceRoot(source, config) !== source || identity(source) !== row.source_id)
    throw Error('Original workspace changed or moved.');
  if (
    path.dirname(workspace) !== fs.realpathSync(os.tmpdir()) ||
    !/^mcp-isolated-[a-zA-Z0-9]{6}$/.test(path.basename(workspace)) ||
    fs.realpathSync(workspace) !== workspace ||
    identity(workspace) !== row.tree_id ||
    overlaps(source, workspace)
  )
    throw Error('Unrecognized isolated directory.');
}

export function restoreIsolations(store, config) {
  init(store);
  const rows = store.db
    .prepare("SELECT source,workspace,source_id,tree_id FROM task_isolation WHERE state!='cleaned'")
    .all();
  for (const row of rows) {
    try {
      assertRoots(row, config);
      register(store, config, row.workspace);
    } catch {
      // A missing directory or newly restricted source must not expand the allowlist.
    }
  }
}

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  try {
    return execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'gc.auto=0',
        '-c',
        'submodule.recurse=false',
        ...args,
      ],
      {
        cwd,
        env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
        windowsHide: true,
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
      },
    ).trim();
  } catch (e) {
    throw Error('Git ' + args[0] + ' failed. Check Git availability, HEAD and worktree registration.', {
      cause: e,
    });
  }
}

function gitAvailable(source, mode) {
  if (mode === 'snapshot') return false;
  const meta = stat(path.join(source, '.git'));
  if (meta && !meta.isSymbolicLink()) {
    try {
      if (
        // Git and Node can spell the same Windows directory differently.
        identity(fs.realpathSync(git(source, 'rev-parse', '--show-toplevel'))) === identity(source) &&
        git(source, 'rev-parse', '--verify', 'HEAD^{commit}')
      )
        return true;
    } catch (e) {
      if (mode === 'git') throw e;
    }
  }
  if (mode === 'git') throw Error('Git isolation needs a Git project root with an existing commit.');
  return false;
}

function removeCopy(row, config) {
  assertRoots(row, config);
  if (row.mode === 'git') {
    const marker = path.join(row.workspace, '.git');
    if (!stat(marker)?.isFile() || load(marker)?.hash !== row.git_marker)
      throw Error('Worktree metadata changed. Manual review needed.');
    git(row.source, 'worktree', 'remove', '--force', '--', row.workspace);
  } else {
    fs.rmSync(row.workspace, { recursive: true, force: false, maxRetries: 2 });
  }
}

// Keep source bytes out of SQLite. Read bounded regular files only.
function load(file) {
  const s = stat(file);
  if (!s) return null;
  if (!s.isFile() || s.nlink !== 1 || s.size > limit.file)
    throw Error('Isolation requires single-link regular files up to 16 MiB.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const b = fs.fstatSync(fd);
    if (b.ino !== s.ino || b.dev !== s.dev || !b.isFile() || b.nlink !== 1 || b.size !== s.size)
      throw Error('File changed during isolation.');
    const data = Buffer.alloc(s.size);
    for (let i = 0; i < data.length; ) {
      const n = fs.readSync(fd, data, i, data.length - i, i);
      if (!n) throw Error('Short read during isolation.');
      i += n;
    }
    if (fs.fstatSync(fd).size !== data.length) throw Error('File changed during isolation.');
    return { data, mode: s.mode & 0o777, hash: digest(data) };
  } finally {
    fs.closeSync(fd);
  }
}

function scan(root, config, destination = null, gitWorktree = false) {
  const hashes = new Map();
  let bytes = 0,
    visited = 0,
    skipped = 0;
  function walk(folder, prefix, depth) {
    if (depth > 40) throw Error('Isolation depth limit reached.');
    for (const name of fs.readdirSync(folder).sort()) {
      if (++visited > limit.files) throw Error('Isolation exceeds 10000 entries.');
      if (name === '.git' && !prefix && (destination || gitWorktree)) continue;
      const file = path.join(folder, name);
      const rel = prefix + name;
      const info = fs.lstatSync(file);
      if (
        omitted.has(name.toLowerCase()) ||
        info.isSymbolicLink() ||
        name !== name.trim() ||
        /[:\\\x00-\x1f]|[.]$/.test(name) ||
        isSensitiveFile(file, config)
      ) {
        skipped++;
        continue;
      }
      if (info.isDirectory()) {
        if (destination) fs.mkdirSync(path.join(destination, rel));
        walk(file, rel + '/', depth + 1);
        continue;
      }
      if (!info.isFile() || info.nlink !== 1) {
        skipped++;
        continue;
      }
      // Filter the same protected extensions and file names as direct workspace edits.
      try {
        resolveSafeWriteTarget(root, rel, {}, config);
      } catch {
        skipped++;
        continue;
      }
      bytes += info.size;
      if (bytes > limit.bytes) throw Error('Isolation exceeds 128 MiB.');
      const current = load(file);
      if (!current || current.data.length !== info.size) throw Error('File changed during isolation.');
      hashes.set(rel, current.hash);
      if (destination)
        fs.writeFileSync(path.join(destination, rel), current.data, { flag: 'wx', mode: current.mode });
    }
  }
  walk(root, '', 0);
  return { hashes, bytes, skipped };
}

export function prepareIsolation({ store, config, taskId, workspace, mode = 'auto', writeSubdir = null }) {
  init(store);
  if (!['auto', 'git', 'snapshot'].includes(mode)) throw Error('Unknown isolation mode.');
  const source = validateWorkspaceRoot(workspace, config);
  validateWriteSubdir(source, writeSubdir, config);
  if (lookup(store, taskId)) throw Error('Task already has an isolated workspace.');
  const tempRoot = fs.realpathSync(os.tmpdir());
  if (isPathInside(source, tempRoot)) throw Error('Isolation temp directory must be outside the project.');
  const useGit = gitAvailable(source, mode);
  const copy = fs.mkdtempSync(path.join(tempRoot, 'mcp-isolated-'));
  const row = {
    workspace: copy,
    source,
    mode: 'snapshot',
    source_id: identity(source),
    tree_id: identity(copy),
    git_marker: null,
  };
  try {
    assertRoots(row, config);
    if (useGit) {
      // No checkout, hooks, or content filters. Seed the index only, then mirror
      // the live working files, including untracked files and unstaged changes.
      git(source, 'worktree', 'add', '--detach', '--no-checkout', '--', copy, 'HEAD');
      row.tree_id = identity(copy);
      row.git_marker = digest(fs.readFileSync(path.join(copy, '.git')));
      row.mode = 'git';
      git(copy, 'read-tree', 'HEAD');
    }
    const { hashes, bytes, skipped } = scan(source, config, copy);
    register(store, config, copy);
    validateWorkspaceRoot(copy, config);
    store.db
      .prepare(
        "INSERT INTO task_isolation(task_id,source,workspace,mode,state,source_id,tree_id,git_marker,manifest,files,bytes,skipped) VALUES(?,?,?,?,'ready',?,?,?,?,?,?,?)",
      )
      .run(
        taskId,
        source,
        copy,
        row.mode,
        row.source_id,
        row.tree_id,
        row.git_marker,
        JSON.stringify([...hashes]),
        hashes.size,
        bytes,
        skipped,
      );
    return isolationInfo(store, taskId);
  } catch (e) {
    unregister(store, copy);
    if (stat(copy)) removeCopy(row, config);
    throw e;
  }
}

// Called only before the enclosing group transaction is rolled back.
export function discardIsolation(store, taskId) {
  const row = lookup(store, taskId, true);
  if (!row || row.state === 'cleaned') return;
  const config = registry.get(store).get(row.workspace) || {};
  removeCopy(row, config);
  unregister(store, row.workspace);
  store.db.prepare('DELETE FROM task_isolation WHERE task_id=?').run(taskId);
}

function version(root, rel, task, config) {
  const target = resolveSafeWriteTarget(root, rel, { writeSubdir: task.writeSubdir }, config);
  let current = root;
  for (const p of rel.split('/')) {
    current = path.join(current, p);
    if (stat(current)?.isSymbolicLink()) throw Error('Link in isolation path.');
  }
  return { file: target.targetPath, ...load(target.targetPath) };
}

function preview(rel, from, to, budget) {
  const a = from || Buffer.alloc(0),
    b = to || Buffer.alloc(0);
  if (a.includes(0) || b.includes(0) || !isUtf8(a) || !isUtf8(b)) return { binary: true };
  if (a.length + b.length > Math.max(2 * 1024 * 1024, budget)) return { diff_truncated: true };
  const before = a.toString().split('\n'),
    after = b.toString().split('\n');
  let start = 0,
    end = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  while (end + start < Math.min(before.length, after.length) && before.at(-1 - end) === after.at(-1 - end)) end++;
  const old = before.slice(start, before.length - end),
    next = after.slice(start, after.length - end);
  const hunk =
    '@@ -' +
    (start + Number(old.length > 0)) +
    ',' +
    old.length +
    ' +' +
    (start + Number(next.length > 0)) +
    ',' +
    next.length +
    ' @@';
  let diff =
    '--- ' + (from ? 'a/' + rel : '/dev/null') + '\n+++ ' + (to ? 'b/' + rel : '/dev/null') + '\n' + hunk + '\n';
  for (const [lines, mark] of [
    [old, '-'],
    [next, '+'],
  ]) {
    for (const line of lines) {
      diff += mark + line + '\n';
      if (diff.length > budget) return { diff: utf8Prefix(diff, budget), diff_truncated: true };
    }
  }
  return { diff: utf8Prefix(diff, budget), diff_truncated: Buffer.byteLength(diff) > budget };
}

function review(row, task, config, includeDiff) {
  assertRoots(row, config);
  const original = new Map(JSON.parse(row.manifest));
  const { hashes, skipped } = scan(row.workspace, config, null, row.mode === 'git');
  const changes = [...new Set([...original.keys(), ...hashes.keys()])]
    .filter((p) => original.get(p) !== hashes.get(p))
    .sort();
  if (changes.length > limit.changes) throw Error('More than 500 changed files. Reduce changes before review.');
  const budget = Math.floor((config.readOnlyLimits?.maxFileBytes || 262144) / Math.max(1, changes.length));
  const files = changes.map((rel) => {
    const base = original.get(rel) ?? null,
      desired = hashes.get(rel) ?? null;
    const result = {
      path: rel,
      action: !base ? 'add' : !desired ? 'delete' : 'edit',
      base_sha256: base,
      sha256: desired,
    };
    let origin, copy;
    try {
      origin = version(row.source, rel, task, config);
      copy = version(row.workspace, rel, task, config);
    } catch {
      return { ...result, conflict: true, reason: 'Unsafe, unreadable, oversized or outside write_subdir.' };
    }
    if ((copy.hash ?? null) !== desired) throw Error('Isolated file changed. Review again.');
    const current = origin.hash ?? null;
    return {
      ...result,
      origin_sha256: current,
      bytes: copy.data?.length ?? 0,
      already_applied: current === desired,
      conflict: current !== base && current !== desired,
      ...(includeDiff ? preview(rel, origin.data, copy.data, budget) : {}),
    };
  });
  const reviewId = digest(
    JSON.stringify([
      task.taskId,
      skipped,
      files.map((f) => [f.path, f.base_sha256, f.origin_sha256, f.sha256, f.conflict]),
    ]),
  );
  return {
    task_id: task.taskId,
    review_id: reviewId,
    files,
    skipped,
    conflicts: files.filter((f) => f.conflict).map((f) => f.path),
    remaining: files.filter((f) => !f.already_applied).length,
  };
}

function idle(row, store, merge) {
  if (hasActiveCommands(row.task_id)) throw Error('Wait for active commands to stop.');
  if (!merge) {
    const dependents = store.db
      .prepare("SELECT source FROM task_isolation WHERE state!='cleaned' AND task_id<>?")
      .all(row.task_id);
    if (dependents.some((other) => isPathInside(row.workspace, other.source)))
      throw Error('Another isolated workspace still needs this directory. Clean up the child first.');
  }
  for (const task of active(store)) {
    if (overlaps(row.workspace, task.workspace)) throw Error('An active task still uses this isolated directory.');
    if (merge && (task.allow_write || task.allow_exec)) {
      const scope =
        task.allow_exec || !task.write_subdir ? task.workspace : path.resolve(task.workspace, task.write_subdir);
      if (overlaps(row.source, scope)) throw Error('An active writer still uses the merge target.');
    }
  }
}

function merge(reviewed, args, row, task, store, config) {
  if (!task.allowWrite || config.allowWorkspaceWrite === false)
    throw Error('Merge requires workspace write permission.');
  const selected = args.paths === undefined ? null : new Set(Array.isArray(args.paths) ? args.paths : []);
  if (
    selected &&
    (!selected.size ||
      selected.size !== args.paths.length ||
      [...selected].some((rel) => !reviewed.files.some((f) => f.path === rel)))
  )
    throw Error('Select unique paths from the reviewed file list.');
  const files = reviewed.files.filter((f) => !f.already_applied && (!selected || selected.has(f.path)));
  if (files.some((f) => f.conflict))
    throw Error('Merge conflict. Original files changed or are outside the allowed scope.');
  if (files.some((f) => f.action === 'delete') && (!selected || args.allow_deletions !== true))
    throw Error('Deleting originals requires explicit paths and allow_deletions=true.');
  const l = config.writeLimits || {};
  if (
    files.length > (l.maxWritesPerTask || 150) ||
    files.some((f) => f.bytes > (l.maxFileBytes || 2097152)) ||
    files.reduce((a, f) => a + f.bytes, 0) > (l.maxTotalBytesPerTask || 20971520)
  )
    throw Error('Merge exceeds workspace write limits.');

  const done = [];
  let total = 0;
  store.db.exec('SAVEPOINT apply_workspace_merge');
  try {
    for (const f of files) {
      const copy = version(row.workspace, f.path, task, config);
      const before = version(row.source, f.path, task, config);
      if ((copy.hash ?? null) !== f.sha256 || (before.hash ?? null) !== f.origin_sha256)
        throw Error('File changed during merge. Review again.');
      total += before.data?.length ?? 0;
      if (total > limit.bytes) throw Error('Merge rollback budget exceeded.');
      if (!copy.data) fs.unlinkSync(before.file);
      else atomicWriteBuffer(before.file, row.source, copy.data, before.mode ?? 0o644);
      done.push({ before, f });
    }
    if (reviewed.remaining === done.length) {
      store.db.prepare("UPDATE task_isolation SET state='merged' WHERE task_id=?").run(task.taskId);
    }
    if (done.length)
      store.db
        .prepare('INSERT INTO isolation_merges(task_id,review_id,changes,created_at) VALUES(?,?,?,?)')
        .run(task.taskId, reviewed.review_id, JSON.stringify(files), new Date().toISOString());
    store.db.exec('RELEASE apply_workspace_merge');
  } catch (e) {
    const failed = [];
    for (const { before, f } of done.reverse()) {
      try {
        const current = version(row.source, f.path, task, config);
        if ((current.hash ?? null) !== f.sha256) throw Error('Modified during rollback.');
        if (before.data) atomicWriteBuffer(before.file, row.source, before.data, before.mode);
        else fs.unlinkSync(before.file);
      } catch {
        failed.push(f.path);
      }
    }
    store.db.exec('ROLLBACK TO apply_workspace_merge; RELEASE apply_workspace_merge');
    if (failed.length) throw Error('Incomplete rollback. Inspect: ' + failed.join(', '));
    throw e;
  }
  return { task_id: task.taskId, merged: done.map(({ f }) => f.path), remaining: reviewed.remaining - done.length };
}

export function isolationTools(prefix) {
  const id = { type: 'string', minLength: 1 };
  const reviewed = { review_id: id };
  return [
    [
      'diff',
      'Review isolated file changes against the current original, including conflicts and SHA-256 hashes. Does not modify files.',
      {},
    ],
    [
      'merge',
      'Apply reviewed changes to the original without committing. Requires a terminal task. Rerun diff after any change.',
      {
        ...reviewed,
        paths: { type: 'array', items: id, minItems: 1, maxItems: limit.changes },
        allow_deletions: { type: 'boolean' },
      },
    ],
    [
      'cleanup',
      'Remove the isolated directory after a final review. To discard unmerged or skipped files, set discard_changes=true.',
      { ...reviewed, discard_changes: { type: 'boolean' } },
    ],
  ].map(([action, description, props]) => ({
    name: prefix + '_workspace_' + action,
    description,
    inputSchema: {
      type: 'object',
      properties: { task_id: id, ...props },
      required: ['task_id', ...(action === 'diff' ? [] : ['review_id'])],
      additionalProperties: false,
    },
  }));
}

export function runIsolationTool(name, args, { store, config }) {
  const action = /^.+_workspace_(diff|merge|cleanup)$/.exec(name)?.[1];
  if (!action || typeof args.task_id !== 'string') throw Error('Expected a workspace isolation tool and task_id.');
  const task = store.getTask(args.task_id);
  const row = lookup(store, args.task_id, true);
  if (!task || !row || row.state === 'cleaned' || task.workspace !== row.workspace)
    throw Error('No live isolated workspace for that task.');
  if (action === 'diff') return review(row, task, config, true);
  if (!['completed', 'failed', 'cancelled'].includes(task.status)) throw Error('Wait for a terminal task first.');
  idle(row, store, action === 'merge');
  const current = review(row, task, config, false);
  if (current.review_id !== args.review_id) throw Error('Review is stale. Run workspace_diff again.');
  if (action === 'merge') return merge(current, args, row, task, store, config);
  if ((current.remaining || current.skipped) && args.discard_changes !== true)
    throw Error('Unmerged or skipped files remain. Review before setting discard_changes=true.');
  removeCopy(row, config);
  unregister(store, row.workspace);
  store.db.prepare("UPDATE task_isolation SET state='cleaned',manifest='[]' WHERE task_id=?").run(task.taskId);
  return { task_id: task.taskId, cleaned: true };
}
