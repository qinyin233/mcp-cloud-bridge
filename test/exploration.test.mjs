import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRemoteMcpHandler as createHandler } from '../src/mcp-remote.mjs';
import { BridgeStore } from '../src/db.mjs';
import { explorationTools, explorationAccess, runExploration } from '../src/exploration.mjs';
import { workspaceReadFile, workspaceSearch } from '../src/workspace.mjs';

function fixture(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'exploration-'));
  const store = new BridgeStore(':memory:');
  t.after(() => {
    store.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const task = store.createTask({
    prompt: 'synthetic test',
    requiredModel: 'test',
    requiredEffort: 'test',
    workspace,
    allowWrite: true,
    writeSubdir: 'src',
  });
  const config = { allowedWorkspaceRoots: [workspace] };
  const call = (name, args) => runExploration('workspace_' + name, args, { task, config, store });
  const write = (p, text) => {
    const target = path.join(workspace, p);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const read = (p) => fs.readFileSync(path.join(workspace, p), 'utf8');
  return { workspace, task, config, store, call, write, read };
}
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

test('exploration tool registry authorizes only apply_patch as a write', () => {
  assert.equal(explorationTools.length, 7);
  for (const tool of explorationTools) {
    const write = tool.name === 'workspace_apply_patch';
    assert.equal(explorationAccess[tool.name], write ? 'write' : 'read');
    assert.equal(tool.inputSchema.required.includes('submit_token'), write);
    assert.equal(tool.annotations.readOnlyHint, !write);
  }
});

test('5 MiB log supports arbitrary line ranges, tail, SHA and deep search', async (t) => {
  const { workspace, write, call, config } = fixture(t);
  const text = ('x'.repeat(63) + '\n').repeat(81920) + '完成 DONE\n';
  write('run.log', text);
  const page = workspaceReadFile(workspace, { relPath: 'run.log', startLine: 81921, endLine: 81921 }, config);
  assert.equal(page.content, '81921: 完成 DONE');
  assert.equal(page.sha256, hash(text));
  assert.equal(page.nextStartLine, 81922);
  const tail = await call('tail', { rel_path: 'run.log', lines: 1 });
  assert.equal(tail.content, page.content);
  const hit = workspaceSearch(workspace, { query: 'DONE' }, config);
  assert.equal(hit.matches[0].line, 81921);
  assert.equal(hit.complete, true);
  config.readOnlyLimits = { maxScanBytes: 1024 };
  const limited = workspaceSearch(workspace, { query: 'DONE' }, config);
  assert.equal(limited.complete, false);
  assert.equal(limited.skipped.fileTooLarge, 1);
});

test('batch reads cap output, handle split Unicode, isolate errors and honor bounds', async (t) => {
  const { write, call, config, store, task } = fixture(t);
  config.readOnlyLimits = { maxFileBytes: 512 * 1024 };
  write('src/a.txt', 'x'.repeat(65534) + '测试\r\nZ');
  write('src/b.txt', 'bb\nb');
  write('.env', 'blocked');
  const { files } = await call('read_files', {
    files: ['src/a.txt', 'src/b.txt', '.env', '../outside'].map((rel_path) => ({ rel_path })),
  });
  assert.match(files[0].content.slice(-20), /测试\n2: Z$/);
  assert.equal(files[1].content, '1: bb\n2: b');
  assert.match(files[2].error, /sensitive/);
  assert.match(files[3].error, /escapes/);
  assert.equal(store.listSecurityEvents({ taskId: task.taskId }).length, 2);
  config.readOnlyLimits = { maxFileBytes: 48 };
  const capped = await call('read_files', { files: [{ rel_path: 'src/a.txt' }] });
  assert.ok(capped.files[0].lineTruncated);
  assert.ok(Buffer.byteLength(capped.files[0].content) <= 48);
  await assert.rejects(call('read_files', { files: Array(17).fill({ rel_path: 'src/b.txt' }) }), /16/);
});

test('search cursor, globstar zero depth, lexical declarations and references', async (t) => {
  const { write, workspace, call, config } = fixture(t);
  write('src/top.py', 'def run():\n    pass\nrun()\nrunning()');
  write('src/sub/main.py', 'run()');
  const opts = { query: 'run', glob: 'src/**/*.py', maxMatches: 1 };
  const hits = [];
  do {
    const data = workspaceSearch(workspace, opts, config);
    hits.push(...data.matches);
    opts.cursor = data.nextCursor;
  } while (opts.cursor && hits.length < 6);
  assert.equal(hits.length, 4);
  assert.equal(new Set(hits.map((h) => h.path + ':' + h.line)).size, 4);
  assert.equal(new Set(hits.map((h) => h.path)).size, 2);
  const symbols = await call('symbols', { query: 'run', glob: opts.glob });
  assert.equal(symbols.matches[0].kind, 'def');
  const refs = await call('references', { query: 'run', glob: opts.glob });
  assert.equal(refs.matches.length, 3);
  assert.equal(refs.mode, 'lexical-identifier-lines');
  assert.throws(() => workspaceSearch(workspace, { query: 'a', cursor: 'bad' }, config), /cursor/);
});

test('diagnostics mark invalid JSON, conflict markers and incomplete reads', async (t) => {
  const { call, write, config } = fixture(t);
  write('bad.json', '{"ok":}');
  write('src/x.js', '<<<<<<< HEAD\nlet x;');
  write('ok.json', '{"a":1}');
  const result = await call('diagnostics', { paths: ['bad.json', 'src/x.js', 'ok.json'] });
  assert.deepEqual(
    result.files.map((f) => f.count),
    [1, 1, 0],
  );
  assert.equal(result.complete, true);
  config.readOnlyLimits = { maxFileBytes: 4 };
  const incomplete = await call('diagnostics', { paths: ['ok.json'] });
  assert.equal(incomplete.complete, false);
  assert.ok(!incomplete.files[0].checks.includes('json-syntax'));
});

test('MCP exploration tools enforce task owner, claim, write token and cancellation', async (t) => {
  const f = fixture(t);
  const { files, a } = plan(f);
  const { store, config, task } = f;
  config.enabledProviders = new Set([task.provider, 'other']);
  const rpc = createHandler({ store, config });
  const invoke = (name, args, provider = task.provider) =>
    rpc(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'workspace_' + name, arguments: { task_id: task.taskId, ...args } },
      },
      { provider },
    );
  const read = { files: [{ rel_path: 'src/a.txt' }] };
  assert.ok((await invoke('read_files', read)).result.isError);
  store.claimTask(task.taskId, task.provider);
  const result = await invoke('read_files', read);
  assert.equal(JSON.parse(result.result.content[0].text).files[0].sha256, hash(a));
  assert.ok((await invoke('read_files', read, 'other')).result.isError);
  assert.ok((await invoke('apply_patch', { files })).result.isError);
  const apply = { files, submit_token: task.submitToken };
  assert.ok((await invoke('apply_patch', apply, 'other')).result.isError);
  assert.equal(f.read('src/a.txt'), a);
  assert.equal((await invoke('apply_patch', apply)).result.isError, false);
  store.cancelTask(task.taskId);
  assert.ok((await invoke('read_files', read)).result.isError);
});

