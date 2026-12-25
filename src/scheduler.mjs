import path from 'node:path';
import { isPathInside } from './workspace.mjs';
import { parallelLimit } from './dispatch.mjs';
import { appendEvent, controlState } from './control.mjs';
import { acceptanceInfo } from './acceptance.mjs';

const terminal = (s) => ['completed', 'failed', 'cancelled'].includes(s);
const valid = (store, row) =>
  row.status === 'completed' &&
  Boolean(row.policy_ok) &&
  acceptanceInfo(store, row.task_id).verification_ok !== false;
const scope = (row) =>
  row.workspace && (row.allow_write || row.allow_exec)
    ? path.resolve(row.workspace, row.allow_exec ? '.' : row.write_subdir || '.')
    : null;
const activeQuery = `SELECT t.task_id,t.status,t.provider,t.workspace,t.allow_exec,t.allow_write,t.write_subdir,
  q.state,m.group_id,m.member_key,m.depends_json,g.max_parallel
  FROM tasks t LEFT JOIN task_queue q USING(task_id)
  LEFT JOIN task_group_members m USING(task_id) LEFT JOIN task_groups g USING(group_id)
  WHERE t.status IN ('queued','dispatched','claimed','running') ORDER BY t.rowid`;

export function dependencies(store, taskId) {
  const member = store.db
    .prepare('SELECT group_id,depends_json FROM task_group_members WHERE task_id=?')
    .get(taskId);
  if (!member) return [];
  const lookup = store.db.prepare(`SELECT m.member_key,t.task_id,t.status,t.policy_ok FROM task_group_members m
    JOIN tasks t USING(task_id) WHERE group_id=? AND member_key=?`);
  return JSON.parse(member.depends_json).map((key) => lookup.get(member.group_id, key));
}

export function groupTasks(store, groupId) {
  if (typeof groupId !== 'string' || !groupId) throw Error('group_id is required.');
  const rows = store.db
    .prepare('SELECT task_id FROM task_group_members WHERE group_id=? ORDER BY rowid')
    .all(groupId);
  if (!rows.length) throw Error('Group not found.');
  return rows.map((r) => store.getTask(r.task_id));
}

export function groupStatus(store, groupId, summarize) {
  const tasks = groupTasks(store, groupId).map((t) => summarize(t, store));
  const info = store.db.prepare('SELECT * FROM task_groups WHERE group_id=?').get(groupId);
  const settled = tasks.filter((t) => terminal(t.status));
  const passed = tasks.filter((t) => t.status === 'completed' && t.policy_ok && t.verification_ok !== false);
  const waiting = tasks.filter((t) => t.queue_state === 'waiting').length;
  const done = settled.length === tasks.length;
  return {
    ...info,
    status: info.cancelled_at
      ? 'cancelled'
      : !done
        ? 'running'
        : passed.length === tasks.length
          ? 'completed'
          : 'failed',
    done,
    total: tasks.length,
    finished: settled.length,
    passed: passed.length,
    waiting,
    active: tasks.length - settled.length - waiting,
    tasks,
  };
}

function capacity(config, provider) {
  return parallelLimit(config.providers?.[provider]?.maxConcurrentTasks ?? config.maxConcurrentTasks ?? 6);
}

