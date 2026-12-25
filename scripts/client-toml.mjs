const canonical = 'dot-bridge';
const requiredTools = ['dot_dispatch', 'dot_subscriptions'];

// Keep the client's file intact. Support simple, explicitly named TOML tables only.
// Never infer the destination of a bearer header from a comment or a substring.
export function configureToml(text, name, field, url, bearer, register) {
  const fail = reason => { throw Error(name + ': ' + reason); };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split('\n');
  const tables = [];
  let current;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/"""|'''/.test(line)) fail('cannot safely edit multiline TOML');
    if (line.startsWith('[')) {
      current = null;
      const match = /^\[\s*(["']?)mcp_servers\1\s*\.\s*(["']?)([\w-]+)\2\s*(?:\.\s*(["']?)([\w-]+)\4\s*)?\]\s*(?:#.*)?$/.exec(line);
      if (match) {
        current = { id: match[3], child: match[5], rows: [] };
        tables.push(current);
      } else if (/^\[+\s*["']?mcp_servers\b/.test(line) && !/^\[\s*["']?mcp_servers["']?\s*\]\s*(?:#.*)?$/.test(line)) {
        fail('unsupported MCP table syntax');
      }
      continue;
    }
    if (current) current.rows.push({ line, index });
    else if (/^["']?(mcp_servers|dot-bridge)["']?\s*[.=]/.test(line)) fail('unsupported inline MCP settings');
  }

  const urlOf = line => /^(["']?)url\1\s*=\s*(["'])([^"']+)\2\s*(?:#.*)?$/.exec(line)?.[3];
  const targets = tables.filter(t => !t.child && (t.id === canonical ||
    (name === 'codex' && t.rows.some(r => urlOf(r.line) === url))));
  const header = field + ' = { Authorization = "' + bearer + '" }';
  if (!targets.length) {
    if (tables.some(t => t.id === canonical)) fail('incomplete server table');
    if (!register) fail('no active URL in server table');
    const separator = !text || text.endsWith('\n') ? '' : eol;
    return text + separator + '[mcp_servers.' + canonical + ']' + eol + 'url = "' + url + '"' + eol + header + eol;
  }
  if (targets.length !== 1) fail('ambiguous server tables, keep one local controller');
  const [{ id, rows }] = targets;
  if (tables.filter(t => t.id === id && !t.child).length !== 1) fail('duplicate server table');
  let anchor = -1, hasHeader = false;
  for (const { line, index } of rows) {
    const match = /^(["']?)([\w-]+)\1\s*=\s*(.*)$/.exec(line);
    if (!match) fail('ambiguous server setting');
    const [, , key, value] = match;
    if (key === 'url') {
      if (anchor !== -1 || urlOf(line) !== url)
        fail('expected one local URL ' + url + '. Rename a conflicting worker entry first.');
      anchor = index;
    }
    if (key === 'command' || key === 'args') fail('conflicting command transport');
    if (key === 'enabled' && !/^true\s*(?:#.*)?$/.test(value)) fail('local MCP server is disabled');
    if (key === 'enabled_tools' || key === 'disabled_tools') {
      if (!/^\[\s*(?:(["'][\w-]+["'])\s*,\s*)*(?:["'][\w-]+["'])?\s*\]\s*(?:#.*)?$/.test(value))
        fail('cannot verify ' + key + ' filter');
      const tools = value.split(']')[0].match(/[\w-]+/g) || [];
      const blocked = requiredTools.find(tool => tools.includes(tool) === (key === 'disabled_tools'));
      if (blocked) fail(key + ' blocks ' + blocked);
    }
    if (['http_headers', 'headers', 'bearer_token_env_var', 'env_http_headers'].includes(key)) {
      if (hasHeader || line !== header) fail('existing headers, refusing to overwrite');
      hasHeader = true;
    }
  }
  if (anchor === -1) fail('no active URL in server table, expected ' + url);
  for (const t of tables.filter(t => t.id === id && t.child)) {
    if (!['http_headers', 'headers', 'env_http_headers'].includes(t.child)) continue;
    if (hasHeader || t.child !== field || t.rows.length !== 1 || t.rows[0].line !== 'Authorization = "' + bearer + '"')
      fail('existing header table, refusing to overwrite');
    hasHeader = true;
  }
  if (hasHeader) return text;
  lines[anchor] = lines[anchor].replace(/\r?$/, '') + eol + header + (lines[anchor].endsWith('\r') ? '\r' : '');
  return lines.join('\n');
}