function plan(f) {
  const a = 'one\r\ntwo\r\nthree\r\n',
    b = 'other\n';
  f.write('src/a.txt', a);
  f.write('src/b.txt', b);
  const files = [
    {
      rel_path: 'src/a.txt',
      expected_sha256: hash(a),
      edits: [
        { old_text: 'one\ntwo', new_text: 'first\nsecond' },
        { old_text: 'three', new_text: 'last' },
      ],
    },
    { rel_path: 'src/b.txt', expected_sha256: hash(b), edits: [{ old_text: 'other', new_text: 'changed' }] },
  ];
  return { a, b, files };
}

test('patch preflight, CRLF preservation, version conflict and per-file audit', async (t) => {
  const f = fixture(t);
  const { a, b, files } = plan(f);
  const preview = await f.call('diff', { files });
  assert.match(preview.files[0].diff, /\+first/);
  assert.equal(f.read('src/a.txt'), a);
  assert.equal(f.store.getWorkspaceWriteStats(f.task.taskId).count, 0);
  f.write('src/b.txt', 'concurrent user edit');
  await assert.rejects(f.call('apply_patch', { files }), /Version conflict/);
  assert.equal(f.read('src/a.txt'), a);
  assert.equal(f.read('src/b.txt'), 'concurrent user edit');
  f.write('src/b.txt', b);
  const edited = await f.call('apply_patch', { files });
  assert.equal(f.read('src/a.txt'), 'first\r\nsecond\r\nlast\r\n');
  assert.equal(f.read('src/b.txt'), 'changed\n');
  assert.deepEqual(edited.files, preview.files);
  assert.equal(f.store.getWorkspaceWriteStats(f.task.taskId).count, 2);
  await assert.rejects(f.call('apply_patch', { files }), /Version conflict/);
});