export function createScheduler({ store, config, push, log }) {
  for (const provider of config.enabledProviders.keys()) capacity(config, provider);
  const inflight = new Map(),
    waiters = new Set(),
    closing = new Map();
  let stopped = false, expiryTimer;
  const ttl = config.unclaimedTaskTimeoutSeconds ?? 1800;
  if (!Number.isInteger(ttl) || ttl < 0 || ttl > 604800) {
    throw new Error('unclaimedTaskTimeoutSeconds must be an integer from 0 to 604800.');
  }
  const db = store.db;
  const listeners = new Set();
  const checkDelivery = db.prepare(`SELECT t.status,q.state,q.reason
    FROM tasks t JOIN task_queue q USING(task_id) WHERE t.task_id=?`);
  function blocked(id) {
    if (inflight.has(id)) return false;
    const row = checkDelivery.get(id);
    return row?.status === 'queued' && (row.reason === 'provider_disabled' || row.state === 'ready');
  }
  function notifyObservers(id) {
    // Group admission may invalidate several dependants within one transaction.
    // Observe committed state only and never let a broken client fail a submission.
    if (listeners.size) queueMicrotask(() => {
      if (stopped || db.isOpen === false) return;
      for (const fn of listeners) fn(id);
    });
  }
  const reason = db.prepare('UPDATE task_queue SET reason=? WHERE task_id=? AND reason IS NOT ?');
  const reserve = db.prepare(
    "UPDATE task_queue SET state='sending',reason=NULL WHERE task_id=? AND state='waiting'",
  );
  const ready = db.prepare("UPDATE task_queue SET state='ready', admitted_ms=? WHERE task_id=? AND state='sending'");
  const renew = id => db.prepare("UPDATE task_queue SET admitted_ms=? WHERE task_id=? AND state='ready'").run(Date.now(), id);
  const clearTimer = () => clearInterval(expiryTimer);

  function expireUnclaimed() {
    if (stopped || !ttl) return;
    const stale = db.prepare(`SELECT task_id FROM task_queue JOIN tasks USING(task_id)
      WHERE state='ready' AND admitted_ms<=? AND status IN ('queued','dispatched')`).all(Date.now()-ttl*1000);
    for (const {task_id:id} of stale) {
      if (inflight.has(id) || controlState(store,id).paused) continue;
      const reason = 'Task was not claimed within ' + ttl + ' seconds of delivery attempt.';
      const result = store.cancelTask(id, reason);
      if (result.ok) appendEvent(store,id,'cancelled',{reason});
    }
    if (stale.length) pump();
  }
  async function redeliver(task) {
    const id = task.taskId;
    if (inflight.has(id)) throw Error('Delivery already in progress.');
    const request = push(task).finally(() => {
      inflight.delete(id);
      if (db.isOpen !== false) renew(id);
      notifyObservers(id);
    });
    inflight.set(id,request);
    return request;
  }
  function notify(id) {
    notifyObservers(id);
    for (const w of [...waiters]) if (w.ids.has(id)) w.check();
  }
  // Every admission reserves a slot in the same synchronous transaction.
  // Network requests run only after commit. A failed delivery stays claimable
  // and can be retried explicitly without allocating another slot.
  function admit() {
    const admitted = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = db.prepare(activeQuery).all();
      const active = rows.filter((r) => r.state !== 'waiting').concat([...closing.values()]);
      const waiting = rows.filter((r) => r.state === 'waiting');
      const reject = new Set();
      // Dependencies can be declared in any order, including reverse chains.
      let changed;
      do {
        changed = false;
        for (const row of waiting) {
          if (reject.has(row.task_id) || !row.group_id) continue;
          const failed = dependencies(store, row.task_id).find((d) => terminal(d.status) && !valid(store, d));
          if (!failed) continue;
          const error = 'Dependency did not pass: ' + failed.member_key;
          store.cancelTask(row.task_id, error);
          appendEvent(store, row.task_id, 'cancelled', { reason: error });
          reject.add(row.task_id);
          changed = true;
        }
      } while (changed);
      for (const row of waiting) {
        const id = row.task_id;
        if (reject.has(id)) continue;
        const blocked = why(row, active);
        if (blocked) {
          if (reason.run(blocked, id, blocked).changes && blocked === 'provider_disabled') notifyObservers(id);
          continue;
        }
        if (reserve.run(id).changes) {
          active.push(row);
          admitted.push(id);
        }
      }
      db.exec('COMMIT');
      return admitted;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  function why(row, active) {
    if (!config.enabledProviders.has(row.provider)) return 'provider_disabled';
    if (controlState(store, row.task_id).paused) return 'paused';
    if (row.group_id) {
      const blocked = dependencies(store, row.task_id).filter((d) => !terminal(d.status));
      if (blocked.length) return 'depends_on:' + blocked.map((d) => d.member_key).join(',');
      if (active.filter((r) => r.group_id === row.group_id).length >= row.max_parallel) return 'group_capacity';
    }
    if (active.filter((r) => r.provider === row.provider).length >= capacity(config, row.provider))
      return 'provider_capacity';
    const root = scope(row);
    if (root) {
      const conflicting = active.find((a) => {
        const other = scope(a);
        return other && (isPathInside(root, other) || isPathInside(other, root));
      });
      if (conflicting) return 'write_conflict:' + conflicting.task_id;
    }
    return null;
  }

  function pump() {
    if (stopped) return new Map();
    const sends = new Map();
    for (const id of admit()) {
      const task = store.getTask(id);
      const request = push(task)
        .catch((e) => {
          log?.('Task delivery failed: ' + e.message);
          return {
            attempted: 1,
            succeeded: 0,
            deliveries: [],
            warning: 'Delivery failed. Check subscriptions and redeliver.',
          };
        })
        .finally(() => {
          inflight.delete(id);
          if (db.isOpen !== false) ready.run(Date.now(),id);
          notifyObservers(id);
        });
      inflight.set(id, request);
      sends.set(id, request);
    }
    return sends;
  }
  function start() {
    // A prior process cannot supply an exit confirmation after a restart.
    db.prepare("UPDATE tasks SET stop_state='unconfirmed' WHERE status='cancelled' AND stop_state='stopping'").run();
    // A crash may interrupt a send. Only retry an unclaimed task lacking a
    // confirmed delivery. Existing active workers keep their original slot.
    db.exec(`UPDATE task_queue SET state=CASE WHEN
      EXISTS (SELECT 1 FROM tasks t WHERE t.task_id=task_queue.task_id AND t.status='queued') AND
      NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.task_id=task_queue.task_id AND d.ok=1)
      THEN 'waiting' ELSE 'ready' END WHERE state='sending'`);
    // Old databases get a full grace period on the first upgraded start.
    db.prepare("UPDATE task_queue SET admitted_ms=? WHERE state='ready' AND admitted_ms IS NULL").run(Date.now());
    expireUnclaimed();
    pump();
    if (ttl && !expiryTimer) {
      expiryTimer = setInterval(() => {
        try { expireUnclaimed(); } catch (err) { log?.('Queue expiry: ' + err.message); }
      }, Math.min(30000, ttl * 1000));
      expiryTimer.unref();
    }
  }
  function lock(task) {
    closing.set(task.taskId, {
      provider: task.provider,
      task_id: task.taskId,
      workspace: task.workspace,
      allow_write: task.allowWrite,
      allow_exec: task.allowExec,
      write_subdir: task.writeSubdir,
      group_id: db.prepare('SELECT group_id FROM task_group_members WHERE task_id=?').get(task.taskId)?.group_id,
    });
  }
  function release(id) {
    closing.delete(id);
    pump();
  }
  function wait(args, all, summarize) {
    const {
      group_id: groupId,
      task_ids: requested,
      exclude_task_ids: exclude = [],
      wait_seconds: seconds = 30,
    } = args;
    if (Boolean(groupId) === Boolean(requested)) throw Error('Specify group_id or task_ids.');
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 60) throw Error('wait_seconds must be 0..60.');
    const ids = groupId ? groupTasks(store, groupId).map((t) => t.taskId) : requested;
    if (
      !Array.isArray(ids) ||
      ids.length > 64 ||
      !ids.length ||
      !Array.isArray(exclude) ||
      ids.some((id) => typeof id !== 'string' || !store.taskProvider(id)) ||
      exclude.some((id) => !ids.includes(id))
    )
      throw Error('Invalid task selection.');
    const selected = new Set(ids.filter((id) => !exclude.includes(id)));
    if (!selected.size) throw Error('No tasks selected.');
    if (waiters.size >= 128) throw Error('Too many pending waits.');
    return new Promise((resolve) => {
      let timer;
      const waiter = {
        ids: selected,
        check(timeout = false) {
          const tasks = [...selected].map((id) => store.getTask(id));
          const finished = tasks.filter((t) => terminal(t.status));
          const met = all ? finished.length === tasks.length : finished.length > 0;
          if (!met && !timeout) return;
          clearTimeout(timer);
          waiters.delete(waiter);
          const blockedIds = !met ? [...selected].filter(blocked) : [];
          resolve({
            timed_out: !met,
            ...(blockedIds.length ? { blocked_task_ids: blockedIds } : {}),
            all_done: finished.length === tasks.length,
            finished: finished.map((t) => summarize(t, store)),
            pending_task_ids: tasks.filter((t) => !terminal(t.status)).map((t) => t.taskId),
          });
        },
      };
      waiters.add(waiter);
      timer = setTimeout(() => waiter.check(true), seconds * 1000);
      waiter.check(seconds === 0);
    });
  }
  async function stop() {
    stopped = true;
    clearTimer();
    for (const w of [...waiters]) w.check(true);
    await Promise.allSettled(inflight.values());
  }
  return {
    start,
    stop,
    pump,
    wait,
    notify,
    blocked,
    observe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    lock,
    closingTasks: () => [...closing.values()],
    release,
    renew,
    redeliver,
    clearTimer,
    claimDeadline(ms) {
      return ttl && ms ? new Date(ms + ttl*1000).toISOString() : null;
    },
    canRedeliver(id) {
      return (
        !inflight.has(id) && !db.prepare("SELECT 1 FROM task_queue WHERE task_id=? AND state='waiting'").get(id)
      );
    },
    capacity: (provider) => capacity(config, provider),
  };
}
