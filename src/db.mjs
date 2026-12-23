import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildCheckpoint, continuationViolation, mergeHandoff, safeCheckpoint } from './continuation.mjs';

export class BridgeStore {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        // Create before opening so SQLite also derives private WAL/SHM modes.
        const fd = fs.openSync(dbPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile()) throw Error('Database must be a regular file.');
          if (stat.mode & 0o077) fs.fchmodSync(fd, 0o600);
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.waiters = new Map();
    this._migrate();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        principal TEXT NOT NULL DEFAULT 'default',
        event_name TEXT NOT NULL,
        arguments_json TEXT NOT NULL DEFAULT '{}',
        callback_url TEXT NOT NULL,
        secret TEXT NOT NULL,
        refresh_before TEXT,
        cursor TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_delivery_at TEXT,
        last_delivery_status TEXT,
        last_delivery_error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_subscriptions_active_event
        ON subscriptions (event_name, active);

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL DEFAULT 'default',
        session_id TEXT,
        parent_task_id TEXT,
        channel TEXT,
        prompt TEXT NOT NULL,
        context TEXT,
        workspace TEXT,
        allow_write INTEGER NOT NULL DEFAULT 0,
        allow_exec INTEGER NOT NULL DEFAULT 0,
        write_subdir TEXT,
        continuation_mode TEXT,
        checkpoint_json TEXT,
        handoff_json TEXT,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        required_model TEXT NOT NULL,
        required_effort TEXT NOT NULL,
        submit_token TEXT NOT NULL,
        status TEXT NOT NULL,
        progress_note TEXT,
        subagent_name TEXT,
        reused_subagent INTEGER,
        actual_model TEXT,
        actual_effort TEXT,
        submitted_by TEXT,
        raw_result TEXT,
        error TEXT,
        policy_ok INTEGER,
        policy_warning TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        claimed_at TEXT,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_created_at
        ON tasks (created_at DESC);

