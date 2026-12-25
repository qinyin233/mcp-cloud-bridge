# Contributing to dot-bridge-mcp

Development takes place in [qinyin233/mcp-cloud-bridge](https://github.com/qinyin233/mcp-cloud-bridge). See the [README](./README.md) and [security policy](./SECURITY.md) before changing routing, permissions or execution.

## Run tests

Use Node.js 22.22.1 or later, npm and Git. On Windows install PowerShell 7. The project uses built-in SQLite and has no third-party npm dependencies. In a separate checkout run the following command.

```sh
npm test
```

Use temporary workspaces, synthetic credentials, disposable client profiles and local test callbacks. Never run setup against your everyday client profile for a test. Keep a developer checkout separate from a running service. No public tunnel or production task is needed for the test suite.

## Prepare a change

- Include a focused regression test for the behavior you change. Run the full suite and identify which of Windows, Linux and macOS you checked. Leave other platforms explicitly unverified until CI confirms them.
- Keep `dot_dispatch` and management tools on `/agy/mcp` only. Cover authentication failures, provider boundaries, invalid inputs and state transitions when changing security-sensitive behavior. Preserve the native Dot execution contract and report capability gaps for optional providers.
- Keep [English](./README.md) and [Chinese](./README.zh-CN.md) installation instructions aligned. Update the [local skill](./skills/dot-subagents/SKILL.md) and [Dot subscription prompt](./docs/cloud-agent-prompt.md) when changing tools or event handling.
- Inspect the complete diff and any artifacts for private URLs, credentials, machine-specific paths, logs, databases and configuration. Use reserved example hosts. Report security issues privately.
