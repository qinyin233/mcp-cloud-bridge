import { createHash, randomUUID } from 'node:crypto';
import { beginAcceptanceCheck } from './acceptance.mjs';
import { timingSafeEqualStr } from './db.mjs';
import { backgroundJobsByTask, checkBlockedCommand, startWorkspaceCommand } from './exec.mjs';

const taskArgs = { task_id: { type: 'string' }, submit_token: { type: 'string' } };
const jobId = { job_id: { type: 'string' } };
const key = { type: 'string', minLength: 1, maxLength: 128 };
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });

function tool(action, description, properties = {}, required = []) {
  const read = ['poll', 'read', 'list'].includes(action);
  return {
    name: 'workspace_exec_' + action,
    description,
    annotations: {
      readOnlyHint: read,
      destructiveHint: !read,
      idempotentHint: action !== 'input',
      openWorldHint: !read,
    },
    inputSchema: {
      type: 'object',
      properties: { ...taskArgs, ...properties },
      required: [...Object.keys(taskArgs), ...required],
      additionalProperties: false,
    },
  };
}

export const jobTools = [
  tool(
    'start',
    'Start a background command. Reuse idempotency_key for retries with identical arguments. Jobs survive client reconnects within this bridge process until task closure. Use poll/read for output. Set stdin=true to accept input.',
    {
      idempotency_key: key,
      command: { type: 'string', minLength: 1, maxLength: 8192 },
      rel_cwd: { type: 'string' },
      env: { type: 'object', additionalProperties: { type: 'string' } },
      timeout_seconds: {
        type: 'number',
        minimum: 1,
        maximum: 86400,
        description: 'Default 120s. Subject to maxJobTimeoutSeconds (normally 3600s).',
      },
      stdin: { type: 'boolean' },
    },
    ['command', 'idempotency_key'],
  ),
  tool(
    'poll',
    'Check status, exit code and available output bytes. Optionally wait up to 30s for completion.',
    { ...jobId, wait_seconds: { type: 'number', minimum: 0, maximum: 30 } },
    ['job_id'],
  ),
  tool(
    'read',
    'Read redacted stdout (default) or stderr. Pass next_cursor as cursor on subsequent reads of the same stream, or tail_bytes for a recent excerpt. dropped_bytes reports overwritten bytes.',
    {
      ...jobId,
      stream: { type: 'string', enum: ['stdout', 'stderr'] },
      cursor: integer(0, Number.MAX_SAFE_INTEGER),
      max_bytes: integer(4, 131072),
      tail_bytes: integer(1, 131072),
    },
    ['job_id'],
  ),
  tool(
    'input',
    'Send UTF-8 input to a job started with stdin=true. Include a newline for line input. Set eof=true to close stdin. No PTY.',
    { ...jobId, data: { type: 'string', maxLength: 8192 }, eof: { type: 'boolean' } },
    ['job_id'],
  ),
  tool('stop', 'Stop one job and its process tree. Buffered output remains readable during this task.', jobId, [
    'job_id',
  ]),
  tool('list', 'List running and finished jobs belonging to this task.'),
];

function summary(job) {
  return {
    job_id: job.id,
    status: job.status,
    exit_code: job.exitCode ?? null,
    started_at: new Date(job.startedAt).toISOString(),
    duration_ms: job.duration ?? Date.now() - job.startedAt,
    timeout_seconds: job.timeout,
    timed_out: job.status === 'timed_out',
    cancelled: job.status === 'stopped',
    stdin_open: Boolean(job.proc?.stdin?.writable),
    stdout_bytes: job.stdout.bytes,
    stderr_bytes: job.stderr.bytes,
    ...(job.auditError ? { audit_error: true } : {}),
  };
}

