import { workspaceReadFile, workspaceSearch } from './workspace.mjs';
import { patchFiles } from './workspace-patch.mjs';

const str = { type: 'string' };
const positive = { type: 'integer', minimum: 1 };
const obj = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const list = (items, maxItems = 16) => ({ type: 'array', minItems: 1, maxItems, items });
const readFiles = list(obj({
  rel_path: str, start_line: positive, end_line: positive,
  start_byte: { type: 'integer', minimum: 0, description: 'UTF-8 byte offset within start_line. Use nextStartByte with nextStartLine.' },
}, ['rel_path']));
const patch = list(
  obj(
    {
      rel_path: str,
      expected_sha256: { ...str, description: 'Use the exact sha256 from a recent read of this file.' },
      edits: list(obj({ old_text: str, new_text: str }, ['old_text', 'new_text']), 64),
    },
    ['rel_path', 'expected_sha256', 'edits'],
  ),
);
const search = { query: str, rel_dir: str, glob: str, max_matches: positive, cursor: str };

function tool(name, description, properties, required, write = false) {
  return {
    name,
    description,
    annotations: { readOnlyHint: !write, destructiveHint: write, idempotentHint: !write, openWorldHint: false },
    inputSchema: obj({ task_id: str, ...(write ? { submit_token: str } : {}), ...properties }, [
      'task_id',
      ...(write ? ['submit_token'] : []),
      ...required,
    ]),
  };
}

export const explorationTools = [
  tool(
    'workspace_read_files',
    'Read up to 16 file ranges in one round trip. Includes line numbers, SHA-256 versions, paging and per-file errors. The response budget is shared.',
    { files: readFiles },
    ['files'],
  ),
  tool(
    'workspace_tail',
    'Read the last lines of a UTF-8 log or source file with original line numbers (default 50).',
    { rel_path: str, lines: positive },
    ['rel_path'],
  ),
  tool(
    'workspace_symbols',
    'Find likely declarations by name substring in JS/TS, Python, Rust and Go. Lexical heuristic, not a language server. Omit query to enumerate. Resume with nextCursor.',
    search,
    [],
  ),
  tool(
    'workspace_references',
    'Find exact case-sensitive identifier occurrences including definitions, strings and comments. Lexical matches, not resolved references. Resume with nextCursor.',
    search,
    ['query'],
  ),
  tool(
    'workspace_diff',
    'Preview a proposed multi-file patch without writing. Supply each existing file once, with its sha256 and unique, non-overlapping old_text edits against the same snapshot. Returns bounded per-file diffs.',
    { files: patch },
    ['files'],
  ),
  tool(
    'workspace_apply_patch',
    'Apply a reviewed set of edits to 1–16 existing UTF-8 files using the same files array as workspace_diff. Requires expected_sha256 per file. All files prechecked. Rolls back on ordinary write failure.',
    { files: patch },
    ['files'],
    true,
  ),
  tool(
    'workspace_diagnostics',
    'Static checks only: JSON syntax and merge conflict markers. Incomplete reads are reported. No project commands or type checking.',
    { paths: list(str) },
    ['paths'],
  ),
];

export const explorationAccess = Object.freeze(
  Object.fromEntries(explorationTools.map((t) => [t.name, t.annotations.readOnlyHint ? 'read' : 'write'])),
);

function batch(files, { task, config, store, clientIp }) {
  if (!Array.isArray(files) || files.length < 1 || files.length > 16) throw new Error('Supply 1–16 files.');
  const limits = config.readOnlyLimits || {};
  const perFile = {
    ...config,
    readOnlyLimits: {
      ...limits,
      maxFileBytes: Math.max(1, Math.floor((limits.maxFileBytes || 262144) / files.length)),
      maxLinesPerRead: Math.max(1, Math.floor((limits.maxLinesPerRead || 1500) / files.length)),
    },
  };
  const deadline = Date.now() + 8000;
  const results = files.map((item) => {
    try {
      if (Date.now() > deadline) throw new Error('Batch time budget reached.');
      return workspaceReadFile(
        task.workspace,
        { relPath: item.rel_path, startLine: item.start_line, startByte: item.start_byte, endLine: item.end_line, deadline },
        perFile,
      );
    } catch (err) {
      if (/access denied|sensitive|restricted|escapes|relative to|outside/i.test(err.message)) {
        store.recordSecurityEvent({
          eventType: 'read_denied',
          clientIp,
          taskId: task.taskId,
          detail: 'Batch read rejected by workspace policy.',
        });
      }
      return {
        path: typeof item?.rel_path === 'string' ? item.rel_path.slice(0, 4096) : null,
        error: err.message.slice(0, 500),
      };
    }
  });
  return { files: results, truncated: results.some((r) => r.truncated || r.error) };
}

