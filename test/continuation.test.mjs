import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeStore } from '../src/db.mjs';
import { continuationPlan, deriveSuggestedTaskName } from '../src/continuation.mjs';
import { initControl, appendEvent } from '../src/control.mjs';

function fixture(t) {
  const store = new BridgeStore(':memory:');
  t.after(() => store.close());
  const start = (opts = {}) => {
    const task = store.createTask({ prompt: 'synthetic', requiredModel: 'test', requiredEffort: 'max', ...opts });
    return store.claimTask(task.taskId, task.provider);
  };
  const finish = (task, opts = {}) =>
    store.submitTaskResult({
      taskId: task.taskId,
      submitToken: task.submitToken,
      status: 'completed',
      actualModel: 'test',
      actualEffort: 'max',
      submittedBy: 'subagent',
      subagentName: 'workerA',
      rawResult: 'original output',
      ...opts,
    });
  const next = (parent, mode, sessionId = parent.sessionId) =>
    start({
      parentTaskId: parent.taskId,
      sessionId,
      continuationMode: mode,
      checkpoint: store.buildSessionCheckpoint(sessionId, parent.taskId, parent.provider),
    });
  return { store, start, finish, next };
}

test('continuation follows only parent ancestry across sessions and keeps fresh workers separate', (t) => {
  const { store, start, finish, next } = fixture(t);
  const a = start({ sessionId: 'demo-session-01' });
  assert.equal(deriveSuggestedTaskName(a.sessionId), 'bridge_demo_session_01');
  assert.equal(continuationPlan(a).isFollowup, false);
  finish(a);
  const b = next(a, 'prefer_reuse');
  assert.equal(continuationPlan(b).targetSubagentName, 'workerA');
  finish(b, { subagentName: 'workerB', reusedSubagent: false, rawResult: 'sibling output' });
  const branch = next(a, 'fresh', 'branch');
  const plan = continuationPlan(branch);
  assert.equal(plan.targetSubagentName, null);
  assert.notEqual(plan.suggestedTaskName, continuationPlan(a).suggestedTaskName);
  assert.equal(plan.continuationMode, 'fresh');
  assert.doesNotMatch(plan.instruction, /workerA|workerB|if available|look up/i);
  assert.deepEqual(
    branch.checkpoint.prior_turns.map((x) => x.task_id),
    [a.taskId],
  );
  assert.doesNotMatch(JSON.stringify(branch.checkpoint), /workerA|workerB|sibling output/);
  finish(branch, { subagentName: 'workerC', reusedSubagent: false });
  const fork = store.buildSessionCheckpoint(branch.sessionId);
  assert.deepEqual(
    fork.prior_turns.map((x) => x.task_id),
    [a.taskId, branch.taskId],
  );
  assert.equal(fork.target_subagent_name, 'workerC');
  assert.throws(() => store.buildSessionCheckpoint(a.sessionId, a.taskId, 'other'), /provider/);
  assert.throws(() => start({ provider: 'other', parentTaskId: a.taskId }), /provider/);
  store.db.prepare("UPDATE tasks SET provider='other' WHERE task_id=?").run(a.taskId);
  assert.throws(() => store.buildSessionCheckpoint(branch.sessionId, branch.taskId), /provider/);
});

