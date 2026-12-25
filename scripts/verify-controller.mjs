import http from 'node:http';
import { localVersions, version } from '../src/protocol.mjs';

// Use the computed local listener, never a URL copied from a client's config.
// Keep credentials off proxy connections, redirects and diagnostic output.
export async function verifyController(url, token) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.pathname !== '/agy/mcp' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw Error('Expected the local Dot Bridge controller URL.');
  const protocol = localVersions[0];
  async function rpc(method, params, id) {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(endpoint, {
        agent: false, method: 'POST', signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': protocol,
        },
      }, resolve);
      req.on('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    }).catch(() => { throw Error('Cannot reach ' + url + '. Start the bridge and check the local port.'); });
    if (response.statusCode !== (id ? 200 : 202)) {
      response.destroy();
      if (response.statusCode === 401) throw Error('Local authentication failed. Check DOT_BRIDGE_CONFIG and restart the bridge.');
      throw Error('Unexpected HTTP status ' + response.statusCode + ' at the local MCP endpoint.');
    }
    let body = '';
    response.setEncoding('utf8');
    for await (const chunk of response) {
      body += chunk;
      if (body.length > 4 * 1024 * 1024) throw Error('Unexpectedly large MCP response.');
    }
    if (!id) return;
    try {
      const reply = JSON.parse(body);
      if (reply.id === id && reply.jsonrpc === '2.0' && reply.result) return reply.result;
    } catch { /* Do not print response data. */ }
    throw Error('Invalid local MCP response to ' + method);
  }
  const hello = await rpc('initialize', {
    protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'dot-bridge-check', version },
  }, 1);
  if (hello.serverInfo?.name !== 'dot-bridge-local') throw Error('Expected dot-bridge-local. Check the local port.');
  await rpc('notifications/initialized', {});
  const { tools } = await rpc('tools/list', {}, 2);
  const names = new Set(tools?.map(tool => tool.name));
  if (!names.has('dot_dispatch') || !names.has('dot_subscriptions') || names.has('get_local_task'))
    throw Error('Unexpected tool list. The local dispatcher must expose dot_dispatch and dot_subscriptions.');
  console.log('dot-bridge-local OK: dot_dispatch and dot_subscriptions available. No task created.');
}
