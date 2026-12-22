# mcp-cloud-bridge

[English](./README.md) | **简体中文**

[![CI](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D22.22.1%20(Node%2024%20LTS)-brightgreen)](#运行要求)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](#核心特性)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

一个**零第三方依赖的双端口本地 MCP 桥接服务**，通过 **MCP Events（`2026-07-28`）** 将本地编程智能体连接到云端智能体。本地客户端可以派发任务、随时补充要求、检查改动并获取原样回传的结果。

---

## v1.2.1 升级与维护

- 使用 Node.js 22.22.1 或更高版本。升级后刷新本地与云端工具清单。旧启动脚本只保存 PID，请先核对进程路径、启动时间、端口和配置文件，再停旧实例。新版脚本会拒绝操作未核实的存活实例。
- 每次派发、续接和派发任务组时，本地主代理在顶层传入当前权限 `caller_mode`。无沙箱且完全访问时，带工作区的子任务默认获得 `full`，可读写并运行命令。只能在工作区写入时传 `write`，只读或无法确认时传 `readonly`。用户明确要求限制时用 `mode` 收窄。限制写入子目录时不会自动给命令权限。桥接器无法独立探测主代理沙箱，按本地声明和服务端限制执行。旧客户端可直接传等效的 `mode`。
- `allowedWorkspaceRoots` 为空时只接受不带工作区的任务。每个本地令牌均有管理权限，只交给可信客户端。命令使用服务账户的系统权限。
- 同一个任务只由一个工作者领取。首次调用 `get_local_task` 可附带新生成的私有随机 `claim_id`（16–128 位字母、数字、下划线或连字符）。网络重试沿用它，成功后可改用本任务的 `submit_token` 重读。重复通知交给原工作者。旧客户端首次可只传任务 ID，丢失响应且没有重试标识时须由本地端取消后重新派发。
- 已获名额但尚未领取的任务，在投递尝试结束后默认可领取 1800 秒。通过 `claim_deadline` 查看截止时间。仅在未领取时用 `bridge_redeliver` 重新投递并续期。暂停时不回收，恢复时重新计时，检查间隔最多 30 秒。过期取消任务并释放名额，已领取和正在执行的任务不受影响。`unclaimedTaskTimeoutSeconds` 可设 1–604800 秒，设 0 关闭。
- 文本编辑要求 UTF-8，任务创建的文件被其他操作改写后拒绝删除。旧历史没有文件版本凭据，不能据此删除。路径附件在派发后变更时，请确认新版再重新派发。长行用搜索结果的 `byteOffset` 配合 `start_byte` 定位，后续沿用 `nextStartLine` 与 `nextStartByte`。
- `npm run history -- --days 90` 只预览数据库占用和可清理记录数。备份后显式追加 `--apply` 才会删除到期历史、旧审计事件和过期订阅。仍活跃或近期使用的关联会话、分支、任务组、未清理副本均保留。不会自动清理数据库。IP 限流表与认证失败表各自默认最多记录 8192 个地址，可调整 `security.maxTrackedIps`。

## 为什么需要 `mcp-cloud-bridge`？

常规远程 MCP 只能被动等你在云端聊天框里手动提问；`mcp-cloud-bridge` 补齐了**本地控制面**与**签名 Webhook 主动唤醒面**，让本地主 Agent 可以像调用原生子代理一样，按最小权限把复杂任务派发给一家或多家云端智能体，在受控的本地项目目录里读代码、改文件、建虚拟环境跑测试，并把结果原样回传。

```mermaid
flowchart LR
    Local["本地 MCP 客户端"]
    subgraph LocalHost["本机回环边界 (仅绑定 127.0.0.1)"]
        P1["端口 18765 (/local/mcp)\n按客户端独立 Bearer 鉴权\n严禁暴露或穿透"]
        Core["mcp-cloud-bridge\nSQLite 状态 · 工作区工具 · 审计"]
        P2["端口 18766 (/<provider>/<secret>/mcp)\n出口 IP 白名单 + 厂商独立密钥"]
        CF["cloudflared / 反向代理"]
    end
    WAF["Cloudflare WAF\n按厂商出口 CIDR 边缘拦截"]
    Cloud["支持 MCP Events 的云端智能体"]

    Local <-->|"本机回环 HTTP + Bearer"| P1
    P1 <--> Core
    Core <--> P2
    P2 <--> CF
    CF <-->|"出站 HTTPS 隧道"| WAF
    WAF <-->|"MCP 工具 + 签名 Webhook"| Cloud
```

---

## 核心特性

- **零第三方依赖**：纯 Node.js（`>= 22.22.1`，内置 `node:sqlite`、原生 `fetch`、`node:crypto`）。
- **多提供方隔离**。通过 `providers.<name>` 分别配置路由、密钥、出口 IP 段与 Webhook 白名单，任务和订阅按提供方隔离。
- **子任务权限**由主代理按本轮实际权限传递。支持 `readonly`、`write`、`full` 三档。
- **两层会话续接**。默认先按已记录的 `subagent_name` 尝试复用原代理。原代理不可用时，新代理可以根据 SQLite 检查点接手。
- **软熔断与双端取消（`bridge_cancel`）**：原子标记取消、立即断权、强杀本机运行中的子进程树，并推送签名 `local_task.cancelled` 事件通知云端中断。
- **双向多模态传输**：派发/续接支持 `attachments` 直传图片、PDF、音频；云端也可按需调用 `workspace_read_media` / `workspace_write_media`（单媒体上限 10 MiB，HTTP 请求体上限 24 MiB）。
- **纵深安全防护**：
  - 双端口物理隔离 + 本地 `18765` 按客户端独立 Bearer 鉴权（拒绝浏览器 `Origin` 与代理头）
  - Cloudflare WAF 规则生成器（`npm run waf`）+ 应用层按厂商出口 CIDR 校验 + 404 隐身 + 失败封禁
  - 出站 Webhook 按厂商域名白名单（默认空数组失败关闭）、DNS 私网重绑定拦截、禁止 HTTP `3xx` 重定向跟随
  - 终态任务永久清空 `submit_token`，不可重领或覆盖
  - 路径穿越/符号链接逃逸/敏感文件/危险扩展名拦截 + 全量 SQLite 审计日志（`bridge_audit_log`）
- **跨平台**：支持 Windows（自动优先 PowerShell 7 `pwsh.exe`，无 BOM UTF-8，回退 PowerShell 5.1）、Linux 与 macOS（`/bin/sh`）。

---

## v1.2.0 任务组与自动验收

更新服务后，重新连接本地客户端并刷新云端 MCP 工具列表。确认本地有 `bridge_dispatch_group`，云端有 `shared_publish`、`shared_read`、`shared_list` 和 `send_message`。已有创建和取消订阅可以继续使用。

### 派发并跟踪任务组

下面是 `bridge_dispatch_group` 的参数示例。将路径换成允许访问的可信项目根目录。`build` 与 `audit` 可以并行，`review` 等两者都通过后读取共享记录。

```json
{
  "workspace": "/path/to/project",
  "max_parallel": 2,
  "tasks": [
    {
      "key": "build",
      "prompt": "实现缓存，调用 shared_publish 将接口约定发布到 cache/api，并运行指定检查。",
      "mode": "full",
      "isolation": "auto",
      "acceptance": {
        "required_files": ["src/cache.py"],
        "required_checks": ["python -B -m unittest discover -s tests"],
        "require_tests_pass": true,
        "max_repair_rounds": 2
      }
    },
    {"key": "audit", "prompt": "审查现有测试，用 shared_publish 把覆盖缺口发布到 cache/gaps。"},
    {"key": "review", "depends_on": ["build", "audit"], "prompt": "用 shared_read 读取 cache/api 和 cache/gaps，审查接口的边界情况。"}
  ]
}
```

- 每组 1–64 个成员，共用一个提供方，各有独立会话。每个成员都需要 `prompt` 和组内唯一的 `key`。`depends_on` 引用同组成员的键，未知键或循环依赖会拒绝整组。前置任务失败、取消、策略检查未通过或配置的验收未通过时，后续依赖任务会被取消。依赖只控制启动顺序，隔离副本之间不会自动同步文件。
- `maxConcurrentTasks` 默认每个提供方 6 个名额，`providers.<name>.maxConcurrentTasks` 可单独覆盖。组内 `max_parallel` 默认 64，两项范围均为 1–64。单任务与任务组共用名额。超出并发上限或写入范围重叠时，任务在 SQLite 排队。文件工具可用互不重叠的 `write_subdir`，允许执行命令的任务按整个工作区计算写入范围。
- 保存 `group_id`，用 `bridge_group_status` 查看 `tasks`、`queue_state` 和 `queue_reason`。`bridge_wait_any` / `bridge_wait_all` 接受 `group_id` 或 `task_ids`，默认等待 30 秒，最长 60 秒。下一轮可用 `exclude_task_ids` 排除已处理的任务。超时后检查 `pending_task_ids`。用 `bridge_result` 取单个成员原文，`bridge_group_cancel` 只取消未结束的成员。若已获名额但通知失败，该任务仍占用名额，检查订阅后用 `bridge_redeliver` 重投或取消任务。

### 组内共享

本地工具 `bridge_shared_publish`、`bridge_shared_read`、`bridge_shared_list` 和 `bridge_send_message` 都需要 `group_id`。云端工具去掉 `bridge_` 前缀，传本任务的 `task_id` 和 `submit_token`。发布时用 `key`、`content`，新建时省略 `expected_version`，更新时传当前版本。单版上限 16 KiB，可按 `version` 回读。消息传 `to`（同组成员键）和 `message`（最多 4 KiB）。相同作者的相同请求默认去重，更换 `idempotency_key` 可有意重发。同一发件人对同一成员最多发送 8 条，每名成员最多接收 16 条组内消息。排队成员领取任务时能读到消息。接收方按 `task_control` 确认，成员发来的文字仅作参考。禁止共享令牌、任务 ID 和凭据。

### 验收与返工

`bridge_dispatch`、`bridge_followup` 或组内成员可设置 `acceptance`。至少提供一项文件或命令。桥接检查工作区内的普通文件及本任务的命令审计。必跑命令需要执行权限，最后一次编辑后在工作区根目录逐条原样执行，按最近启动的同名命令判定。有命令时默认要求退出码为 0。显式设 `require_tests_pass: false` 仍需正常执行完毕。

先运行会生成 `required_files` 的检查，再运行依赖产物的检查。桥接在每条必跑命令启动时记录输入文件的路径、身份、大小、权限和修改时间等元数据摘要，在退出时记录声明产物的版本。提交时，两者都必须与当前工作区一致。改动源文件或产物后重跑受影响的检查。多个产物需要一起更新时，可用一条构建命令生成它们。交卷前请等所有命令结束，或显式停止不再需要的作业。即使未设置验收条件，仍有活动命令时也会收到 `waiting_for_commands`。强制续接违约会直接归档为失败。

输入扫描不跟随链接，跳过文件列表默认忽略的目录，以及 `.pytest_cache`、`.ruff_cache`、`.mypy_cache`。对这些目录中的具体文件，可按写入策略允许的范围用 `required_files` 明确指定。元数据校验无法证明外部依赖和链接目标未变。每次扫描限 10,000 个条目、64 层目录和 1 秒。扫描不完整时，检查无法通过，请缩小工作区或检查访问权限后重跑。

收到 `repair: true` 时，原代理在同一任务中修复、重跑检查并再次提交。主动重跑后台检查时更换作业幂等键。`max_repair_rounds` 默认 0，最多 10。等待运行中的命令结束不消耗返工次数。`bridge_acceptance_attempts(task_id)` 可查看各次提交原文和证据。分别检查 `status`、`policy_ok` 与 `verification_ok`。返工耗尽后可能已交卷但验收失败。未指定验收条件时不报告通过。

### 审查并合并副本

`isolation` 默认 `none`。`auto` 在有提交且可用的 Git 根目录创建独立工作树，其他情况使用文件快照，也可指定 `git` 或 `snapshot`。副本在派发入队时创建，包含允许复制的未提交改动，跳过敏感文件、链接、依赖及常见构建目录。每份最多扫描 10,000 个条目，合计 128 MiB，单文件 16 MiB。副本无法限制本机命令的系统权限。

1. 任务结束后用 `bridge_workspace_diff(task_id)` 对照原目录，检查 `files`、`conflicts`、截断提示及 `skipped`。一次最多审阅 500 个变更文件。
2. 只合并已授权且审阅过的改动。调用 `bridge_workspace_merge`，传 `task_id`、最新 `review_id` 及可选的 `paths`。删除原文件必须明确列出路径并设置 `allow_deletions: true`。版本变化后重新审阅。合并只更新原目录，不创建 Git 提交。
3. 在原目录运行集成测试，再取最新差异，用 `bridge_workspace_cleanup(task_id, review_id)` 清理副本。尚有未合并或跳过的文件时，先核查和保留所需内容，确定可以丢弃才设 `discard_changes: true`。

## 运行中指导、续接与工作区工具

| 能力 | 用法 | 限制 |
|---|---|---|
| 运行中调整任务 | 用 `bridge_steer` 修正方向，`bridge_message` 补充文字或媒体，`bridge_progress` 查看进度及确认记录。 | `bridge_pause` 暂停新的工作区操作和交卷。已启动的命令默认继续执行，设 `stop_running: true` 才会停止。`bridge_resume` 不会重启已停止的命令。 |
| 续接与分支 | `bridge_followup` 可选优先复用 `prefer_reuse`（默认）、强制复用 `require_reuse` 或新建代理 `fresh`。指定较早的父任务会创建独立会话和新代理。 | 强制复用要求代理上报原名并确认已复用。分支不支持强制复用。分支保留当前文件版本。检查点可携带 `handoff` 交接记录和父任务链最近五轮，媒体只保留元数据，必要时重新附加。 |
| 后台命令 | 用 `workspace_exec_start` 启动作业，重试时沿用相同参数和 `idempotency_key`。按 `job_id` 查询状态，分别读取标准输出和标准错误。 | 作业和重试记录仅在本次任务及当前桥接进程中有效。日志缓冲区有容量上限，标准输入使用管道，不支持交互式终端。 |
| 多文件审阅与编辑 | `workspace_read_files` 一次可读最多 16 段。用 `workspace_diff` 预览，再给 `workspace_apply_patch` 传入相同改动和每个文件的 `expected_sha256`。 | 符号及引用按文本匹配。诊断仅检查 JSON 语法和合并冲突标记。补丁会校验版本，写入失败时尝试回滚，进程崩溃时可能只写入部分文件。 |

更新[云端代理指令](./docs/cloud-agent-prompt.md)，让代理处理组内消息和返工要求。可选的 `local_task.control` 事件会提醒现有代理读取新指令。未订阅该事件时，代理仍可轮询 `get_task_control`。

控制操作可传 `idempotency_key` 对重试去重。旧工具列表缺少回执字段时，用 `get_local_task` 携带 `submit_token` 检查 `task_control` 和附件，处理完后发送进度消息。将 `note` 写成 `ACK 8 已理解`，其中 8 替换为本轮已处理的 `ack_through`。

查询进度时，把 `bridge_progress` 返回的 `next_id` 作为下次的 `after_id`，单次最长等待 30 秒。工作区暂停期间仍可查看和停止后台作业。

## 运行要求

- **Node.js `>= 22.22.1`**（推荐 Node.js 24 LTS）
- 可选：**`cloudflared`**（或任意 HTTPS 反向代理/隧道）用于将 `remotePort`（`18766`）暴露给云端智能体

---

## 快速开始

### 1. 克隆并运行测试

```bash
git clone https://github.com/qinyin233/mcp-cloud-bridge.git
cd mcp-cloud-bridge
npm test
```

### 2. 初始化配置与随机凭据

示例中的 `provider_a` 和 `provider_b` 仅用于演示。请替换 `allowedWebhookHosts` 与 `deploy/egress.json` 中对应 `egressKey` 的示例网段，或直接在提供方配置中填写 `egressCidrs`。

```bash
cp config.example.json config.json
# 编辑 config.json，填写专用域名、允许的工作区、实际出口网段和回调主机。
npm run setup-auth
```

`npm run setup-auth` 会自动为所有已配置提供方生成 32 字节随机密钥、为本地客户端生成独立 Bearer 令牌，并可自动写入指向 `http://127.0.0.1:18765/local/mcp` 的本地 MCP 客户端配置（不在终端打印明文密钥）。

### 3. 配置本地 MCP 客户端

将以下配置加入你的本地 AI 客户端（令牌取自 `config.json` 的 `localTokens`）：

```json
{
  "mcpServers": {
    "mcp-cloud-bridge": {
      "url": "http://127.0.0.1:18765/local/mcp",
      "headers": {
        "Authorization": "Bearer <你的64位十六进制本地令牌>"
      }
    }
  }
}
```

### 4. 通过 Cloudflare Tunnel 安全暴露 `18766` 端口

1. 复制 [docs/cloudflare-tunnel.example.yml](./docs/cloudflare-tunnel.example.yml) 为 `cloudflared/config.yml`，填写隧道 UUID、专用域名与精确路径 `^/<provider>/<secret>/mcp$` 转发到 `http://127.0.0.1:18766`（**严禁转发 `18765`**）。
2. 生成并发布 Cloudflare WAF 边缘白名单规则：

```bash
npm run waf
# 审阅 cloudflared/waf-rules.json 后，可按需通过 API 发布：
# CLOUDFLARE_ZONE_ID=... CLOUDFLARE_API_TOKEN=... npm run waf -- --apply
```

3. 启动服务：

- **前台直接运行**：`npm start`
- **Windows 后台启停**：`.\deploy\windows\start-local.ps1` / `status-local.ps1` / `stop-local.ps1`
- **Linux / macOS 后台启停**：`./deploy/unix/start-local.sh` / `status-local.sh` / `stop-local.sh`

### 5. 绑定云端智能体

在支持 MCP Events 的云端平台添加 `https://bridge.example.com/provider_a/<secret>/mcp` 形式的远程 MCP 地址，替换域名、提供方和密钥，再按 [docs/cloud-agent-prompt.md](./docs/cloud-agent-prompt.md) 订阅事件。自动唤醒需要云端支持 Webhook 订阅。

也可以将仓库自带的通用 Agent Skill 模板 [skills/cloud-subagent-bridge/SKILL.md](./skills/cloud-subagent-bridge/SKILL.md) 装入本地编程智能体，让它自动遵循最小权限分级与两层续接规范。

---

## 安全边界说明

完整威胁模型与纵深防护清单见 [SECURITY.md](./SECURITY.md)。日常使用请牢记：

1. **只暴露 `18766`**，绝不将 `18765` 暴露出本机回环；
2. 命令以桥接服务的本机账户权限运行。`write_subdir` 限制文件工具的写入范围，无法隔离 Shell 命令。仅为可信任务和工作区授予 `allow_exec`。
3. 如本机使用 TUN/Fake-IP 代理工具，请把隧道流量（`cloudflared` / `argotunnel.com`）设为直连；出站 Webhook DNS 校验兼容 `198.18.0.0/15` Fake-IP 段，同时严格拦截回环、内网、云元数据与 CGNAT 地址。

---

## 开源协议

[MIT](./LICENSE)
