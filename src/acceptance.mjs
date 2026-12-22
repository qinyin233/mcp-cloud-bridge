import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactText } from './config.mjs';
import { continuationViolation, mergeHandoff } from './continuation.mjs';
import { timingSafeEqualStr } from './db.mjs';
import { checkBlockedCommand, hasActiveCommands } from './exec.mjs';
import { isIgnoredDirectory, resolveSafeWriteTarget, validateWorkspaceRoot } from './workspace.mjs';
import { fileStamp } from './workspace-version.mjs';

// The audit stores the first 1000 characters. A truncated longer command
// must never match a required check, even if it has the same prefix.
const strings = (maxItems, maxLength, description) => ({
  type: 'array',
  maxItems,
  uniqueItems: true,
  description,
  items: { type: 'string', minLength: 1, maxLength },
});
export const acceptanceSchema = {
  type: 'object',
  additionalProperties: false,
  description:
    'Check deliverables against the local filesystem and command audit when submitting. Specify at least one file or check.',
  properties: {
    required_files: strings(32, 512, 'Workspace-relative paths of required regular files. Links are not allowed.'),
    required_checks: strings(
      16,
      999,
      'Exact commands to run from the workspace root after the last edit. Requires execution permission.',
    ),
    require_tests_pass: {
      type: 'boolean',
      description:
        'Default true with required_checks. If explicitly false, each check must run to completion but may exit nonzero.',
    },
    max_repair_rounds: {
      type: 'integer',
      minimum: 0,
      maximum: 10,
      description: 'Number of additional repair attempts before accepting a final unverified result. Default 0.',
    },
  },
};

export function normalizeAcceptance(input, { workspace, allowExec, config = {} } = {}) {
  if (input == null) return null;
  if (
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((name) => !Object.hasOwn(acceptanceSchema.properties, name))
  ) {
    throw new Error('Invalid acceptance object or unknown acceptance field.');
  }
  if (!workspace) throw new Error('Acceptance requires a workspace.');
  const {
    required_files: files = [],
    required_checks: checks = [],
    require_tests_pass: pass = Array.isArray(checks) && checks.length > 0,
    max_repair_rounds: rounds = 0,
  } = input;
  for (const [key, values] of [
    ['required_files', files],
    ['required_checks', checks],
  ]) {
    const schema = acceptanceSchema.properties[key];
    if (
      !Array.isArray(values) ||
      values.length > schema.maxItems ||
      new Set(values).size !== values.length ||
      values.some((s) => typeof s !== 'string' || !s.length || s.trim() !== s || s.length > schema.items.maxLength)
    ) {
      throw new Error('Invalid or duplicate acceptance.' + key + ' entries.');
    }
  }
  if (typeof pass !== 'boolean' || (pass && !checks.length)) {
    throw new Error('require_tests_pass must be boolean and requires explicit required_checks when true.');
  }
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > acceptanceSchema.properties.max_repair_rounds.maximum) {
    throw new Error('max_repair_rounds must be an integer from 0 to 10.');
  }
  if (!files.length && !checks.length) throw new Error('Specify required_files or required_checks.');
  if (checks.length && (!allowExec || config.allowCommandExec === false)) {
    throw new Error('required_checks require execution permission.');
  }
  for (const command of checks) {
    checkBlockedCommand(command);
    if (redactText(command, config.redactions) !== command) throw new Error('Checks cannot contain credentials.');
  }
  const paths = files.map((file) => {
    const rel = file.replaceAll('\\', '/');
    if (
      /[:\0]/.test(rel) ||
      rel.split('/').some((part) => !part || part === '..' || part === '.' || part.toLowerCase() === '.git')
    ) {
      throw new Error('required_files must be relative paths within the workspace.');
    }
    return resolveSafeWriteTarget(workspace, rel, {}, config).relPosix;
  });
  const keys = process.platform === 'win32' ? paths.map((p) => p.toLowerCase()) : paths;
  if (new Set(keys).size !== paths.length) throw new Error('Duplicate required_files paths.');
  return { required_files: paths, required_checks: checks, require_tests_pass: pass, max_repair_rounds: rounds };
}

export function saveAcceptance(store, taskId, criteria) {
  if (!criteria) return;
  store.db
    .prepare('INSERT INTO task_acceptance(task_id, criteria) VALUES (?,?)')
    .run(taskId, JSON.stringify(criteria));
}