test('strict continuation records policy violations as failed without losing verbatim output', (t) => {
  const { store, start, finish, next } = fixture(t);
  const parent = start();
  finish(parent);
  for (const report of [
    {},
    { reusedSubagent: false },
    { reusedSubagent: true, subagentName: null },
    { reusedSubagent: true, subagentName: 'wrong' },
  ]) {
    const task = next(parent, 'require_reuse');
    const outcome = finish(task, report);
    assert.ok(outcome.accepted);
    assert.equal(outcome.task.status, 'failed');
    assert.equal(outcome.task.rawResult, 'original output');
    assert.equal(outcome.policyOk, false);
    assert.match(outcome.policyWarning, /required reusing/);
    assert.equal(outcome.task.submitToken, '');
    assert.equal(store.claimTask(task.taskId, task.provider), null);
    assert.equal(store.buildSessionCheckpoint(task.sessionId, task.taskId).target_subagent_name, 'workerA');
  }
  const matched = finish(next(parent, 'require_reuse'), { reusedSubagent: true });
  assert.equal(matched.task.status, 'completed');
  assert.equal(matched.policyOk, true);
  assert.equal(finish(next(parent, 'fresh'), { reusedSubagent: true }).task.status, 'failed');
  assert.equal(finish(next(parent, 'prefer_reuse'), { reusedSubagent: false }).task.status, 'completed');
  const unknown = start();
  finish(unknown, { subagentName: null });
  assert.equal(finish(next(unknown, 'require_reuse'), { reusedSubagent: true }).task.status, 'failed');
});

test('checkpoint carries current handoff, context, newest artifacts and failed commands without prior tokens', (t) => {
  const { store, start, finish, next } = fixture(t);
  const task = start({
    prompt: 'Review',
    context: 'Constraints here',
    metadata: { constraints: ['Keep API stable'] },
  });
  const taskId = task.taskId;
  const submitToken = task.submitToken;
  const progress = (handoff) =>
    store.updateTaskProgress({ taskId, submitToken, note: 'testing ' + submitToken, handoff });
  assert.ok(progress({ goal: 'Produce report', todo: ['test'], risks: ['temporary ' + submitToken] }).ok);
  assert.equal(progress({ unknown: 'bad' }).ok, false);
  assert.equal(progress({ todo: Array(13).fill('bad') }).ok, false);
  assert.equal(progress({ verification: Array(12).fill('长'.repeat(500)) }).ok, false);
  for (let i = 1; i <= 36; i++) {
    store.recordWorkspaceCommand({
      taskId,
      command: 'test-' + i,
      exitCode: i === 1 || i === 36 ? 1 : 0,
      stderrPreview: 'error ' + submitToken,
    });
  }
  for (let i = 1; i <= 52; i++) {
    store.recordWorkspaceWrite({ taskId, action: 'create', relPath: 'file-' + i, sha256: 'hash-' + i });
  }
  const outcome = finish(task, {
    rawResult: 'Result ' + submitToken,
    handoff: { todo: [], verification: 'last test failed', conclusions: ['check file-52'] },
  });
  assert.equal(outcome.task.handoff.goal, 'Produce report');
  assert.deepEqual(outcome.task.handoff.todo, []);
  assert.equal(outcome.task.rawResult, 'Result ' + submitToken);
  const snapshot = next(task, 'prefer_reuse').checkpoint;
  const turn = snapshot.prior_turns.at(-1);
  assert.match(turn.context, /Constraints here/);
  assert.match(turn.constraints, /Keep API stable/);
  assert.match(turn.progress_note, /testing/);
  assert.equal(turn.handoff.verification, 'last test failed');
  assert.equal(turn.artifacts.at(-1).sha256, 'hash-52');
  assert.equal(turn.commands_run[0].command, 'test-1');
  assert.equal(turn.commands_run.at(-1).command, 'test-36');
  assert.equal(turn.commands_run.at(-1).exit_code, 1);
  assert.ok(!JSON.stringify(snapshot).includes(submitToken));
});

