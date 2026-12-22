# Contributing to `mcp-cloud-bridge`

Contributions are welcome!

## Development Setup

Requirements:
- Node.js `>= 22.22.1` (Node 24 LTS recommended; uses built-in `node:sqlite` with zero third-party npm dependencies).

Run the full test suite:

```bash
npm test
```

## Guidelines

1. **Keep zero runtime dependencies**: Do not add third-party packages to `dependencies` unless strictly necessary and discussed first.
2. **Preserve vendor neutrality**: Avoid hardcoding specific cloud providers, model names, or local IDE client assumptions into core routing or protocol logic. Provider-specific defaults belong in configuration (`config.example.json`, `deploy/egress.json`, and documentation).
3. **Maintain cross-platform compatibility**: Changes and tests must pass on both Linux/macOS and Windows (verified by GitHub Actions CI).
4. **Never compromise fail-closed security defaults**: Any change touching authentication, routing, webhooks, workspace paths, or command execution must include regression tests in `test/security.test.mjs` or the corresponding focused suite (deployment, history, isolation, exploration, groups, acceptance or jobs). Run `npm test` for the full matrix.