function criteriaFor(store, taskId) {
  const row = store.db.prepare('SELECT criteria FROM task_acceptance WHERE task_id=?').get(taskId);
  return row ? JSON.parse(row.criteria) : null;
}

function latest(store, taskId) {
  return store.db
    .prepare(
      'SELECT attempt, repair, evidence, fingerprint FROM acceptance_attempts WHERE task_id=? ORDER BY attempt DESC LIMIT 1',
    )
    .get(taskId);
}

export function acceptanceInfo(store, taskId) {
  const acceptance = criteriaFor(store, taskId);
  if (!acceptance) return {};
  const row = latest(store, taskId);
  const verification = row ? JSON.parse(row.evidence) : null;
  return {
    acceptance,
    verification_ok: verification?.ok ?? null,
    verification,
    repair_rounds: row ? row.attempt - 1 + row.repair : 0,
  };
}

// Local-only history. The remote contract and group summaries never include prior raw submissions.
export function acceptanceAttempts(store, taskId) {
  return store.db
    .prepare(
      'SELECT attempt,status,raw_result,evidence,repair,created_at FROM acceptance_attempts WHERE task_id=? ORDER BY attempt',
    )
    .all(taskId)
    .map(({ evidence, repair, ...row }) => {
      const verification = JSON.parse(evidence);
      return { ...row, repair: Boolean(repair), verification_ok: verification.ok, verification };
    });
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const pathKey = (name) => (process.platform === 'win32' ? name.toLowerCase() : name);
const generatedCaches = new Set(['.pytest_cache', '.ruff_cache', '.mypy_cache']);

// Fingerprint file metadata only. Never follow links or read workspace file
// contents. An incomplete scan cannot certify a check, even on a repeated run.
function inputVersion(store, task, config, criteria) {
  const outputs = new Set(criteria.required_files.map(pathKey));
  const files = [];
  const deadline = performance.now() + 1000;
  let entries = 0;
  function visit(dir, relative, depth) {
    if (depth > 64) throw Error('Tree too deep.');
    const handle = fs.opendirSync(dir);
    try {
      for (let entry; (entry = handle.readSync()); ) {
        if (++entries > 10000 || performance.now() > deadline) throw Error('Scan limit reached.');
        const rel = relative + entry.name;
        const file = path.join(dir, entry.name);
        const stat = fs.lstatSync(file, { bigint: true });
        if (stat.isDirectory()) {
          if (!isIgnoredDirectory(entry.name) && !generatedCaches.has(entry.name)) visit(file, rel + '/', depth + 1);
        } else if (!outputs.has(pathKey(rel))) {
          files.push(digest([rel, fileStamp(stat)]));
        }
      }
    } finally {
      handle.closeSync();
    }
  }
  let rootId;
  try {
    const root = validateWorkspaceRoot(task.workspace, config);
    const stat = fs.lstatSync(root, { bigint: true });
    rootId = [String(stat.dev), String(stat.ino)];
    visit(root, '', 0);
  } catch {
    return null;
  }
  return digest([rootId, store.getWorkspaceWriteStats(task.taskId).count, files.sort()]);
}

function outputSnapshot(workspace, config, criteria) {
  const files = [],
    versions = [];
  for (const path of criteria.required_files) {
    try {
      const { targetPath } = resolveSafeWriteTarget(workspace, path, {}, config);
      const stat = fs.lstatSync(targetPath, { bigint: true });
      if (!stat.isFile()) throw new Error('Expected regular file.');
      versions.push(fileStamp(stat));
      files.push({ path, ok: true });
    } catch {
      versions.push(null);
      files.push({ path, ok: false, reason: 'Missing, restricted or not a regular file.' });
    }
  }
  return { files, versions };
}

// Keep start order and inputs fixed. A check may produce required_files, so
// bind them at exit instead. Each check must still match the final workspace.
export function beginAcceptanceCheck(store, task, config, command) {
  const criteria = criteriaFor(store, task.taskId);
  if (!criteria?.required_checks.includes(command)) return null;
  const inputs = inputVersion(store, task, config, criteria);
  const workspace = task.workspace;
  const { starts } = store.db
    .prepare('UPDATE task_acceptance SET starts=starts+1 WHERE task_id=? RETURNING starts')
    .get(task.taskId);
  return () => ({
    version: inputs && digest([inputs, outputSnapshot(workspace, config, criteria).versions]),
    order: starts,
  });
}

function verify(store, task, config, criteria) {
  const { versions, files } = outputSnapshot(task.workspace, config, criteria);
  const inputs = criteria.required_checks.length ? inputVersion(store, task, config, criteria) : null;
  const version = inputs && digest([inputs, versions]);
  const select = store.db.prepare(
    'SELECT id, exit_code, timed_out, write_version, rel_cwd FROM workspace_commands WHERE task_id=? AND command=? ORDER BY start_order DESC, id DESC LIMIT 1',
  );
  const checks = criteria.required_checks.map((command) => {
    const row = select.get(task.taskId, command);
    if (!row) return { command, ok: false, reason: 'Exact command not run.' };
    let reason;
    if (row.rel_cwd !== '.') reason = 'Run from workspace root.';
    else if (row.timed_out) reason = 'Timed out.';
    else if (row.exit_code === null) reason = 'Did not finish normally.';
    else if (!version || !row.write_version)
      reason = 'Incomplete snapshot. Check access or use a smaller workspace and rerun.';
    else if (row.write_version !== version) reason = 'Workspace changed. Rerun after final edits.';
    else if (criteria.require_tests_pass && row.exit_code !== 0) reason = 'Nonzero exit code.';
    return { command, ok: !reason, audit_id: row.id, exit_code: row.exit_code, ...(reason ? { reason } : {}) };
  });
  return { ok: files.every((f) => f.ok) && checks.every((c) => c.ok), files, checks };
}

export function evaluateSubmission({ store, config, task, args }) {
  const criteria = criteriaFor(store, args.task_id);
  const active = hasActiveCommands(args.task_id);
  // Preserve the store's normal terminal/replay checks on unconditional submissions.
  if (!criteria && (!active || args.status !== 'completed' || !task?.submitToken)) return { repair: false };
  const current = store.getTask(args.task_id);
  if (
    !task ||
    current?.taskId !== task.taskId ||
    !['claimed', 'running'].includes(current.status) ||
    !current.submitToken ||
    !timingSafeEqualStr(current.submitToken, args.submit_token)
  ) {
    throw new Error('Task unavailable or invalid submit_token.');
  }
  if (
    !['completed', 'failed'].includes(args.status) ||
    (args.raw_result != null && typeof args.raw_result !== 'string') ||
    (args.status === 'completed' && !args.raw_result)
  ) {
    throw new Error('Invalid submission.');
  }
  // An invalid handoff is a protocol error, not a failed repair attempt.
  if (args.handoff != null) mergeHandoff(current.handoff, args.handoff);
  // A continuation violation must follow the store's terminal failure path,
  // without giving a replacement worker permission to continue repairing.
  const violation =
    args.status === 'completed' && continuationViolation(current, args.subagent_name, args.reused_subagent);
  const status = violation ? 'failed' : args.status;
  if (active && status === 'completed') {
    return {
      repair: true,
      accepted: false,
      waiting_for_commands: true,
      task_id: current.taskId,
      status: current.status,
      instruction:
        'Wait for running commands to finish or stop them. Check outputs, then submit again. No repair round was consumed.',
    };
  }
  if (!criteria) return { repair: false };
  const previous = latest(store, current.taskId);
  const verification = verify(store, current, config, criteria);
  if (active || violation) {
    verification.ok = false;
    verification.reason = violation || 'Commands still running.';
  }
  const fingerprint = digest([status, args.raw_result, verification]);
  const replayed = previous?.fingerprint === fingerprint;
  const attempt = replayed ? previous.attempt : (previous?.attempt ?? 0) + 1;
  const repair = status === 'completed' && !verification.ok && attempt <= criteria.max_repair_rounds;
  if (!replayed) {
    store.db
      .prepare(
        'INSERT INTO acceptance_attempts(task_id,attempt,status,raw_result,evidence,repair,fingerprint,created_at) VALUES (?,?,?,?,?,?,?,?)',
      )
      .run(
        current.taskId,
        attempt,
        status,
        args.raw_result ?? null,
        JSON.stringify(verification),
        Number(repair),
        fingerprint,
        new Date().toISOString(),
      );
  }
  const summary = {
    repair,
    verification_ok: verification.ok,
    verification,
    repair_rounds: attempt - 1 + Number(repair),
  };
  if (!repair) return summary;
  return {
    ...summary,
    accepted: false,
    task_id: current.taskId,
    status: current.status,
    replayed,
    max_repair_rounds: criteria.max_repair_rounds,
    instruction:
      'Do not finish yet. Fix the reported problems in this task, rerun the exact checks from the workspace root, then submit again with the same token. If blocked, submit status="failed" with the reason.',
  };
}
