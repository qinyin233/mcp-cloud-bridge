// Only explicit, local maintenance can purge history. Retain whole connected
// sessions, branches and groups whenever any member is still needed.
export function manageHistory(db, { days = 90, apply = false } = {}) {
  if (!Number.isInteger(days) || days < 1 || days > 36500 || typeof apply !== 'boolean') {
    throw Error('Retention days must be an integer from 1 to 36500.');
  }
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const count = (sql,...args) => db.prepare(sql).get(...args).n;
  const old = "updated_at < ? AND (active=0 OR (refresh_before IS NOT NULL AND refresh_before < ?))";
  const selected = 'task_id IN (SELECT id FROM prune_tasks)';
  const groups = 'group_id IN (SELECT id FROM prune_groups)';
  db.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    db.exec('CREATE TEMP TABLE prune_tasks(id TEXT PRIMARY KEY); CREATE TEMP TABLE prune_groups(id TEXT PRIMARY KEY)');
    db.prepare(`INSERT INTO prune_tasks SELECT task_id FROM tasks
      WHERE status IN ('completed','failed','cancelled') AND updated_at < ? AND completed_at < ?
      AND NOT EXISTS (SELECT 1 FROM task_isolation i WHERE i.task_id=tasks.task_id AND i.state<>'cleaned')`).run(cutoff,cutoff);
    const exclude = db.prepare(`DELETE FROM prune_tasks WHERE id IN (
      SELECT task_id FROM tasks WHERE session_id IN (SELECT session_id FROM tasks WHERE NOT (${selected}))
      UNION SELECT parent_task_id FROM tasks WHERE parent_task_id IS NOT NULL AND NOT (${selected})
      UNION SELECT task_id FROM tasks WHERE parent_task_id IS NOT NULL AND parent_task_id NOT IN (SELECT id FROM prune_tasks)
      UNION SELECT task_id FROM task_group_members WHERE group_id IN (
        SELECT group_id FROM task_group_members WHERE NOT (${selected})))`);
    while (exclude.run().changes) { /* propagate retention across branches and groups */ }
    db.exec(`INSERT INTO prune_groups SELECT DISTINCT group_id FROM task_group_members WHERE ${selected}`);
    const report = {
      apply, days, cutoff,
      databaseBytes: count('SELECT page_count * page_size n FROM pragma_page_count(), pragma_page_size()'),
      eligibleTasks: count('SELECT COUNT(*) n FROM prune_tasks'),
      eligibleGroups: count('SELECT COUNT(*) n FROM prune_groups'),
      eligibleEvents: count('SELECT COUNT(*) n FROM security_events WHERE created_at < ?',cutoff),
      eligibleSubscriptions: count('SELECT COUNT(*) n FROM subscriptions WHERE '+old,cutoff,cutoff),
    };
    if (apply) {
      for (const table of ['group_messages','group_revisions','task_group_members','task_groups']) {
        // Sharing tables are created lazily on the first collaboration command.
        if (table.startsWith('group_') && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
        db.exec(`DELETE FROM ${table} WHERE ${groups}`);
      }
      for (const table of ['task_control_requests','task_timeline','isolation_merges','task_isolation',
        'workspace_writes','workspace_commands','deliveries','acceptance_attempts','task_acceptance','task_queue','tasks']) {
        db.exec(`DELETE FROM ${table} WHERE ${selected}`);
      }
      db.prepare('DELETE FROM security_events WHERE created_at < ?').run(cutoff);
      db.prepare('DELETE FROM subscriptions WHERE '+old).run(cutoff,cutoff);
      if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('History cleanup failed referential checks.');
    }
    db.exec('DROP TABLE temp.prune_tasks; DROP TABLE temp.prune_groups; COMMIT');
    return report;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
