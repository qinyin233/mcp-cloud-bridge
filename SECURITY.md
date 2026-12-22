# Security Policy

`mcp-cloud-bridge` bridges remote cloud AI agents to local developer workspaces. Because misconfigured local bridges can expose sensitive files or command execution to the public internet, security is built in layers by default.

## Defense-in-Depth Architecture

1. **Strict Dual-Port Isolation**:
   - `localPort` (`127.0.0.1:18765`): exposes `/local/mcp` and `/health` to local MCP clients only. Enforces per-client 32-byte `Authorization: Bearer <token>`, rejects non-loopback connections, rejects browser `Origin` headers (anti-CSRF / DNS rebinding), and rejects proxy forwarding headers. **Never expose or tunnel this port.**
   - `remotePort` (`127.0.0.1:18766`): exposes `/<provider>/<secret>/mcp` for remote cloud agents behind Cloudflare Tunnel (or a reverse proxy / native TLS).
2. **Edge + App-Layer Egress Filtering**:
   - `npm run waf` generates hostname-scoped Cloudflare WAF Block rules restricting each enabled provider path to that provider's published egress CIDR ranges (never embedding secrets in WAF expressions).
   - App-layer pre-auth enforces `Host` header validation (`expectedPublicHost`), `CF-Connecting-IP` egress matching per provider, 300 req/min rate limiting, stealth 404 responses, and automatic IP bans after repeated auth failures.
3. **Per-Provider Identity & Task Isolation**:
   - Every provider has an independent 256-bit credential, isolated egress CIDRs, isolated webhook allowlist, and strict SQLite task/subscription ownership (`provider` is derived strictly from the authenticated route, never from JSON-RPC payloads).
4. **Terminal-State Token Retirement**:
   - Task `submit_token`s (192-bit random) are write-once and atomically cleared on `completed`, `failed`, or `cancelled`. Terminal tasks cannot be re-claimed, modified, or overwritten.
5. **Outbound Webhook Allowlist, Anti-SSRF & Anti-Redirect**:
   - Each provider defines `allowedWebhookHosts` (default `[]`, fail-closed).
   - Callback URLs must use HTTPS on port 443 with no embedded credentials.
   - Pre-request DNS resolution blocks loopback, RFC 1918 LAN, link-local metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), and IPv4-mapped IPv6 addresses.
   - Both request paths connect only to the validated addresses, preserve TLS name verification and reject redirects. Per-attempt timeouts cover DNS, connection and response handling. Challenge bodies are capped at 64 KiB. Error bodies are discarded.
6. **Workspace Read/Write & Command Execution Guardrails**:
   - Only the authenticated local main agent declares its current `caller_mode`. A workspace task inherits this grant by default, bounded by server policy. The declaration is a local trust decision and does not attest an OS sandbox. Cloud workers have no grant-setting endpoint.
   - Workspaces must reside within `allowedWorkspaceRoots`. An empty list disables workspace access. All local clients are trusted administrators.
   - Symlink / junction escape checks, `..` traversal prevention, protected directory blocks (`.git`, `.github`, `.vscode`, `.agents`, `.claude`, `.codex`, `.cursor`, `.gemini`, `node_modules`), secret file blocks (`.env`, `*.pem`, `*.key`, `id_rsa`, `auth.json`, etc.), and dangerous binary/script extension blocks.
   - Pre-existing user files cannot be deleted remotely (`workspace_delete_file` only deletes files created during the current task).
   - `workspace_run_command` is opt-in per task (`allow_exec: true`), scrubs sensitive environment variables, blocks catastrophic/credential-theft patterns, enforces timeouts and output caps, and supports live process-tree termination via `bridge_cancel`.
   - Every file write, executed command, and denied security event is logged in SQLite (`bridge_audit_log`).

## Important Trust Boundary (`mode: "full"` / `allow_exec`)

> **Warning**: `workspace_run_command` runs under your local OS user account with application-layer guardrails rather than an OS kernel/container sandbox.
>
> - **Trusted workspaces only**: Enable `mode: "full"` (`allow_exec: true`) only on repositories you trust.
> - **Untrusted third-party repositories**: Always use `mode: "readonly"` to prevent indirect prompt injection from malicious code or READMEs triggering shell commands.
> - **Global kill switches**: Set `"allowCommandExec": false` or `"allowWorkspaceWrite": false` in `config.json` to disable execution or writing globally.
> - **Keep secrets out of git**: Never commit `config.json`, `cloudflared/`, `certs/`, or `data/`.

## Reporting a Vulnerability

Please do not open a public issue for security vulnerabilities. Report them privately via GitHub Security Advisories or contact the repository maintainers directly with reproduction details.
