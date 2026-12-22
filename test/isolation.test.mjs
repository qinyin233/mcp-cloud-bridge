import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BridgeStore } from '../src/db.mjs';
import { validateWorkspaceRoot } from '../src/workspace.mjs';
import {
  discardIsolation,
  isolationInfo,
  isolationTools,
  prepareIsolation,
  restoreIsolations,
  runIsolationTool,
} from '../src/isolation.mjs';

function fixture(t) {
  const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mcp-copy-test-'));
  const root = path.join(folder, 'project');
  fs.mkdirSync(root);
  const db = path.join(folder, 'tasks.db');
  let store = new BridgeStore(db);
  const config = { allowedWorkspaceRoots: [root] };
  restoreIsolations(store, config);
  const task = (options = {}) =>
    store.createTask({
      workspace: root,
      allowWrite: true,
      prompt: 'fixture',
      requiredModel: 'auto',
      requiredEffort: 'auto',
      ...options,
    });
  const write = (dir, rel, data) => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
  const copies = [];
  t.after(() => {
    for (const id of copies.reverse()) discardIsolation(store, id);
    store.close();
    assert.equal(path.dirname(fs.realpathSync(folder)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const isolate = (mode = 'auto', options = {}) => {
    const { taskId, workspace, writeSubdir } = task(options);
    const params = { taskId, workspace, store, config, mode, writeSubdir };
    const copy = prepareIsolation(params);
    copies.push(taskId);
    store.db.prepare('UPDATE tasks SET workspace=? WHERE task_id=?').run(copy.workspace, taskId);
    const doTool = (action, args) =>
      runIsolationTool('bridge_workspace_' + action, { task_id: taskId, ...args }, { store, config });
    const diff = () => doTool('diff');
    const merge = (review = diff(), opts) => doTool('merge', { review_id: review.review_id, ...opts });
    const cleanup = (opts) => doTool('cleanup', { review_id: diff().review_id, ...opts });
    const finish = () =>
      store.db.prepare("UPDATE tasks SET status='completed',submit_token='' WHERE task_id=?").run(taskId);
    return { copy, taskId, workspace: copy.workspace, diff, merge, cleanup, finish };
  };
  const reopen = () => {
    store.close();
    store = new BridgeStore(db);
    config.allowedWorkspaceRoots = [root];
    restoreIsolations(store, config);
  };
  return {
    get store() {
      return store;
    },
    config,
    folder,
    root,
    task,
    write,
    read,
    isolate,
    reopen,
  };
}

test('snapshot filtering, durable review IDs, conflict checks, partial merge and cleanup', (t) => {
  const f = fixture(t);
  assert.deepEqual(
    isolationTools('bridge').map((t) => t.name),
    ['bridge_workspace_diff', 'bridge_workspace_merge', 'bridge_workspace_cleanup'],
  );
  f.write(f.root, 'a.txt', 'source\n');
  f.write(f.root, 'b.txt', 'base');
  f.write(f.root, 'keep.txt', 'keep');
  for (const file of [
    '.env.local',
    'auth.json',
    'test.dll',
    '.git/config',
    '.github/workflows/x.yml',
    'node_modules/a',
  ])
    f.write(f.root, file, 'omitted');
  const linked = path.join(f.folder, 'linked');
  fs.mkdirSync(linked);
  fs.symlinkSync(linked, path.join(f.root, 'linked'), 'junction');
  fs.linkSync(path.join(f.root, 'auth.json'), path.join(f.root, 'alias.txt'));
  const a = f.isolate('snapshot');
  assert.deepEqual(fs.readdirSync(a.workspace).sort(), ['a.txt', 'b.txt', 'keep.txt']);
  assert.ok(!a.workspace.startsWith(f.root));
  assert.equal(a.copy.files, 3);
  assert.equal(a.copy.mode, 'snapshot');
  f.write(a.workspace, 'a.txt', 'changed\n');
  f.write(a.workspace, 'b.txt', 'new');
  f.write(a.workspace, 'extra/x.txt', 'added');
  f.write(f.root, 'keep.txt', 'local');
  const first = a.diff();
  assert.equal(first.remaining, 3);
  assert.match(first.files[0].diff, /-source\n\+changed/);
  assert.throws(() => a.merge(first), /terminal/);
  assert.throws(() => a.cleanup(), /terminal/);
  a.finish();
  f.reopen();
  assert.equal(validateWorkspaceRoot(a.workspace, f.config), a.workspace);
  assert.equal(a.diff().review_id, first.review_id);
  f.write(a.workspace, 'a.txt', 'changed again');
  assert.throws(() => a.merge(first), /stale/);
  const second = a.diff();
  f.write(f.root, 'b.txt', 'local change');
  assert.throws(() => a.merge(second), /stale/);
  const conflict = a.diff();
  assert.deepEqual(conflict.conflicts, ['b.txt']);
  assert.throws(() => a.merge(conflict), /conflict/);
  assert.equal(f.read(f.root, 'a.txt'), 'source\n');
  assert.throws(() => a.merge(conflict, { paths: ['../file'] }), /paths/);
  assert.equal(a.merge(conflict, { paths: ['a.txt', 'extra/x.txt'] }).remaining, 1);
  assert.equal(f.read(f.root, 'extra/x.txt'), 'added');
  assert.equal(f.read(f.root, 'a.txt'), 'changed again');
  assert.equal(f.read(f.root, 'b.txt'), 'local change');
  assert.equal(f.read(f.root, 'keep.txt'), 'local');
  assert.throws(() => a.cleanup(), /discard_changes/);
  assert.ok(a.cleanup({ discard_changes: true }).cleaned);
  assert.ok(!fs.existsSync(a.workspace));
  assert.deepEqual(f.config.allowedWorkspaceRoots, [f.root]);
  assert.equal(isolationInfo(f.store, a.taskId).state, 'cleaned');
});

test('Git worktree mirrors live edits without checking out excluded files or changing source index', (t) => {
  const f = fixture(t);
  const git = (dir, ...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      ],
      { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  git(f.root, 'init', '-q');
  f.write(f.root, 'file.txt', 'committed');
  f.write(f.root, 'removed.txt', 'committed');
  f.write(f.root, '.env', 'private');
  git(f.root, 'add', '--force', '.');
  git(f.root, 'commit', '-qm', 'base');
  const head = git(f.root, 'rev-parse', 'HEAD');
  f.write(f.root, 'file.txt', 'staged');
  git(f.root, 'add', 'file.txt');
  f.write(f.root, 'file.txt', 'dirty');
  f.write(f.root, 'new.txt', 'untracked');
  fs.unlinkSync(path.join(f.root, 'removed.txt'));
  // Git for Windows can return the long, on-disk spelling of a temp directory.
  const alias = path.join(path.dirname(f.root), 'PROJECT');
  const workspace = process.platform === 'win32' && fs.existsSync(alias) ? alias : f.root;
  const a = f.isolate('auto', { workspace });
  assert.equal(a.copy.mode, 'git');
  assert.equal(git(a.workspace, 'rev-parse', 'HEAD'), head);
  assert.equal(f.read(a.workspace, 'file.txt'), 'dirty');
  assert.equal(f.read(a.workspace, 'new.txt'), 'untracked');
  assert.ok(!fs.existsSync(path.join(a.workspace, '.env')));
  assert.ok(!fs.existsSync(path.join(a.workspace, 'removed.txt')));
  assert.equal(a.diff().remaining, 0);
  f.write(a.workspace, 'file.txt', 'reviewed');
  assert.equal(f.read(f.root, 'file.txt'), 'dirty');
  a.finish();
  assert.deepEqual(a.merge().merged, ['file.txt']);
  assert.equal(git(f.root, 'show', ':file.txt'), 'staged');
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), head);
  assert.equal(f.read(f.root, 'file.txt'), 'reviewed');
  assert.equal(a.diff().remaining, 0);
  a.cleanup();
  assert.equal(git(f.root, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
  assert.ok(!fs.existsSync(a.workspace));
});

test('concurrent isolated writers reject stale versions and respect active tasks', (t) => {
  const f = fixture(t);
  f.write(f.root, 'value', 'base');
  const a = f.isolate(),
    b = f.isolate('snapshot');
  f.write(a.workspace, 'value', 'a');
  f.write(b.workspace, 'value', 'b');
  a.finish();
  b.finish();
  const review = b.diff();
  const other = f.task({ allowWrite: false, allowExec: true });
  assert.throws(() => a.merge(), /active writer/);
  f.store.cancelTask(other.taskId);
  a.merge();
  assert.throws(() => b.merge(review), /stale/);
  assert.throws(() => b.merge(), /conflict/);
  const follower = f.task({ workspace: a.workspace, allowWrite: false });
  assert.throws(() => a.cleanup(), /active task/);
  f.store.cancelTask(follower.taskId);
  a.cleanup();
  assert.equal(f.read(f.root, 'value'), 'a');
});

test('merge rejects out-of-scope edits, link substitutions and implicit deletions', (t) => {
  const f = fixture(t);
  f.write(f.root, 'src/file', 'before');
  f.write(f.root, 'src/sub/inner', 'keep');
  f.write(f.root, 'other', 'before');
  const a = f.isolate('snapshot', { writeSubdir: 'src' });
  a.finish();
  f.write(a.workspace, 'other', 'unauthorized');
  fs.unlinkSync(path.join(a.workspace, 'src/file'));
  fs.renameSync(path.join(a.workspace, 'src/sub'), path.join(a.workspace, 'src/renamed'));
  fs.symlinkSync(f.root, path.join(a.workspace, 'src/sub'), 'junction');
  const review = a.diff();
  assert.deepEqual(review.conflicts, ['other', 'src/sub/inner']);
  assert.throws(() => a.merge(review), /conflict/);
  assert.throws(() => a.merge(review, { paths: ['src/file'] }), /allow_deletions/);
  a.merge(review, { paths: ['src/file'], allow_deletions: true });
  assert.ok(!fs.existsSync(path.join(f.root, 'src/file')));
  assert.equal(f.read(f.root, 'src/sub/inner'), 'keep');
  assert.equal(f.read(f.root, 'other'), 'before');
  a.cleanup({ discard_changes: true });
  assert.equal(f.read(f.root, 'src/sub/inner'), 'keep');
});

test('failed worktree creation and transaction rollback leave no granted roots', (t) => {
  const f = fixture(t);
  assert.throws(() => f.isolate('git'), /Git/);
  f.store.db.exec('BEGIN');
  const a = f.isolate('snapshot');
  discardIsolation(f.store, a.taskId);
  f.store.db.exec('ROLLBACK');
  assert.deepEqual(f.config.allowedWorkspaceRoots, [f.root]);
  assert.ok(!fs.existsSync(a.workspace));
  assert.equal(isolationInfo(f.store, a.taskId), null);
  const filepath = path.join(f.root, 'large.bin');
  fs.writeFileSync(filepath, '');
  fs.truncateSync(filepath, 16 * 1024 * 1024 + 1);
  assert.throws(() => f.isolate('snapshot'), /16 MiB/);
  assert.deepEqual(f.config.allowedWorkspaceRoots, [f.root]);
});

test('merge rolls back all touched files if recording the reviewed change fails', (t) => {
  const f = fixture(t);
  f.write(f.root, 'changed', 'old');
  f.write(f.root, 'deleted', 'keep');
  const a = f.isolate('snapshot');
  f.write(a.workspace, 'changed', 'new');
  f.write(a.workspace, 'added', 'new');
  fs.unlinkSync(path.join(a.workspace, 'deleted'));
  a.finish();
  const review = a.diff();
  f.store.db.exec(
    "CREATE TRIGGER fail_merge BEFORE INSERT ON isolation_merges BEGIN SELECT RAISE(ABORT,'forced rollback'); END;",
  );
  assert.throws(
    () => a.merge(review, { allow_deletions: true, paths: ['added', 'changed', 'deleted'] }),
    /forced rollback/,
  );
  assert.equal(f.read(f.root, 'changed'), 'old');
  assert.equal(f.read(f.root, 'deleted'), 'keep');
  assert.ok(!fs.existsSync(path.join(f.root, 'added')));
  assert.equal(isolationInfo(f.store, a.taskId).state, 'ready');
  assert.equal(review.review_id, a.diff().review_id);
});

test('nested isolation keeps the source until child cleanup, then revokes the generated roots', (t) => {
  const f = fixture(t);
  const a = f.isolate('snapshot');
  const b = f.isolate('snapshot', { workspace: a.workspace, allowWrite: false });
  a.finish();
  b.finish();
  assert.deepEqual(f.config.allowedWorkspaceRoots, [f.root, a.workspace, b.workspace]);
  assert.throws(() => a.cleanup(), /child/);
  assert.throws(() => b.merge(), /permission/);
  b.cleanup();
  a.cleanup();
  assert.deepEqual(f.config.allowedWorkspaceRoots, [f.root]);
});

test('partial merge advances only selected paths, survives restart and retains edits reverting to A', (t) => {
  const f = fixture(t);
  f.write(f.root, 'a.txt', 'A');
  f.write(f.root, 'b.txt', 'old');
  const a = f.isolate('snapshot');
  f.write(a.workspace, 'a.txt', 'B');
  f.write(a.workspace, 'b.txt', 'new');
  a.finish();
  const first = a.diff();
  assert.equal(a.merge(first, { paths: ['a.txt'] }).remaining, 1);
  f.reopen();
  assert.deepEqual(a.diff().files.map((v) => v.path), ['b.txt']);
  f.write(a.workspace, 'a.txt', 'C');
  assert.deepEqual(a.diff().conflicts, []);
  f.write(a.workspace, 'a.txt', 'A');
  assert.equal(a.diff().remaining, 2);
  assert.throws(() => a.cleanup(), /discard_changes/);
  assert.throws(() => a.merge(first), /stale/);
  assert.equal(a.merge().remaining, 0);
  assert.equal(f.read(f.root, 'a.txt'), 'A');
  assert.equal(f.read(f.root, 'b.txt'), 'new');
  f.write(a.workspace, 'a.txt', 'B');
  assert.equal(a.diff().remaining, 1);
  assert.throws(() => a.cleanup(), /discard_changes/);
  a.merge();
  assert.equal(a.diff().remaining, 0);
  assert.equal(f.read(f.root, 'a.txt'), 'B');
  a.cleanup();
});

test('legacy manifests replay merge history without guessing the old permission bits', (t) => {
  const f = fixture(t);
  f.write(f.root, 'state.txt', 'A');
  const copy = f.isolate('snapshot');
  f.write(copy.workspace, 'state.txt', 'B');
  copy.finish();
  const change = copy.diff().files[0];
  copy.merge();
  const id = copy.taskId;
  f.store.db.prepare('UPDATE task_isolation SET manifest=? WHERE task_id=?')
    .run(JSON.stringify([['state.txt', change.base_sha256]]), id);
  f.store.db.prepare('UPDATE isolation_merges SET changes=? WHERE task_id=?')
    .run(JSON.stringify([{ path: 'state.txt', sha256: change.sha256 }]), id);
  f.reopen();
  assert.equal(copy.diff().remaining, 0);
  f.write(copy.workspace, 'state.txt', 'A');
  assert.throws(() => copy.cleanup(), /discard_changes/);
  assert.equal(copy.merge().remaining, 0);
  assert.equal(f.read(f.root, 'state.txt'), 'A');
  copy.cleanup();
});

test('legacy write history does not grant deletion rights without a verified file identity', (t) => {
  const f = fixture(t);
  const { taskId } = f.task();
  f.store.db.exec('ALTER TABLE workspace_writes DROP COLUMN owned_version');
  f.store.db.prepare(
    "INSERT INTO workspace_writes(task_id,action,rel_path,created_new,bytes,sha256,created_at) VALUES(?,'create','old',1,1,'legacy',?)",
  ).run(taskId, new Date().toISOString());
  f.reopen();
  assert.equal(f.store.getTaskOwnedFile(taskId, 'old'), null);
  assert.equal(f.store.getWorkspaceWriteStats(taskId).count, 1);
});

test('review, approval and rollback cover permissions including chmod-only edits', { skip: process.platform === 'win32' }, (t) => {
  const f = fixture(t);
  const mode = (dir, name) => fs.statSync(path.join(dir, name)).mode & 0o777;
  f.write(f.root, 'a', 'existing');
  fs.chmodSync(path.join(f.root, 'a'), 0o600);
  const a = f.isolate('snapshot');
  assert.equal(mode(a.workspace, 'a'), 0o600);
  a.finish();
  fs.chmodSync(path.join(a.workspace, 'a'), 0o700);
  const first = a.diff();
  assert.equal(first.remaining, 1);
  assert.equal(first.files[0].mode, 0o700);
  assert.throws(() => a.cleanup(), /discard_changes/);
  fs.chmodSync(path.join(a.workspace, 'a'), 0o755);
  assert.throws(() => a.merge(first), /stale/);
  f.write(a.workspace, 'b', 'new');
  fs.chmodSync(path.join(a.workspace, 'b'), 0o755);
  f.store.db.exec("CREATE TRIGGER stop_merge BEFORE INSERT ON isolation_merges BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  assert.throws(() => a.merge(), /blocked/);
  assert.equal(mode(f.root, 'a'), 0o600);
  assert.ok(!fs.existsSync(path.join(f.root, 'b')));
  f.store.db.exec('DROP TRIGGER stop_merge');
  a.merge();
  assert.equal(mode(f.root, 'a'), 0o755);
  assert.equal(mode(f.root, 'b'), 0o755);
  assert.equal(a.diff().remaining, 0);
  a.cleanup();
});