test('failed second write bookkeeping rolls back both files and their audit records', async (t) => {
  const f = fixture(t);
  const { a, b, files } = plan(f);
  const record = f.store.recordWorkspaceWrite.bind(f.store);
  f.store.recordWorkspaceWrite = (row) => {
    if (row.relPath === 'src/b.txt') throw new Error('synthetic failure');
    record(row);
  };
  await assert.rejects(f.call('apply_patch', { files }), /synthetic failure/);
  assert.equal(f.read('src/a.txt'), a);
  assert.equal(f.read('src/b.txt'), b);
  assert.equal(f.store.getWorkspaceWriteStats(f.task.taskId).count, 0);
});

test('patch enforces write permissions, subdirectory, sensitive-file rules and total limits', async (t) => {
  const f = fixture(t);
  const { a, files } = plan(f);
  f.task.allowWrite = false;
  await assert.rejects(f.call('apply_patch', { files }), /denied/);
  f.task.allowWrite = true;
  await assert.rejects(
    f.call('apply_patch', { files: [{ ...files[0], rel_path: 'elsewhere.txt' }] }),
    /write_subdir/,
  );
  await assert.rejects(f.call('apply_patch', { files: [{ ...files[0], rel_path: 'src/.env' }] }), /sensitive/);
  await assert.rejects(f.call('apply_patch', { files: [files[0], files[0]] }), /Group/);
  f.config.writeLimits = { maxWritesPerTask: 1 };
  await assert.rejects(f.call('apply_patch', { files }), /count/);
  f.config.writeLimits = { maxTotalBytesPerTask: 12 };
  await assert.rejects(f.call('apply_patch', { files }), /cumulative/);
  assert.equal(f.read('src/a.txt'), a);
});

function makeWorker(f, subject = f.task) {
  f.config.enabledProviders = new Set([subject.provider]);
  const rpc = createHandler({ store: f.store, config: f.config });
  const auth = { task_id: subject.taskId };
  const claimId = crypto.randomUUID();
  return async (name, args = {}) => {
    const credentials = name === 'get_local_task' && !auth.submit_token
      ? { task_id: auth.task_id, claim_id: claimId } : auth;
    const r = await rpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { ...credentials, ...args } },
    }, { provider: subject.provider });
    assert.equal(r.error, undefined);
    const data = JSON.parse(r.result.content[0].text);
    if (r.result.isError) throw Error(data.error);
    if (name === 'get_local_task') auth.submit_token = data.submit_token;
    return { ...data, blocks: r.result.content.length };
  };
}

test('delete follows current task-owned versions and rejects external saves, replacements and stale names', async (t) => {
  const f = fixture(t), call = makeWorker(f);
  await call('get_local_task');
  const p = { rel_path: 'src/example.txt' };
  const create = () => call('workspace_write_file', { ...p, content: 'draft' });
  const remove = () => call('workspace_delete_file', p);
  const edit = () => call('workspace_edit_file', { ...p, old_text: 'draft', new_text: 'review' });
  await create();
  await edit();
  await call('workspace_apply_patch', { files: [
    { ...p, expected_sha256: hash('review'), edits: [{ old_text: 'review', new_text: 'final' }] },
  ] });
  assert.ok((await remove()).deleted);
  f.write(p.rel_path, 'final');
  await assert.rejects(remove(), /denied/i);
  const file = path.join(f.workspace, p.rel_path);
  fs.unlinkSync(file);
  await create();
  f.write(p.rel_path, 'draft editor');
  await assert.rejects(remove(), /changed|denied/i);
  assert.equal(f.read(p.rel_path), 'draft editor');
  await edit();
  await assert.rejects(remove(), /denied/i);
  fs.unlinkSync(file);
  await create();
  f.write('src/new.txt', 'draft');
  fs.renameSync(path.join(f.workspace, 'src/new.txt'), file);
  await assert.rejects(remove(), /changed|denied/i);
  assert.equal(f.read(p.rel_path), 'draft');
  const media = { rel_path: 'src/media.png', data_base64: 'YQ==' };
  await call('workspace_write_media', media);
  await call('workspace_write_media', { ...media, overwrite: true, data_base64: 'Yg==' });
  assert.ok((await call('workspace_delete_file', { rel_path: media.rel_path })).deleted);
});

