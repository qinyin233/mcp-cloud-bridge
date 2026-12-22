import { evaluateSubmission } from './acceptance.mjs';
import { appendEvent } from './control.mjs';
import { cancelTaskCommands } from './exec.mjs';

// Keep evidence and the final submission together. A rejected final submission
// (for example malformed handoff data) must not advance the attempt counter.
export async function submit({ store, config, args }) {
  if (args.status === 'completed' && (typeof args.raw_result !== 'string' || !args.raw_result.trim()))
    throw Error('raw_result must be a non-empty string when status="completed".');
  const task = store.getTask(args.task_id);
  let response;
  store.db.exec('SAVEPOINT submit_and_verify');
  try {
    const outcome = evaluateSubmission({ store, config, task, args });
    if (outcome.repair) {
      if (!outcome.replayed && !outcome.waiting_for_commands)
        appendEvent(store, task.taskId, 'repair', { round: outcome.repair_rounds, verification_ok: false });
      store.db.exec('RELEASE submit_and_verify');
      return outcome;
    }
    const res = store.submitTaskResult({
      handoff: args.handoff,
      taskId: args.task_id,
      submitToken: args.submit_token,
      status: args.status,
      rawResult: args.raw_result ?? null,
      actualModel: args.actual_model ?? null,
      actualEffort: args.actual_effort ?? null,
      submittedBy: args.submitted_by ?? null,
      subagentName: args.subagent_name ?? null,
      reusedSubagent: typeof args.reused_subagent === 'boolean' ? args.reused_subagent : null,
      error: args.error ?? null,
    });
    if (!res.accepted)
      throw Object.assign(Error(res.error), {
        details: {
          already_completed: Boolean(res.alreadyCompleted),
          already_cancelled: Boolean(res.alreadyCancelled),
        },
      });
    appendEvent(store, task.taskId, res.task.status, {
      policy_ok: res.policyOk,
      verification_ok: outcome.verification_ok ?? null,
    });
    response = {
      ...outcome,
      accepted: true,
      task_id: task.taskId,
      session_id: res.task.sessionId,
      status: res.task.status,
      subagent_name: res.task.subagentName,
      reused_subagent: res.task.reusedSubagent,
      policy_ok: res.policyOk,
      policy_warning: res.policyWarning,
      verification_ok: outcome.verification_ok ?? null,
    };
    store.db.exec('RELEASE submit_and_verify');
  } catch (e) {
    store.db.exec('ROLLBACK TO submit_and_verify; RELEASE submit_and_verify');
    throw e;
  }
  store.scheduler?.lock(task);
  try {
    await cancelTaskCommands(task.taskId);
  } finally {
    store.scheduler?.release(task.taskId);
  }
  return response;
}