test('legacy sessionless parents and optional control messages are safe for handover', (t) => {
  const { store, start, finish } = fixture(t);
  const task = start();
  const snapshot = () => store.buildSessionCheckpoint(null, task.taskId, task.provider);
  store.db.prepare('UPDATE tasks SET session_id=NULL WHERE task_id=?').run(task.taskId);
  assert.equal(snapshot().turn_count, 1);
  assert.deepEqual(snapshot().prior_turns[0].messages, []);
  initControl(store);
  for (let i = 0; i < 7; i++) appendEvent(store, task.taskId, 'message', { message: 'extra-' + i });
  appendEvent(store, task.taskId, 'steer', {
    message: 'New direction ' + task.submitToken,
    secret: 'do not transfer',
  });
  appendEvent(
    store,
    task.taskId,
    'message',
    {
      message: 'Check Bearer fake-token',
      attachments: [
        { filename: 'a.png', mime_type: 'image/png', bytes: 4, sha256: 'hash', data_base64: 'binary-payload' },
      ],
    },
    [{ data_base64: 'media-column-payload' }],
  );
  appendEvent(store, task.taskId, 'pause', { message: 'skip this' });
  finish(task);
  const cp = snapshot();
  assert.equal(cp.session_id, null);
  assert.equal(cp.target_subagent_name, 'workerA');
  const msgs = cp.prior_turns[0].messages;
  assert.equal(msgs.length, 6);
  assert.equal(msgs.at(-2).kind, 'steer');
  assert.match(msgs.at(-2).message, /New direction/);
  assert.deepEqual(msgs.at(-1).attachments, [
    { filename: 'a.png', mime_type: 'image/png', bytes: 4, sha256: 'hash' },
  ]);
  assert.doesNotMatch(
    JSON.stringify(cp),
    /stk_|fake-token|binary-payload|media-column-payload|do not transfer|extra-0|skip this/,
  );
});

test('large multilingual checkpoints retain recent evidence within the byte budget', (t) => {
  const { store, start, finish } = fixture(t);
  const text = '数据验证'.repeat(1200);
  const task = start({ prompt: text, context: text, metadata: { constraints: text } });
  const taskId = task.taskId;
  initControl(store);
  for (let index = 0; index < 6; index++) {
    appendEvent(store, taskId, 'message', {
      message: text,
      attachments: Array(8).fill({ filename: text.slice(0, 120) }),
    });
  }
  for (let i = 0; i < 55; i++) {
    store.recordWorkspaceWrite({ taskId, action: 'create', relPath: text.slice(0, 300), sha256: 'hash-' + i });
    store.recordWorkspaceCommand({ taskId, command: text, exitCode: 1, stderrPreview: text });
  }
  finish(task, { rawResult: text, handoff: { todo: ['verify'] } });
  const cp = store.buildSessionCheckpoint(task.sessionId);
  assert.ok(Buffer.byteLength(JSON.stringify(cp)) <= 64 * 1024);
  assert.ok(cp.history_truncated);
  const turn = cp.prior_turns.at(-1);
  assert.equal(turn.artifacts.at(-1).sha256, 'hash-54');
  assert.equal(turn.commands_run.at(-1).exit_code, 1);
  assert.equal(turn.messages.at(-1).attachments.length, 8);
  assert.deepEqual(turn.handoff.todo, ['verify']);
});

test('long history keeps a bounded parent snapshot and the initial goal', (t) => {
  const { start, finish, next, store } = fixture(t);
  let cur = start({
    prompt: 'Initial goal',
    context: 'Initial context',
    metadata: { constraints: 'Preserve API' },
  });
  for (let i = 0; i < 9; i++) {
    finish(cur, { rawResult: 'x'.repeat(10000) + 'final finding' });
    cur = next(cur, 'prefer_reuse');
  }
  const cp = cur.checkpoint;
  assert.equal(cp.goal, 'Initial goal');
  assert.equal(cp.initial_context, 'Initial context');
  assert.equal(cp.initial_constraints, 'Preserve API');
  assert.equal(cp.turn_count, 9);
  assert.ok(cp.history_truncated && cp.prior_turns.length <= 5);
  assert.match(cp.prior_turns.at(-1).result_summary, /final finding/);
  assert.ok(Buffer.byteLength(JSON.stringify(cp)) <= 65536);
  store.db.prepare('UPDATE tasks SET parent_task_id=task_id WHERE task_id=?').run(cur.taskId);
  assert.throws(() => store.buildSessionCheckpoint(cur.sessionId, cur.taskId), /Cycle/);
});