test('targeted edit rejects legacy encodings and oversized inputs without altering bytes', async (t) => {
  const f = fixture(t), call = makeWorker(f);
  await call('get_local_task');
  const p = 'src/legacy.txt';
  const edit = () => call('workspace_edit_file', { rel_path: p, old_text: 'old', new_text: 'n' });
  const before = Buffer.from('d6d0cec4206f6c64', 'hex');
  f.write(p, before);
  await assert.rejects(edit(), /UTF-8/);
  assert.deepEqual(fs.readFileSync(path.join(f.workspace, p)), before);
  f.write(p, 'old');
  f.config.writeLimits = { maxFileBytes: 2 };
  await assert.rejects(edit(), /limit/);
  assert.equal(f.read(p), 'old');
});

test('edit and media overwrite preserve original Unix modes', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t), call = makeWorker(f);
  await call('get_local_task');
  for (const [name, mode] of [['a.txt', 0o600], ['b.txt', 0o755], ['c.png', 0o640]]) {
    const rel_path = 'src/' + name;
    const file = path.join(f.workspace, rel_path);
    f.write(rel_path, 'old');
    fs.chmodSync(file, mode);
    if (name === 'c.png') await call('workspace_write_media', { rel_path, data_base64: 'Yg==', overwrite: true });
    else await call('workspace_edit_file', { rel_path, old_text: 'old', new_text: 'new' });
    assert.equal(fs.statSync(file).mode & 0o777, mode);
  }
});

test('claim rejects changed path attachment bytes and requests a new dispatch', async (t) => {
  const f = fixture(t);
  f.write('image.png', 'v2');
  const task = f.store.createTask({
    workspace: f.workspace, prompt: 'media', requiredModel: 'test', requiredEffort: 'test',
    attachments: [{ source: 'workspace', rel_path: 'image.png', filename: 'image.png', sha256: hash('v1') }],
  });
  const call = makeWorker(f, task);
  const denied = await call('get_local_task');
  assert.equal(denied.blocks, 1);
  assert.match(denied.attachments[0].error, /changed/i);
  f.write('image.png', 'v1');
  assert.equal((await call('get_local_task')).blocks, 2);
});

test('long UTF-8 lines can be paged without splitting code points or omitting search hits', async (t) => {
  const f = fixture(t);
  const prefix = '界🙂'.repeat(43000);
  const line = prefix + 'needle';
  f.write('long.txt', line + '\r\nlast');
  const hit = workspaceSearch(f.workspace, { query: 'NEEDLE' }, f.config).matches[0];
  assert.ok(hit.text.includes('needle'));
  assert.equal(hit.column, prefix.length + 1);
  assert.equal(hit.byteOffset, Buffer.byteLength(prefix));
  const call = makeWorker(f);
  await call('get_local_task');
  const query = { rel_path: 'long.txt', start_line: 1, end_line: 1 };
  const first = await call('workspace_read_file', query);
  assert.equal(first.nextStartLine, 1);
  assert.ok(first.nextStartByte > 0);
  const { files: [rest] } = await call('workspace_read_files', { files: [{ ...query, start_byte: first.nextStartByte }] });
  assert.equal(first.content.slice(3) + rest.content.slice(3), line);
  assert.equal(rest.nextStartLine, 2);
  const direct = await call('workspace_read_file', { ...query, start_byte: hit.byteOffset });
  assert.equal(direct.content, '1: needle');
  await assert.rejects(call('workspace_read_file', { ...query, start_byte: 1 }), /UTF-8/);
  f.config.readOnlyLimits = { maxFileBytes: 144 };
  const exact = '$[123]';
  f.write('small.txt', 'x'.repeat(500) + exact + 'z'.repeat(400));
  const small = workspaceSearch(f.workspace, { query: exact }, f.config).matches[0];
  assert.equal(small.column, 501);
  assert.ok(small.text.includes(exact));
  assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 144);
});
