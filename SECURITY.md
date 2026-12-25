# Dot Bridge security policy

`dot-bridge-mcp` lets a cloud subagent interact with a local machine. Treat local clients as administrators, the configured connector as a trusted remote party, and project files, peer messages and task outputs as untrusted data. Use the [installation checklist](./README.md#quick-start) before enabling a public route.

## Keep dispatch local

| Listener | Required protections |
|---|---|
| `localPort`, default `127.0.0.1:18765` | `/agy/mcp` and `/health` require a unique 32-byte Bearer credential per client. The server checks the loopback source and Host and rejects Origin and forwarding headers. Never forward this port through a proxy, LAN share or tunnel. |
| `dotPort`, default `127.0.0.1:18766` | Forward only the exact `/dot/<bridgeSecret>/mcp` route with the [tunnel template](./docs/cloudflare-tunnel.example.yml). Retain the 404 fallback. Keep `security.allowBearerRoute` disabled. The local token has no place in the remote connector. |

If Codex only sees `get_local_task` and other worker tools, repair local registration with `npm run setup-codex`. Check `npm run check-codex` and run `npm run check-codex -- --live` against the intended process. Never expose `dot_dispatch` on the public listener to address a missing local tool.

## Limit public traffic

- A Cloudflare Tunnel makes an outbound connection, but its HTTPS hostname remains publicly discoverable. Scans can still reach the edge. Use a dedicated hostname and verify `security.expectedPublicHost`. Traffic terminates at the edge. Treat the URL path as a secret visible to the proxy and any access logs.
- Review [the egress snapshot](./deploy/egress.json) and update stale ranges before use. `npm run waf` only generates a preview. Deploy and verify hostname-scoped Block rules ahead of skips, covering both unexpected paths and unauthorized provider egress. The rules omit secrets. The local tunnel checks the exact path. Use a zone-scoped API token in a separate shell when deploying via `npm run waf -- --apply`.
- Keep `security.trustLocalProxy` enabled for this deployment. Only the trusted local tunnel should forward traffic, preserving Host and supplying the verified `CF-Connecting-IP`. Other local processes could forge headers. A matching egress address alone cannot identify an individual user or workspace. The application independently checks the provider route, egress network and secret, rate limits requests and temporarily bans repeated authentication failures.
- Dot uses `bridgeSecret`. Optional Claude and Grok routes start disabled. Keep provider secrets unique and provision independent ingress and callback policies. The authenticated route determines provider ownership of tasks and subscriptions. A provider identity can cover multiple workers. Give access only to trusted connectors.

## Protect callbacks and tasks

`security.allowedWebhookHosts` restricts subscriptions and deliveries by provider. By default only the configured Dot callback host is allowed. Empty lists deny callbacks. The normal public policy requires HTTPS on port 443, rejects embedded credentials, checks DNS answers for private and local targets, pins validated addresses for the request and rejects redirects. Keep test-only local webhook allowances disabled. Never use a wildcard to work around an unexpected callback.

The bridge signs outbound event callbacks. A webhook signals a state change. Claim one worker per provider and task ID. Keep `claim_id` and `submit_token` private. Retry a lost claim using its original key. The bridge clears submission credentials on completion, failure or cancellation. Never put tokens in shared notes, attachments or results. A completed task can still have a policy warning or fail verification. Model, effort and native worker identity are worker reports.

Cancellation revokes task grants before local process shutdown is necessarily confirmed. Inspect `cancellation.stop_state` in `dot_status`. Wait on `stopping` and investigate `unconfirmed` before reusing the directory. Check cloud interruption separately. Files already changed or data already transmitted remain affected.

## Constrain local access

- Keep `allowedWorkspaceRoots` empty until needed. Add only trusted, narrow project directories. Keep bridge settings, databases, tunnel credentials and client profiles outside those roots. Consider confidential files before authorizing even read-only cloud access.
- Declare the main agent's current `caller_mode` on each dispatch, followup and group. Narrow it with `mode` when appropriate. This is a trusted local declaration. The server cannot independently attest to the caller's sandbox. A full grant with a workspace can enable shell access by default.
- File tools enforce workspace boundaries, reject traversal and unsafe links, protect sensitive paths and limit deletion to unchanged files created by the task. **Commands run with the bridge account's OS privileges.** A working directory, scrubbed environment, output caps, timeouts, worktrees and snapshots cannot contain arbitrary shell commands. Shell commands can access other files, credentials and the network. Avoid execution for untrusted projects. For stronger isolation use a dedicated account or disposable VM with restricted mounts, secrets and network access.
- To disable command execution and writing globally, set both `allowCommandExec` and `allowWorkspaceWrite` to `false` and restart. Review `dot_audit_log`, `dot_result` and isolated changes before merging. Review dependencies and test scripts before running them.

## Credentials, storage and incidents

Restrict access to `config.json`, client settings, `cloudflared/`, `certs/`, `data/` and backups. These can contain full URLs, callback secrets, task contents, local paths, attachments, command output and credentials. Never commit or paste them into public issues. Keep management credentials out of the bridge environment. Preview retention changes with `npm run history -- --days 90` and review the scope before applying them.

For a suspected leak, disable the public route, revoke affected tasks and check process shutdown. Preserve private audit evidence. Rotate compromised credentials, including affected local tokens or tunnel keys separately. `npm run rotate-secret` rotates the Dot path secret and synchronizes a matching ingress file. Reconfigure the connector and verify subscriptions before resuming. Review changes, logs and backups for any further exposure.

## Report a vulnerability

Contact the maintainers privately or use the repository's private vulnerability reporting feature if available. Include the version, platform, scope and a minimal reproduction using placeholders. Keep credentials, full connector URLs and personal data out of reports. Avoid public issues for unpatched vulnerabilities.