      CREATE TABLE IF NOT EXISTS deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        http_status INTEGER,
        ok INTEGER NOT NULL,
        attempts INTEGER NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_deliveries_task_id
        ON deliveries (task_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS workspace_writes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        action TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        created_new INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT,
        owned_version TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_workspace_writes_task
        ON workspace_writes (task_id, id DESC);

      CREATE TABLE IF NOT EXISTS workspace_commands (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        write_version TEXT,
        start_order INTEGER,
        rel_cwd TEXT NOT NULL,
        command TEXT NOT NULL,
        exit_code INTEGER,
        timed_out INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        stdout_preview TEXT,
        stderr_preview TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_workspace_commands_task
        ON workspace_commands (task_id, id DESC);

      CREATE TABLE IF NOT EXISTS task_acceptance (
        task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
        criteria TEXT NOT NULL,
        starts INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS acceptance_attempts (
        task_id TEXT NOT NULL REFERENCES task_acceptance(task_id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL,
        status TEXT NOT NULL,
        raw_result TEXT,
        evidence TEXT NOT NULL,
        repair INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(task_id, attempt)
      );

      CREATE TABLE IF NOT EXISTS security_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        client_ip TEXT,
        task_id TEXT,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_security_events_created
        ON security_events (id DESC);
    `);

    // Non-destructive column migration for pre-existing DB files
    const writeCols = this.db.prepare('PRAGMA table_info(workspace_writes)').all();
    if (!writeCols.some((col) => col.name === 'owned_version'))
      this.db.exec('ALTER TABLE workspace_writes ADD COLUMN owned_version TEXT');
    const commandCols = this.db.prepare('PRAGMA table_info(workspace_commands)').all().map((c) => c.name);
    if (!commandCols.includes('write_version')) this.db.exec('ALTER TABLE workspace_commands ADD COLUMN write_version TEXT');
    if (!commandCols.includes('start_order')) this.db.exec('ALTER TABLE workspace_commands ADD COLUMN start_order INTEGER');
    const taskCols = new Set(
      this.db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name)
    );
    if (!taskCols.has('provider')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN provider TEXT NOT NULL DEFAULT 'default';");
    }
    // Keep the legacy NOT NULL column. An empty value is never a valid token.
    this.db.exec("UPDATE tasks SET submit_token = '' WHERE status IN ('completed','failed','cancelled') AND submit_token <> ''");
    if (!taskCols.has('claim_hash')) this.db.exec('ALTER TABLE tasks ADD COLUMN claim_hash TEXT');
    if (!taskCols.has('stop_state')) this.db.exec('ALTER TABLE tasks ADD COLUMN stop_state TEXT');
    if (!taskCols.has('commands_targeted')) this.db.exec('ALTER TABLE tasks ADD COLUMN commands_targeted INTEGER');
    if (!taskCols.has('commands_stopped_at')) this.db.exec('ALTER TABLE tasks ADD COLUMN commands_stopped_at TEXT');
    if (!taskCols.has('allow_write')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN allow_write INTEGER NOT NULL DEFAULT 0;');
    }
    if (!taskCols.has('allow_exec')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN allow_exec INTEGER NOT NULL DEFAULT 0;');
    }
    if (!taskCols.has('write_subdir')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN write_subdir TEXT;');
    }
    if (!taskCols.has('session_id')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN session_id TEXT;');
    }
    if (!taskCols.has('parent_task_id')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;');
    }
    if (!taskCols.has('continuation_mode')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN continuation_mode TEXT;');
    }
    if (!taskCols.has('checkpoint_json')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN checkpoint_json TEXT;');
    }
    if (!taskCols.has('handoff_json')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN handoff_json TEXT;');
    }
    if (!taskCols.has('attachments_json')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!taskCols.has('subagent_name')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN subagent_name TEXT;');
    }
    if (!taskCols.has('reused_subagent')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN reused_subagent INTEGER;');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_session_id ON tasks (session_id, created_at ASC);');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_groups (
        group_id TEXT PRIMARY KEY, provider TEXT NOT NULL, max_parallel INTEGER NOT NULL,
        created_at TEXT NOT NULL, cancelled_at TEXT
      );
      CREATE TABLE IF NOT EXISTS task_group_members (
        group_id TEXT NOT NULL REFERENCES task_groups(group_id), member_key TEXT NOT NULL,
        task_id TEXT UNIQUE NOT NULL REFERENCES tasks(task_id), depends_json TEXT NOT NULL,
        PRIMARY KEY (group_id, member_key)
      );
      CREATE TABLE IF NOT EXISTS task_queue (
        task_id TEXT PRIMARY KEY REFERENCES tasks(task_id),
        state TEXT NOT NULL CHECK(state IN ('waiting','sending','ready')), reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_task_queue_state ON task_queue(state);
    `);
    if (!this.db.prepare('PRAGMA table_info(task_queue)').all().some(c => c.name === 'admitted_ms')) {
      this.db.exec('ALTER TABLE task_queue ADD COLUMN admitted_ms INTEGER');
    }
  }

  close() {
    this.scheduler?.clearTimer();
    for (const set of this.waiters.values()) {
      for (const entry of set) {
        clearTimeout(entry.timer);
        entry.resolve(null);
      }
    }
    this.waiters.clear();
    this.db.close();
  }

  recordSecurityEvent({ eventType, clientIp = null, taskId = null, detail }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO security_events (event_type, client_ip, task_id, detail, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(eventType, clientIp, taskId, String(detail || '').slice(0, 500), now);
  }

  listSecurityEvents({ taskId = null, limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 50, 200));
    const rows = taskId
      ? this.db.prepare('SELECT * FROM security_events WHERE task_id = ? ORDER BY id DESC LIMIT ?').all(taskId, cap)
      : this.db.prepare('SELECT * FROM security_events ORDER BY id DESC LIMIT ?').all(cap);
    return rows.map((r) => ({
      id: r.id,
      event_type: r.event_type,
      client_ip: r.client_ip,
      task_id: r.task_id,
      detail: r.detail,
      created_at: r.created_at,
    }));
  }

  recordWorkspaceWrite({ taskId, action, relPath, createdNew = false, bytes = 0, sha256 = null, receipt }) {
    const now = new Date().toISOString();
    // A replacement is still ours only across an unbroken chain of writes.
    // A deletion, external edit or legacy row with no receipt closes the chain.
    let owned = null;
    if (receipt?.after && sha256) {
      const previous = this.db.prepare(
        'SELECT owned_version FROM workspace_writes WHERE task_id=? AND rel_path=? ORDER BY id DESC LIMIT 1'
      ).get(taskId, relPath);
      if (createdNew ? receipt.before === null : receipt.before && previous?.owned_version === receipt.before)
        owned = receipt.after;
    }
    this.db.prepare(`
      INSERT INTO workspace_writes (task_id, action, rel_path, created_new, bytes, sha256, created_at, owned_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(taskId, action, relPath, createdNew ? 1 : 0, bytes, sha256, now, owned);
  }

  getWorkspaceWriteStats(taskId) {
    const row = this.db.prepare(
      'SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS total_bytes FROM workspace_writes WHERE task_id = ?'
    ).get(taskId);
    return {
      count: Number(row?.count || 0),
      totalBytes: Number(row?.total_bytes || 0),
    };
  }

  getTaskOwnedFile(taskId, relPath) {
    const row = this.db.prepare(
      'SELECT owned_version, sha256, bytes FROM workspace_writes WHERE task_id=? AND rel_path=? ORDER BY id DESC LIMIT 1'
    ).get(taskId, relPath);
    return row?.owned_version ? row : null;
  }

  listWorkspaceWrites({ taskId = null, limit = 100 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 100, 300));
    const rows = taskId
      ? this.db.prepare('SELECT * FROM workspace_writes WHERE task_id = ? ORDER BY id ASC LIMIT ?').all(taskId, cap)
      : this.db.prepare('SELECT * FROM workspace_writes ORDER BY id DESC LIMIT ?').all(cap);
    return rows.map((r) => ({
      id: r.id,
      task_id: r.task_id,
      action: r.action,
      rel_path: r.rel_path,
      created_new: Boolean(r.created_new),
      bytes: r.bytes,
      sha256: r.sha256,
      created_at: r.created_at,
    }));
  }

  recordWorkspaceCommand({
    taskId,
    writeVersion = null,
    relCwd = '.',
    command,
    exitCode = null,
    timedOut = false,
    durationMs = 0,
    stdoutPreview = '',
    stderrPreview = '',
  }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO workspace_commands (
        task_id, write_version, start_order, rel_cwd, command, exit_code, timed_out, duration_ms, stdout_preview, stderr_preview, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      taskId,
      writeVersion?.version ?? null,
      writeVersion?.order ?? null,
      relCwd,
      String(command || '').slice(0, 1000),
      exitCode,
      timedOut ? 1 : 0,
      Math.max(0, Math.round(Number(durationMs) || 0)),
      String(stdoutPreview || '').slice(0, 500),
      String(stderrPreview || '').slice(0, 500),
      now
    );
  }

  getWorkspaceCommandCount(taskId) {
    const row = this.db.prepare(
      'SELECT COUNT(*) AS count FROM workspace_commands WHERE task_id = ?'
    ).get(taskId);
    return Number(row?.count || 0);
  }

  listWorkspaceCommands({ taskId = null, limit = 100 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 100, 300));
    const rows = taskId
      ? this.db.prepare('SELECT * FROM workspace_commands WHERE task_id = ? ORDER BY id ASC LIMIT ?').all(taskId, cap)
      : this.db.prepare('SELECT * FROM workspace_commands ORDER BY id DESC LIMIT ?').all(cap);
    return rows.map((r) => ({
      id: r.id,
      task_id: r.task_id,
      rel_cwd: r.rel_cwd,
      command: r.command,
      exit_code: r.exit_code,
      timed_out: Boolean(r.timed_out),
      duration_ms: r.duration_ms,
      stdout_preview: r.stdout_preview,
      stderr_preview: r.stderr_preview,
      created_at: r.created_at,
    }));
  }

  upsertSubscription({ id, principal = 'default', eventName, argumentsObj = {}, callbackUrl, secret, refreshBefore, cursor = null }) {
    const now = new Date().toISOString();
    const argsJson = JSON.stringify(argumentsObj || {});
    const existing = this.db.prepare('SELECT id FROM subscriptions WHERE id = ?').get(id);
    if (existing) {
      this.db.prepare(`
        UPDATE subscriptions
        SET principal = ?, event_name = ?, arguments_json = ?, callback_url = ?,
            secret = ?, refresh_before = ?, cursor = ?, active = 1, updated_at = ?
        WHERE id = ?
      `).run(principal, eventName, argsJson, callbackUrl, secret, refreshBefore, cursor, now, id);
    } else {
      this.db.prepare(`
        INSERT INTO subscriptions (
          id, principal, event_name, arguments_json, callback_url, secret,
          refresh_before, cursor, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(id, principal, eventName, argsJson, callbackUrl, secret, refreshBefore, cursor, now, now);
    }
    return this.getSubscription(id);
  }

  getSubscription(id) {
    const row = this.db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id);
    return row ? this._formatSub(row) : null;
  }

  listSubscriptions({ includeInactive = false } = {}) {
    const sql = includeInactive
      ? 'SELECT * FROM subscriptions ORDER BY updated_at DESC'
      : 'SELECT * FROM subscriptions WHERE active = 1 ORDER BY updated_at DESC';
    return this.db.prepare(sql).all().map((r) => this._formatSub(r));
  }

  findActiveSubscriptionsForEvent(eventName, channel, principal, nowMs = Date.now()) {
    const rows = this.db.prepare(
      'SELECT * FROM subscriptions WHERE event_name = ? AND principal = ? AND active = 1 ORDER BY updated_at DESC'
    ).all(eventName, principal);

    return rows
      .map((r) => this._formatSub(r))
      .filter((sub) => {
        if (sub.refreshBefore) {
          const exp = Date.parse(sub.refreshBefore);
          if (!Number.isFinite(exp) || exp <= nowMs) return false;
        }
        const filterChannel = sub.arguments?.channel;
        if (filterChannel && channel && filterChannel !== channel) return false;
        if (filterChannel && !channel) return false;
        return true;
      });
  }

  deactivateSubscription({ principal, id = null, eventName = null, callbackUrl = null, argumentsObj = null }) {
    const now = new Date().toISOString();
    if (id) {
      const info = this.db.prepare(
        'UPDATE subscriptions SET active = 0, updated_at = ? WHERE principal = ? AND id = ?'
      ).run(now, principal, id);
      return { id, changes: info.changes };
    }
    if (eventName && callbackUrl) {
      const argsJson = argumentsObj ? JSON.stringify(argumentsObj) : null;
      const info = argsJson !== null
        ? this.db.prepare(
            'UPDATE subscriptions SET active = 0, updated_at = ? WHERE principal = ? AND event_name = ? AND callback_url = ? AND arguments_json = ?'
          ).run(now, principal, eventName, callbackUrl, argsJson)
        : this.db.prepare(
            'UPDATE subscriptions SET active = 0, updated_at = ? WHERE principal = ? AND event_name = ? AND callback_url = ?'
          ).run(now, principal, eventName, callbackUrl);
      return { id: null, changes: info.changes };
    }
    return { id: null, changes: 0 };
  }

  recordDelivery({ eventId, taskId, subscriptionId, httpStatus, ok, attempts, error = null }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO deliveries (event_id, task_id, subscription_id, http_status, ok, attempts, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(eventId, taskId, subscriptionId, httpStatus ?? null, ok ? 1 : 0, attempts, error, now);

    this.db.prepare(`
      UPDATE subscriptions
      SET last_delivery_at = ?, last_delivery_status = ?, last_delivery_error = ?, updated_at = ?
      WHERE id = ?
    `).run(now, ok ? `ok:${httpStatus}` : `error:${httpStatus ?? 'network'}`, error, now, subscriptionId);
  }

  listDeliveriesForTask(taskId) {
    return this.db.prepare(
      'SELECT event_id, subscription_id, http_status, ok, attempts, error, created_at FROM deliveries WHERE task_id = ? ORDER BY id DESC'
    ).all(taskId).map((r) => ({
      eventId: r.event_id,
      subscriptionId: r.subscription_id,
      httpStatus: r.http_status,
      ok: Boolean(r.ok),
      attempts: r.attempts,
      error: r.error,
      createdAt: r.created_at,
    }));
  }

  createTask({
    provider = 'default',
    prompt,
    context = null,
    workspace = null,
    allowWrite = false,
    allowExec = false,
    writeSubdir = null,
    sessionId = null,
    parentTaskId = null,
    continuationMode = null,
    checkpoint = null,
    attachments = [],
    metadata = {},
    requiredModel,
    requiredEffort,
    channel = null,
  }) {
    const now = new Date().toISOString();
    const taskId = `task_${crypto.randomUUID().replace(/-/g, '')}`;
    if (parentTaskId && this.taskProvider(parentTaskId) !== provider) {
      throw new Error('Task parent unavailable for provider.');
    }
    const resolvedSessionId = sessionId || `sess_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const submitToken = `stk_${crypto.randomBytes(24).toString('base64url')}`;
    this.db.prepare(`
      INSERT INTO tasks (
        task_id, provider, session_id, parent_task_id, channel, prompt, context, workspace,
        allow_write, allow_exec, write_subdir, continuation_mode, checkpoint_json,
        attachments_json, metadata_json, required_model, required_effort, submit_token,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
    `).run(
      taskId,
      provider,
      resolvedSessionId,
      parentTaskId,
      channel,
      prompt,
      context,
      workspace,
      allowWrite ? 1 : 0,
      allowExec ? 1 : 0,
      writeSubdir,
      continuationMode,
      checkpoint ? JSON.stringify(safeCheckpoint(checkpoint, continuationMode)) : null,
      JSON.stringify(Array.isArray(attachments) ? attachments : []),
      JSON.stringify(metadata || {}),
      requiredModel,
      requiredEffort,
      submitToken,
      now,
      now
    );
    return this.getTask(taskId);
  }

  cancelTask(taskId, reason = 'Cancelled by local agent.', { commands = 0, deferNotify = false } = {}) {
    const task = this.getTask(taskId);
    if (!task) {
      return { ok: false, error: `Task not found: ${taskId}` };
    }
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
      return {
        ok: false,
        alreadyTerminal: true,
        status: task.status,
        error: `Task is already terminal (${task.status}).`,
      };
    }
    const now = new Date().toISOString();
    const info = this.db.prepare(`
      UPDATE tasks
      SET status = 'cancelled', submit_token = '', claim_hash = NULL,
          stop_state = ?, commands_targeted = ?,
          error = ?,
          completed_at = ?,
          updated_at = ?
      WHERE task_id = ? AND status NOT IN ('completed', 'failed', 'cancelled')
    `).run(commands ? 'stopping' : 'no_commands', commands,
           String(reason || 'Cancelled by local agent.').slice(0, 500), now, now, taskId);
    if (!info.changes) return { ok: false, alreadyTerminal: true, error: 'Task already closed.' };
    const updated = this.getTask(taskId);
    if (!deferNotify) this._notifyTaskDone(taskId, updated);
    return { ok: true, task: updated };
  }

  recordCommandStop(taskId, confirmed) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE tasks SET stop_state=?, commands_stopped_at=?, updated_at=?
      WHERE task_id=? AND status='cancelled' AND stop_state IN ('stopping','unconfirmed')
    `).run(confirmed ? 'stopped' : 'unconfirmed', confirmed ? now : null, now, taskId);
  }

  listTasksBySession(sessionId) {
    if (!sessionId) return [];
    const rows = this.db.prepare(
      'SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'
    ).all(sessionId);
    return rows.map((r) => this._formatTask(r));
  }

  findActiveTaskInSession(sessionId) {
    if (!sessionId) return null;
    const row = this.db.prepare(
      "SELECT * FROM tasks WHERE session_id = ? AND status IN ('queued', 'dispatched', 'claimed', 'running') ORDER BY created_at DESC LIMIT 1"
    ).get(sessionId);
    return row ? this._formatTask(row) : null;
  }

  getLatestTaskInSession(sessionId) {
    if (!sessionId) return null;
    const row = this.db.prepare(
      'SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'
    ).get(sessionId);
    return row ? this._formatTask(row) : null;
  }

  buildSessionCheckpoint(sessionId, parentTaskId = null, provider = null) {
    return buildCheckpoint(this.db, sessionId, parentTaskId, provider);
  }

  markTaskDispatched(taskId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE tasks SET status = 'dispatched', updated_at = ?
      WHERE task_id = ? AND status = 'queued'
    `).run(now, taskId);
    return this.getTask(taskId);
  }

  claimTask(taskId, provider, { claim_id, submit_token } = {}) {
    if (submit_token !== undefined && (claim_id !== undefined || typeof submit_token !== 'string' || !submit_token)) {
      return null;
    }
    if (claim_id !== undefined && (typeof claim_id !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(claim_id))) {
      return null;
    }
    const hash = claim_id ? crypto.createHash('sha256').update(claim_id).digest('hex') : null;
    // A token can only reread an existing claim. Legacy first claims omit both credentials.
    if (submit_token === undefined) {
      const now = new Date().toISOString();
      const row = this.db.prepare(`
        UPDATE tasks SET status='claimed', claimed_at=?, updated_at=?, claim_hash=?
        WHERE task_id=? AND provider=? AND status IN ('queued','dispatched')
          AND NOT EXISTS (SELECT 1 FROM task_queue q WHERE q.task_id = tasks.task_id AND q.state='waiting')
        RETURNING *
      `).get(now, now, hash, taskId, provider);
      if (row) return this._formatTask(row);
    }

    // A duplicate event knows the provider and task ID, but not the claimant's retry key.
    const active = this.db.prepare(`
      SELECT * FROM tasks WHERE task_id=? AND provider=? AND status IN ('claimed','running') AND submit_token <> ''
    `).get(taskId, provider);
    if (!active) return null;
    if ((hash && active.claim_hash && timingSafeEqualStr(hash, active.claim_hash)) ||
        (typeof submit_token === 'string' && timingSafeEqualStr(submit_token, active.submit_token))) {
      return this._formatTask(active);
    }
    return null;
  }

  updateTaskProgress({ taskId, submitToken, note, actualModel = null, actualEffort = null, subagentName = null, handoff = null }) {
    const task = this.getTask(taskId);
    if (!task) return { ok: false, error: 'Task not found.' };
    if (!task.submitToken || !timingSafeEqualStr(task.submitToken, submitToken)) {
      return { ok: false, error: 'Invalid submit_token.' };
    }
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
      return { ok: false, error: `Task is already terminal (${task.status}).` };
    }
    let merged;
    try { merged = mergeHandoff(task.handoff, handoff); }
    catch (err) { return { ok: false, error: err.message }; }
    const now = new Date().toISOString();
    const info = this.db.prepare(`
      UPDATE tasks
      SET status = 'running',
          progress_note = COALESCE(?, progress_note),
          handoff_json = ?,
          actual_model = COALESCE(?, actual_model),
          actual_effort = COALESCE(?, actual_effort),
          subagent_name = COALESCE(?, subagent_name),
          updated_at = ?
      WHERE task_id = ? AND status IN ('claimed','running') AND submit_token = ?
    `).run(note ?? null, merged ? JSON.stringify(merged) : null, actualModel, actualEffort, subagentName, now, taskId, submitToken);
    if (!info.changes) return { ok: false, error: 'Task unavailable.' };
    return { ok: true, task: this.getTask(taskId) };
  }

  submitTaskResult({
    taskId,
    submitToken,
    status,
    rawResult = null,
    actualModel = null,
    actualEffort = null,
    submittedBy = null,
    subagentName = null,
    reusedSubagent = null,
    handoff = null,
    error = null,
  }) {
    const task = this.getTask(taskId);
    if (!task) {
      return { accepted: false, error: 'Task not found.' };
    }
    if (task.status === 'cancelled') {
      return {
        accepted: false,
        alreadyCancelled: true,
        error: 'Task was cancelled by local agent; result submission rejected.',
      };
    }
    if (task.status === 'completed') {
      return {
        accepted: false,
        alreadyCompleted: true,
        error: 'Task already completed; overwrite blocked to preserve native subagent output.',
      };
    }

    if (task.status === 'failed') return { accepted: false, error: 'Task already failed.' };
    if (!task.submitToken || !timingSafeEqualStr(task.submitToken, submitToken)) {
      return { accepted: false, error: 'Invalid submit_token.' };
    }
    if (!['completed','failed'].includes(status)) return { accepted: false, error: 'Invalid status.' };
    let merged;
    try { merged = mergeHandoff(task.handoff, handoff); }
    catch (err) { return { accepted: false, error: err.message }; }
    const violation = status === 'completed' ? continuationViolation(task, subagentName, reusedSubagent) : null;
    const normalizedStatus = violation ? 'failed' : status;
    const warnings = [];
    const requireSpecificModel = Boolean(task.requiredModel && task.requiredModel !== 'auto');
    const requireSpecificEffort = Boolean(task.requiredEffort && task.requiredEffort !== 'auto');
    const modelMatched = !requireSpecificModel || actualModel === task.requiredModel;
    const effortMatched = !requireSpecificEffort || actualEffort === task.requiredEffort;
    const allowedSubmitters = new Set(['subagent', 'remote_agent', 'parent_verbatim']);
    const submitterValid = allowedSubmitters.has(submittedBy);

    if (normalizedStatus === 'completed') {
      if (!modelMatched) {
        warnings.push(`Model mismatch: required "${task.requiredModel}", got "${actualModel ?? 'unspecified'}".`);
      }
      if (!effortMatched) {
        warnings.push(`Reasoning effort mismatch: required "${task.requiredEffort}", got "${actualEffort ?? 'unspecified'}".`);
      }
      if (submittedBy === 'parent_verbatim') {
        warnings.push('Submitted by remote orchestrator in verbatim fallback mode (not direct subagent submission).');
      } else if (!submitterValid) {
        warnings.push(`Unexpected submitted_by="${submittedBy ?? 'unspecified'}"; expected "subagent", "remote_agent", or "parent_verbatim".`);
      }
    }

    if (violation) warnings.push(violation);
    const policyOk = normalizedStatus === 'completed'
      ? (modelMatched && effortMatched && submitterValid)
      : false;
    const policyWarning = warnings.length > 0 ? warnings.join(' ') : null;

    const now = new Date().toISOString();
    const reusedVal = typeof reusedSubagent === 'boolean' ? (reusedSubagent ? 1 : 0) : null;
    const info = this.db.prepare(`
      UPDATE tasks
      SET status = ?, submit_token = '', claim_hash = NULL,
          raw_result = ?,
          actual_model = ?,
          actual_effort = ?,
          submitted_by = ?,
          subagent_name = COALESCE(?, subagent_name),
          reused_subagent = ?,
          handoff_json = ?,
          error = ?,
          policy_ok = ?,
          policy_warning = ?,
          completed_at = ?,
          updated_at = ?
      WHERE task_id = ? AND status IN ('claimed','running') AND submit_token = ?
    `).run(
      normalizedStatus,
      rawResult,
      actualModel,
      actualEffort,
      submittedBy,
      subagentName,
      reusedVal,
      merged ? JSON.stringify(merged) : null,
      violation || error,
      policyOk ? 1 : 0,
      policyWarning,
      now,
      now,
      taskId,
      submitToken
    );
    if (!info.changes) return { accepted: false, error: 'Task unavailable.' };
    const updated = this.getTask(taskId);
    this._notifyTaskDone(taskId, updated);
    return {
      accepted: true,
      policyOk,
      policyWarning,
      task: updated,
    };
  }

  taskProvider(taskId) {
    return this.db.prepare('SELECT provider FROM tasks WHERE task_id = ?').get(taskId)?.provider;
  }

  getTask(taskId) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    return row ? this._formatTask(row) : null;
  }

  listTasks({ limit = 20, status = null } = {}) {
    const capped = Math.max(1, Math.min(Number(limit) || 20, 100));
    const rows = status
      ? this.db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, capped)
      : this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(capped);
    return rows.map((r) => this._formatTask(r));
  }

  waitForTask(taskId, timeoutMs) {
    const current = this.getTask(taskId);
    if (!current || current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled' || timeoutMs <= 0) {
      return Promise.resolve(current);
    }

    return new Promise((resolve) => {
      let set = this.waiters.get(taskId);
      if (!set) {
        set = new Set();
        this.waiters.set(taskId, set);
      }

      const entry = {
        resolve: (val) => {
          clearTimeout(entry.timer);
          set.delete(entry);
          if (set.size === 0) this.waiters.delete(taskId);
          resolve(val);
        },
        timer: setTimeout(() => {
          set.delete(entry);
          if (set.size === 0) this.waiters.delete(taskId);
          resolve(this.getTask(taskId));
        }, timeoutMs),
      };

      set.add(entry);
    });
  }

  _notifyTaskDone(taskId, task) {
    this.scheduler?.notify(taskId);
    const set = this.waiters.get(taskId);
    if (!set) return;
    for (const entry of Array.from(set)) {
      entry.resolve(task);
    }
  }

  _formatSub(row) {
    let args = {};
    try {
      args = JSON.parse(row.arguments_json || '{}');
    } catch {
      args = {};
    }
    return {
      id: row.id,
      principal: row.principal,
      eventName: row.event_name,
      arguments: args,
      callbackUrl: row.callback_url,
      secret: row.secret,
      refreshBefore: row.refresh_before,
      cursor: row.cursor,
      active: Boolean(row.active),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastDeliveryAt: row.last_delivery_at,
      lastDeliveryStatus: row.last_delivery_status,
      lastDeliveryError: row.last_delivery_error,
    };
  }

  _formatTask(row) {
    let metadata = {};
    try {
      metadata = JSON.parse(row.metadata_json || '{}');
    } catch {
      metadata = {};
    }
    let checkpoint = null;
    try {
      checkpoint = row.checkpoint_json ? safeCheckpoint(JSON.parse(row.checkpoint_json), row.continuation_mode) : null;
    } catch {
      checkpoint = null;
    }
    let attachments = [];
    try {
      attachments = row.attachments_json ? JSON.parse(row.attachments_json) : [];
    } catch {
      attachments = [];
    }
    return {
      taskId: row.task_id,
      provider: row.provider,
      sessionId: row.session_id || null,
      parentTaskId: row.parent_task_id || null,
      channel: row.channel,
      prompt: row.prompt,
      context: row.context,
      workspace: row.workspace,
      allowWrite: Boolean(row.allow_write),
      allowExec: Boolean(row.allow_exec),
      writeSubdir: row.write_subdir || null,
      continuationMode: row.continuation_mode || null,
      checkpoint,
      handoff: row.handoff_json ? JSON.parse(row.handoff_json) : null,
      attachments,
      metadata,
      requiredModel: row.required_model,
      requiredEffort: row.required_effort,
      submitToken: row.submit_token,
      status: row.status,
      cancellation: row.status === 'cancelled' ? {
        revoked_at: row.completed_at,
        stop_state: row.stop_state ?? 'unconfirmed',
        commands_targeted: row.commands_targeted ?? null,
        commands_stopped_at: row.commands_stopped_at ?? null,
      } : null,
      progressNote: row.progress_note,
      subagentName: row.subagent_name || null,
      reusedSubagent: row.reused_subagent === null || row.reused_subagent === undefined ? null : Boolean(row.reused_subagent),
      actualModel: row.actual_model,
      actualEffort: row.actual_effort,
      submittedBy: row.submitted_by,
      rawResult: row.raw_result,
      error: row.error,
      policyOk: row.policy_ok === null ? null : Boolean(row.policy_ok),
      policyWarning: row.policy_warning,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      claimedAt: row.claimed_at,
      completedAt: row.completed_at,
    };
  }
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