function start(args, task, store, config) {
  const { idempotency_key: key, command, env = {}, stdin = false, timeout_seconds: timeout } = args;
  if (typeof key !== 'string' || !key.trim() || key.length > 128)
    throw new Error('Provide a nonempty idempotency_key of up to 128 characters.');
  if (typeof stdin !== 'boolean') throw new Error('stdin must be boolean.');
  if (
    !env ||
    typeof env !== 'object' ||
    Array.isArray(env) ||
    Object.values(env).some((v) => typeof v !== 'string')
  ) {
    throw new Error('env must map names to strings.');
  }
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 1 || timeout > 86400)) {
    throw new Error('timeout_seconds must be between 1 and 86400.');
  }
  if (args.rel_cwd !== undefined && typeof args.rel_cwd !== 'string') throw new Error('rel_cwd must be a string.');
  const relCwd = args.rel_cwd || '.';
  const jobs = backgroundJobsByTask.get(task.taskId) ?? new Map();
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        command,
        relCwd,
        stdin,
        timeout,
        Object.keys(env)
          .sort()
          .map((k) => [k, env[k]]),
      ]),
    )
    .digest('hex');
  for (const existing of jobs.values()) {
    if (existing.key !== key) continue;
    if (existing.fingerprint !== fingerprint)
      throw new Error('This idempotency_key was used with different arguments.');
    return { ...summary(existing), replayed: true };
  }
  // Bound the sum of all active and retained output buffers across tasks.
  let count = 0;
  for (const entries of backgroundJobsByTask.values()) count += entries.size;
  if (count >= 256) throw new Error('Background job capacity reached. Finish or cancel older tasks first.');

  const finishCheck = beginAcceptanceCheck(store, task, config, command);
  const proc = startWorkspaceCommand(
    task.workspace,
    {
      taskId: task.taskId,
      command,
      relCwd,
      env,
      stdin,
      timeoutSeconds: timeout,
      currentCommandCount: store.getWorkspaceCommandCount(task.taskId),
      redactSecrets: [task.submitToken],
      background: true,
    },
    config,
  );
  const job = {
    id: 'job_' + randomUUID(),
    status: 'running',
    proc,
    key,
    fingerprint,
    stdout: proc.stdout,
    stderr: proc.stderr,
    timeout: proc.timeout_seconds,
    startedAt: proc.startedAt,
    waiters: new Set(),
  };
  jobs.set(job.id, job);
  backgroundJobsByTask.set(task.taskId, jobs);
  proc.done.then((result) => {
    job.status = result.timed_out
      ? 'timed_out'
      : result.cancelled
        ? 'stopped'
        : result.exit_code === 0
          ? 'completed'
          : 'failed';
    job.exitCode = result.exit_code;
    job.duration = result.duration_ms;
    job.proc = null;
    try {
      store.recordWorkspaceCommand({
        taskId: task.taskId,
        writeVersion: finishCheck?.(),
        relCwd: result.cwd,
        command: result.command,
        exitCode: result.exit_code,
        timedOut: result.timed_out,
        durationMs: result.duration_ms,
        stdoutPreview: result.stdout,
        stderrPreview: result.stderr,
      });
    } catch {
      job.auditError = true;
    }
    for (const resolve of job.waiters) resolve();
  });
  return { ...summary(job), replayed: false };
}

async function poll(job, seconds = 0) {
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 30)
    throw new Error('wait_seconds must be between 0 and 30.');
  if (!seconds || !job.proc) return;
  if (job.waiters.size >= 32) throw new Error('Too many pending polls.');
  await new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      job.waiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, seconds * 1000);
    job.waiters.add(done);
  });
}

function read(job, args) {
  const { cursor, tail_bytes: tail, max_bytes: max, stream = 'stdout' } = args;
  if (!['stdout', 'stderr'].includes(stream)) throw new Error('stream must be stdout or stderr.');
  if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0)) throw new Error('Invalid cursor.');
  if (
    tail !== undefined &&
    (!Number.isInteger(tail) || tail < 1 || tail > 131072 || cursor !== undefined || max !== undefined)
  ) {
    throw new Error('Use tail_bytes (1..131072) independently of cursor and max_bytes.');
  }
  if (max !== undefined && (!Number.isInteger(max) || max < 4 || max > 131072))
    throw new Error('max_bytes must be 4..131072.');
  return { ...summary(job), stream, ...job[stream].read(args) };
}

function input(job, { data = '', eof = false }) {
  const stdin = job.proc?.stdin;
  if (!stdin?.writable || stdin.destroyed) throw new Error('Job stdin is closed.');
  if (typeof data !== 'string' || data.length > 8192 || typeof eof !== 'boolean' || (!data && !eof)) {
    throw new Error('Provide data (up to 8192 characters) or eof=true.');
  }
  if (data.trim()) checkBlockedCommand(data);
  if (stdin.writableLength + Buffer.byteLength(data) > 65536) throw new Error('Job stdin buffer full.');
  if (eof) stdin.end(data);
  else stdin.write(data);
  return { ...summary(job), queued_bytes: Buffer.byteLength(data) };
}

export async function runJobTool(name, args, { task, store, config }) {
  const allowed = (t) =>
    t?.taskId === args.task_id &&
    t?.provider === task.provider &&
    t?.allowExec &&
    t.workspace &&
    config.allowCommandExec !== false &&
    ['claimed', 'running'].includes(t.status) &&
    t.submitToken &&
    timingSafeEqualStr(t.submitToken, args.submit_token);
  if (!allowed(task) || !allowed(store.getTask(task.taskId))) throw new Error('Execution unavailable.');
  if (name === 'workspace_exec_start') return start(args, task, store, config);
  const jobs = backgroundJobsByTask.get(task.taskId);
  if (name === 'workspace_exec_list') return { jobs: Array.from(jobs?.values() || [], summary) };
  const job = jobs?.get(args.job_id);
  if (!job) throw new Error('Job unavailable.');
  switch (name) {
    case 'workspace_exec_read':
      return read(job, args);
    case 'workspace_exec_input':
      return input(job, args);
    case 'workspace_exec_poll':
      await poll(job, args.wait_seconds);
      break;
    case 'workspace_exec_stop':
      await job.proc?.stop();
      break;
    default:
      throw new Error('Unknown job operation.');
  }
  if (!allowed(store.getTask(task.taskId))) throw new Error('Task closed while waiting.');
  return summary(job);
}
