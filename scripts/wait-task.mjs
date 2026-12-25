// Run as one background command in a host that reports command completion.
// Renew waits here, without returning progress snapshots to the calling model.
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { version } from '../src/protocol.mjs';
import { readSettings } from './settings.mjs';

const usage = `Usage: node scripts/wait-task.mjs <task_id> [task_id ...] [options]
       node scripts/wait-task.mjs --group <group_id> [options]
  --timeout <seconds>  Total deadline, 1..604800 (default 21600)
  --client <name>      Local credential name from config.json, never a token
  --help               Show this message
Waits silently for up to 64 tasks. Reads DOT_BRIDGE_CONFIG or the bridge's config.json.
Exit 0 completed, 1 failed/cancelled/check failed/blocked, 2 error, 3 deadline.
Stopping this watcher never cancels the tasks. Retrieve final outputs with dot_result.`;
const taskId = /^task_[0-9a-f]{32}$/;
const protocol = '2025-11-25'; // Ordinary tools/call works without the optional Tasks extension.
class WatchError extends Error {}
class Retry extends Error {}

function parseSelection() {
  const { values, positionals, tokens } = parseArgs({
    options: { help: { type: 'boolean' }, client: { type: 'string' }, group: { type: 'string' },
      timeout: { type: 'string', default: '21600' } },
    allowPositionals: true, tokens: true,
  });
  if (values.help) return;
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name);
  if (new Set(flags).size !== flags.length || !/^[1-9]\d*$/.test(values.timeout) || Number(values.timeout) > 604800)
    throw new WatchError(usage);
  if (values.group !== undefined) {
    if (positionals.length || !/^group_[0-9a-f]{32}$/.test(values.group)) throw new WatchError(usage);
  } else if (!positionals.length || positionals.length > 64 || new Set(positionals).size !== positionals.length ||
             !positionals.every(id => taskId.test(id))) {
    throw new WatchError(usage);
  }
  const selection = values.group ? { group_id: values.group } : { task_ids: positionals };
  return { selection, client: values.client, timeout: Number(values.timeout) };
}

function connection(client) {
  // Read only the connection settings. Never provision missing credentials or load SQLite.
  const env = process.env;
  const path = env.DOT_BRIDGE_CONFIG || fileURLToPath(new URL('../config.json', import.meta.url));
  const config = JSON.parse(readSettings(path));
  const hostname = env.DOT_BRIDGE_HOST || (config.host ?? '127.0.0.1');
  const port = Number(env.DOT_BRIDGE_PORT || env.DOT_BRIDGE_LOCAL_PORT || (config.localPort ?? config.port ?? 18765));
  if (!['127.0.0.1', '::1'].includes(hostname) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new WatchError('Expected a valid loopback bridge address and local port.');
  const tokens = config.localTokens ?? {};
  const current = env.CODEX_THREAD_ID ? 'codex' : env.CLAUDECODE ? 'claude' : undefined;
  const key = client ?? (current && Object.hasOwn(tokens, current) ? current :
    Object.hasOwn(tokens, 'default') ? 'default' : Object.keys(tokens)[0]);
  const token = Object.hasOwn(tokens, key) && tokens[key];
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/i.test(token))
    throw new WatchError('No matching local credential. Check --client and the bridge configuration.');
  return {
    hostname, port, path: '/agy/mcp', method: 'POST', agent: false,
    headers: {
      Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': protocol,
    },
  };
}

// Only fixed diagnostics and allowlisted terminal fields may reach the host. Even local
// tool responses can contain untrusted worker messages, paths, and sensitive audit data.
const invalid = () => new WatchError('Invalid reply from the local bridge.');
async function rpc(endpoint, message, budget) {
  const signal = AbortSignal.timeout(Math.max(1, Math.ceil(budget)));
  const response = await new Promise((resolve, reject) => {
    // Direct numeric loopback connection. No redirects, DNS, proxies, or shared agents.
    const request = http.request({ ...endpoint, signal }, resolve);
    request.on('error', reject);
    request.end(JSON.stringify({ jsonrpc: '2.0', ...message }));
  });
  const status = response.statusCode;
  if (status !== (message.id ? 200 : 202)) {
    response.destroy();
    if (status === 408 || status === 429 || status >= 500) throw new Retry();
    if (status === 401 || status === 403) throw new WatchError('Local bridge authentication failed.');
    throw invalid();
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response) {
    total += chunk.length;
    if (total > 16 * 1024 * 1024) throw invalid();
    chunks.push(chunk);
  }
  if (!message.id) return;
  const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (reply?.jsonrpc !== '2.0' || reply.id !== message.id || !reply.result || reply.error) throw invalid();
  return reply.result;
}