function diagnostics(paths, ctx) {
  if (!Array.isArray(paths) || paths.length > 16 || !paths.every((p) => typeof p === 'string'))
    throw new Error('Supply 1–16 paths.');
  const data = batch(
    paths.map((rel_path) => ({ rel_path })),
    ctx,
  );
  const files = data.files.map((file) => {
    if (file.error) return file;
    const checks = ['conflict-markers'];
    const problems = [];
    const lines = file.content.split('\n').map((line) => line.replace(/^\d+: /, ''));
    let count = 0;
    for (const [i, line] of lines.entries()) {
      if (/^(?:<{7}(?: |$)|={7}$|>{7}(?: |$))/.test(line)) {
        count++;
        if (problems.length < 20) problems.push({ line: i + 1, message: 'Possible unresolved merge marker.' });
      }
    }
    if (/\.json$/i.test(file.path) && !file.truncated) {
      checks.push('json-syntax');
      try {
        JSON.parse(lines.join('\n').replace(/^\uFEFF/, ''));
      } catch (err) {
        count++;
        const line = /line (\d+)/.exec(err.message)?.[1];
        problems.push({ line: line ? Number(line) : null, message: err.message.slice(0, 300) });
      }
    }
    return {
      path: file.path,
      sha256: file.sha256,
      checks,
      problems,
      count,
      truncated: file.truncated || problems.length < count,
    };
  });
  return {
    scope: 'JSON syntax and merge markers only. No type checking or execution.',
    files,
    complete: files.every((f) => !f.error && !f.truncated),
  };
}

function lookup(name, args, { task, config }) {
  const symbols = name === 'workspace_symbols';
  const q = args.query ?? '';
  if (typeof q !== 'string' || q.length > 256) throw new Error('Expected a short string query.');
  if (!symbols && !/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(q)) throw new Error('Supply one identifier.');
  const refs = symbols
    ? null
    : new RegExp('(?<![\\p{L}\\p{N}_$])' + q.replaceAll('$', '\\$') + '(?![\\p{L}\\p{N}_$])', 'u');
  const declaration =
    /^\s*(?:(?:export|default|public|private|static|async|pub|abstract|declare)\s+)*(class|interface|type|function|const|let|var|def|fn|struct|trait|enum|func|mod)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u;
  const result = workspaceSearch(
    task.workspace,
    {
      query: q || '*',
      relDir: args.rel_dir,
      glob: args.glob,
      maxMatches: args.max_matches,
      cursor: args.cursor,
      filterLine(line) {
        if (symbols) {
          const match = declaration.exec(line);
          if (match && match[2].toLowerCase().includes(q.toLowerCase()))
            return { name: match[2], kind: match[1], column: match[0].length - match[2].length + 1 };
        } else {
          const match = refs.exec(line);
          if (match) return { column: match.index + 1 };
        }
        return false;
      },
    },
    config,
  );
  return { ...result, mode: symbols ? 'lexical-declarations' : 'lexical-identifier-lines' };
}

// The RPC handler authorizes the provider, active task, workspace and write token.
export async function runExploration(name, args, ctx) {
  const { task, config } = ctx;
  switch (name) {
    case 'workspace_read_files':
      return batch(args.files, ctx);
    case 'workspace_tail':
      return workspaceReadFile(task.workspace, { relPath: args.rel_path, tailLines: args.lines ?? 50 }, config);
    case 'workspace_symbols':
    case 'workspace_references':
      return lookup(name, args, ctx);
    case 'workspace_diff':
    case 'workspace_apply_patch':
      return patchFiles(args, ctx, name === 'workspace_apply_patch');
    case 'workspace_diagnostics':
      return diagnostics(args.paths, ctx);
    default:
      throw new Error('Unknown exploration tool.');
  }
}