function summarize(result, selection) {
  const data = JSON.parse(result?.content?.[0]?.text);
  if (result.isError) {
    if (data?.error === 'Too many pending waits.') throw new Retry();
    throw new WatchError('Wait refused. Check the task or group ID and bridge status.');
  }
  const { finished, pending_task_ids: pending, blocked_task_ids: blocked = [] } = data;
  if (!Array.isArray(finished) || !Array.isArray(pending) || !Array.isArray(blocked) ||
      data.all_done !== (pending.length === 0) || data.timed_out !== !data.all_done) throw invalid();
  const members = [...finished.map(t => t.task_id), ...pending];
  if (!members.length || members.length > 64 || new Set(members).size !== members.length ||
      !members.every(id => typeof id === 'string' && taskId.test(id)) ||
      blocked.length > pending.length || !blocked.every(id => pending.includes(id)) ||
      (selection.task_ids && (selection.task_ids.length !== members.length ||
        !members.every(id => selection.task_ids.includes(id))))) throw invalid();
  const tasks = finished.map(({ task_id, group_id, status, policy_ok, verification_ok }) => {
    if ((selection.group_id && group_id !== selection.group_id) ||
        !['completed', 'failed', 'cancelled'].includes(status) ||
        ![true, false, null].includes(policy_ok) || ![true, false, null].includes(verification_ok)) throw invalid();
    return { task_id, status, policy_ok, verification_ok };
  });
  if (blocked.length) return { code: 1, output: { event: 'blocked', blocked_task_ids: blocked, next: 'dot_status' } };
  if (!data.all_done) return;
  const passed = tasks.every(t => t.status === 'completed' && t.policy_ok === true && t.verification_ok !== false);
  return { code: passed ? 0 : 1, output: { event: 'finished', finished: tasks, next: 'dot_result' } };
}

async function watch({ selection, client, timeout }) {
  const deadline = performance.now() + timeout * 1000;
  const remaining = () => deadline - performance.now();
  const endpoint = connection(client);
  let ready = false, attempts = 0, id = 0;
  while (remaining() > 0) {
    try {
      if (!ready) {
        const hello = await rpc(endpoint, { id: ++id, method: 'initialize', params: {
          protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'dot-wait-task', version },
        } }, Math.min(5000, remaining()));
        if (hello.serverInfo?.name !== 'dot-bridge-local' || hello.protocolVersion !== protocol) throw invalid();
        await rpc(endpoint, { method: 'notifications/initialized' }, Math.min(5000, remaining()));
        ready = true;
      }
      if (remaining() <= 0) break;
      const wait_seconds = Math.min(45, remaining() / 1000);
      const result = await rpc(endpoint, { id: ++id, method: 'tools/call', params: {
        name: 'dot_wait_all', arguments: { ...selection, wait_seconds },
      } }, Math.min(55000, remaining()));
      const outcome = summarize(result, selection);
      if (outcome) return outcome;
      attempts = 0;
    } catch (error) {
      if (remaining() <= 0) break;
      if (!(error instanceof Retry) && !['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT',
        'ERR_STREAM_PREMATURE_CLOSE', 'ABORT_ERR'].includes(error.code)) throw error;
      if (++attempts > 8) throw new WatchError('The local bridge is unavailable. Check status before resuming the wait.');
      ready = false;
      await sleep(Math.min(250 * 2 ** (attempts - 1), 5000, remaining()));
    }
  }
  return { code: 3, output: { event: 'timeout', ...selection, next: selection.group_id ? 'dot_group_status' : 'dot_status' } };
}

try {
  const options = parseSelection();
  if (!options) console.log(usage);
  else {
    const { output, code } = await watch(options);
    console.log(JSON.stringify(output));
    process.exitCode = code;
  }
} catch (error) {
  console.error(error instanceof WatchError ? error.message :
    error.code?.startsWith('ERR_PARSE_ARGS') ? usage : 'Cannot read bridge settings or response. Check DOT_BRIDGE_CONFIG.');
  process.exitCode = 2;
}
