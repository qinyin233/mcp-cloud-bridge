# mcp-cloud-bridge

[English](./README.md) | **简体中文**

[![CI](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml)
[![最新版本](https://img.shields.io/github/v/release/qinyin233/mcp-cloud-bridge)](https://github.com/qinyin233/mcp-cloud-bridge/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.22.1-brightgreen)](#快速开始)
[![License MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

从本地 MCP 客户端向云端智能体派发任务，取回回复原文、文件改动和测试结果。桥接服务在本机运行，使用 Node.js 内置的 SQLite，无第三方 npm 依赖。

[代理操作指南](#代理操作指南) · [快速开始](#快速开始) · [升级指南](#升级到-v122) · [权限设置](#主代理如何授权) · [任务组](#任务组与自动验收) · [工具速查](#工具速查) · [安全说明](./SECURITY.md)

**[v1.2.2](https://github.com/qinyin233/mcp-cloud-bridge/releases/tag/v1.2.2)** 支持按提供方和频道核对事件订阅，修复了旧令牌可能误领新任务的问题，并在取消任务后单独报告本机命令的停止状态。

## 代理操作指南

本地主代理负责派发、干预和验收。云端代理负责领取、执行和交卷。先确认任务是否仍在运行，再决定要不要派发新任务。每次派发或续接都要按主代理当前权限设置顶层 `caller_mode`。

| 当前情况 | 本地主代理的动作 | 云端代理的动作 |
|---|---|---|
| 新任务或一组有依赖的任务 | 单个用 `bridge_dispatch`，多个用 `bridge_dispatch_group`，保存任务和组 ID | 只启动已获调度且领取成功的任务。不同会话可并行 |
| 当前轮要改目标或补材料 | 改要求用 `bridge_steer`，追加文字或附件用 `bridge_message` | 原代理读取并确认指令，沿用本轮 ID 和令牌 |
| 临时停工或恢复 | `bridge_pause` 可选 `stop_running: true`，再用 `bridge_resume` | 暂停时保存进度并轮询。恢复后检查哪些命令需要重新启动 |
| 成员有成果或需要提醒同伴 | 共享成果用 `bridge_shared_publish`，定向提醒用 `bridge_send_message` | 发布记录不会唤醒同伴。定向消息只尝试唤醒已领取或运行中的成员，排队成员在领取时读消息 |
| 等待或验收 | 单任务用 `bridge_result`，任务组用 `bridge_wait_any` 或 `bridge_wait_all`，再逐个取结果 | 仍有命令时等候或停止。收到 `repair: true` 时由原代理在本轮修复、重测并重新提交 |
| 上一轮已结束，需要继续 | 用 `bridge_followup` 指定父任务或会话 | 按 `continuation` 复用或新建代理。即使复用，也换成本轮的新 ID、令牌和权限 |
| 确定终止 | 单个用 `bridge_cancel`，整组用 `bridge_group_cancel` | 只中断仍绑定到被取消任务的工作者。不能仅凭代理名称中断 |

### 三种事件如何配合

云端先用 `events/list` 查看事件，再按提供方逐个调用 `events/subscribe`，三种事件使用相同的 `channel` 过滤条件。省略频道表示接收所有频道，避免与单频道订阅重叠。按每条订阅返回的 `refreshBefore` 提前续订。

派发前用 `bridge_subscriptions` 检查目标 `provider` 和 `channel`，省略时使用默认提供方和无频道任务。查看 `coverage.events` 中每种事件的有效匹配数及 `coverage.guidance`，不要只看全局 `active_count`。旧版缺少 `coverage` 时，逐条核对 `subscriptions` 的 `principal`、`event_name`、`arguments.channel`、`active` 和 `refresh_before`。数量为零说明该事件无法通过当前订阅送达，多个匹配可能重复通知。

- **`local_task.created`** 唤醒新任务或新一轮。按提供方和 `task_id` 去重。首次领取前保存私有随机 `claim_id`，网络重试沿用原值。已领取的重复通知交给原代理。缺少创建订阅时，先恢复订阅，再查 `bridge_status`。只有已准入、投递已结束且尚未领取的任务可以用 `bridge_redeliver` 补投创建通知。
- **`local_task.control`** 提醒已有工作者读取指令。若早于创建通知到达，等领取时再读。即使没有该订阅或通知迟到，也要在阶段切换、写入前和交卷前调用 `get_task_control`。以返回的 `paused` 和有序消息为准，避免按通知到达顺序执行暂停或恢复。
- **`local_task.cancelled`** 提醒云端停止对应轮次。记住已终止的任务 ID，忽略随后到达的旧通知。等待调度时取消、依赖失败或未领取过期可能没有回调。本地以状态和结果为准，没有独立的完成事件。

**领取与重试**　首次传 `task_id` 和本轮私有 `claim_id`，重试沿用原键。已领取的活跃任务也可用本轮 `submit_token` 重读。不要同时传入两种凭据。旧客户端仍可只传任务 ID 首次领取。

测试运行中，主代理先要求暂停，再补交一份附件，最后恢复。即使最先收到恢复提醒，云端也只需唤醒原工作者。调用 `get_task_control(task_id, submit_token)`，按序处理顶层 `messages` 和附件。普通工具回复中的同类字段位于 `task_control` 下。处理完一页后，把该页非空的 `ack_through` 作为 `ack_control_id` 传给下一次轮询或 `update_task_progress`，有 `more` 就继续。不要用通知中的 `control_id` 或 `latest_id` 代替实际处理进度。主代理通过 `bridge_progress` 检查 `acknowledged`，仅投递成功无法证明指令已处理。

### 取消后何时能复用工作区？

`status: cancelled` 表示桥接器已在 `cancellation.revoked_at` 撤销工作者权限。此前启动的本机命令可能仍在退出。查看取消回执中的 `cancellation.stop_state`，或用 `bridge_status` 复查。整组取消时，逐个检查成员。

| `stop_state` | 下一步 |
|---|---|
| `no_commands` | 取消时没有运行中的登记命令。检查任务此前已修改的文件。 |
| `stopping` | 等待并复查。等待接口可能在刚撤权时就返回。 |
| `stopped` | 登记的命令均已关闭，终止进程树的请求成功。确认时间见 `commands_stopped_at`。 |
| `unconfirmed` | 复查状态，核实本机进程后再复用目录。后续收到确认时，状态仍可更新。 |

停止超过 5 秒或缺少确认记录时会显示 `unconfirmed`，包括无法核实的旧记录。`commands_targeted` 和旧字段 `killed_processes` 统计收到停止请求的命令数。云端代理是否已中断需要单独核实。

## 工作原理

```mermaid
flowchart LR
    Client["本地 MCP 客户端"] -->|"Bearer 认证 · 18765"| Bridge["本机桥接服务"]
    Bridge -->|"带签名的 HTTPS 事件"| Cloud["云端智能体"]
    Cloud -->|"通过 HTTPS 调用 MCP"| Edge["WAF"]
    Edge -->|"隧道"| Proxy["cloudflared"]
    Proxy -->|"提供方专属路径 · 18766"| Bridge
    Bridge <--> State["SQLite 和工作区工具"]
```

**先确认云端平台的能力。** 自动唤醒需要云端运行环境支持订阅 MCP Events（`2026-07-28`）并接收签名 HTTPS 回调。仅支持远程 MCP 工具调用的平台未必能自动唤醒。隧道由本机向外建立，远程 MCP 网址仍有公网入口。两个端口都应只监听回环地址，**绝不要转发本地控制端口 `18765`**。

## 快速开始

### 1. 下载并测试

使用 **Node.js 22.22.1 或更高版本**及 npm。完整测试还需要 Git，Windows 上另需 PowerShell 7（`pwsh`）。CI 在 Windows、Linux、macOS 上分别测试 Node.js 22.22.1 和 24。

下载 v1.2.2 [ZIP](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.2.2/mcp-cloud-bridge-1.2.2.zip) 或 [tar.gz](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.2.2/mcp-cloud-bridge-1.2.2.tar.gz)，计算文件摘要，与 [SHA256SUMS.txt](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.2.2/SHA256SUMS.txt) 中对应文件的值核对。

| 平台 | 计算 SHA-256 |
|---|---|
| Windows PowerShell | `Get-FileHash .\mcp-cloud-bridge-1.2.2.zip -Algorithm SHA256` |
| Linux | `sha256sum mcp-cloud-bridge-1.2.2.tar.gz` |
| macOS | `shasum -a 256 mcp-cloud-bridge-1.2.2.tar.gz` |

解压后进入项目目录，运行 `npm test`，无需安装依赖或编译。也可以用 Git 检出同一版本。

```sh
git clone --branch v1.2.2 https://github.com/qinyin233/mcp-cloud-bridge.git
cd mcp-cloud-bridge
npm test
```

### 2. 配置提供方和本地客户端

将 [config.example.json](./config.example.json) 复制为 `config.json`。示例地址只用于占位。保留密钥占位符，后续由脚本生成随机值。

| 配置项 | 填写内容 |
|---|---|
| `publicBaseUrl` 和 `security.expectedPublicHost` | 专用 HTTPS 地址和对应的主机名，例如 `https://bridge.example.com` 和 `bridge.example.com`。 |
| `providers.provider_a.egressCidrs` | 提供方公布的 MCP 请求出口 CIDR 数组。也可用 `egressKey` 引用 [deploy/egress.json](./deploy/egress.json) 中已核实的最新列表。 |
| `providers.provider_a.allowedWebhookHosts` | 提供方实际使用的回调主机名列表。空列表会阻止事件投递。 |
| `allowedWorkspaceRoots` | 首次测试保留 `[]`，仅允许无工作区任务。需要操作文件时再加入可信项目的绝对路径。 |

**先在本地客户端注册**名为 `mcp-cloud-bridge` 的 HTTP 服务，再运行鉴权脚本。使用 `mcpServers` 的客户端可将下方条目合并到现有配置。此时请省略认证头。

```json
{
  "mcpServers": {
    "mcp-cloud-bridge": {
      "url": "http://127.0.0.1:18765/local/mcp"
    }
  }
}
```

```sh
npm run setup-auth
npm run check-auth
```

[鉴权脚本](./scripts/setup-auth.mjs) 会生成提供方密钥，为识别到的匹配条目写入独立的 Bearer 认证头，并收紧配置文件权限。已有认证头与目标值冲突时，脚本会拒绝覆盖。首次安装若未匹配任何客户端，请手动配置 `Authorization: Bearer <localTokens.default 的值>`。本地令牌具有管理权限，只能保存在本机。

### 3. 只转发云端访问路径

1. 创建命名的 Cloudflare Tunnel，为专用主机名配置隧道路由。将 `cloudflared` 安装到 `PATH` 或项目的 `bin/`。配置访问限制期间保持隧道关闭。
2. 运行 `npm run waf` 生成预览，审阅 `cloudflared/waf-rules.json` 后将规则部署到对应区域。若通过 API 部署，设置 `CLOUDFLARE_ZONE_ID` 和仅授予对应区域 WAF 编辑权限的 `CLOUDFLARE_API_TOKEN`，再执行 `npm run waf -- --apply`。
3. 将[隧道模板](./docs/cloudflare-tunnel.example.yml) 复制为 `cloudflared/config.yml`。填写隧道 UUID、凭据文件路径和主机名。用每个已启用提供方的密钥配置精确路径，转发到 `http://127.0.0.1:18766`，保留最后的 404 规则。完整的远程 URL 包含密钥，请妥善保管。
4. 按系统选择一条命令启动桥接和隧道。下表假设隧道名为 `mcp-cloud-bridge`。

| 平台 | 同时启动两个服务 |
|---|---|
| Windows | `pwsh -File ./deploy/windows/start-local.ps1 -TunnelName mcp-cloud-bridge` |
| Linux 或 macOS | `TUNNEL_NAME=mcp-cloud-bridge sh deploy/unix/start-local.sh` |

`npm start` 只启动桥接服务。自行部署可信反向代理时，代理需要通过回环地址连接、保留配置中的主机名，并用已核实的客户端 IP 覆盖 `CF-Connecting-IP`。仅传递 `X-Forwarded-For` 会被拒绝。

### 4. 派发第一个任务

1. 将 `https://bridge.example.com/provider_a/<secret>/mcp` 换成自己的主机名和提供方密钥，添加到云端运行环境。按照[云端代理指令](./docs/cloud-agent-prompt.md)分别订阅 `local_task.created`、`local_task.cancelled` 和 `local_task.control`。不支持控制事件时启用轮询。
2. 重新连接本地客户端，用 `bridge_subscriptions` 按[事件指南](#三种事件如何配合)核对订阅。先确认目标提供方和频道能收到创建通知。
3. 用下面的参数调用 `bridge_dispatch`。示例假设主代理为只读权限，不附带工作区。

```json
{
  "caller_mode": "readonly",
  "prompt": "只回复 BRIDGE_OK。"
}
```

将返回的 `task_id` 和 `wait_seconds: 60` 传给 `bridge_result`。若仍在等待，可继续查询。成功时应看到 `status: completed`、`policy_ok: true`，且 `raw_result` 包含 `BRIDGE_OK`。本例没有设置验收条件，所以 `verification_ok` 为 `null`。投递失败时先用 `bridge_status` 查看原因，恢复订阅后仅对已准入且仍未领取的任务重投。

## 升级到 v1.2.2

1. 先完成正在执行的任务。停止旧实例前核对可执行文件、入口脚本、启动时间和端口。新版脚本需要实例记录才能停止存活进程。停服后备份 `config.json`、`data/`、自定义出口列表、证书和隧道配置。
2. 解压到新目录，迁移原配置和数据。使用外置数据库或保留了工作区副本时，一并确认其路径。对照[配置示例](./config.example.json)检查设置。保留原有提供方名称和密钥，以便继续匹配原路由和订阅。新示例中的名称仅用作占位。空的 `allowedWorkspaceRoots` 仅允许无工作区任务。
3. 运行 `npm run check-auth`，如有待处理项，审阅后再用 `npm run setup-auth` 应用。按原方式重启，刷新两端 MCP 工具列表，更新[主代理指令](./skills/cloud-subagent-bridge/SKILL.md)和[云端代理指令](./docs/cloud-agent-prompt.md)。
4. 用计划使用的提供方和频道调用 `bridge_subscriptions`，检查 `coverage.events`，确保每种事件恰好匹配一条订阅。保留有效订阅，补齐缺失项。确认工作者每次调用 `get_local_task` 只传一种凭据。
5. [派发测试任务](#4-派发第一个任务)并核对结果。没有停止回执的旧取消记录会显示 `unconfirmed`。

## 主代理如何授权

本地主代理每次调用 `bridge_dispatch`、`bridge_followup` 和 `bridge_dispatch_group` 时，都在顶层传入反映**当前实际权限**的 `caller_mode`。桥接服务会同时检查主代理声明和服务端配置，无法独立探测主代理的沙箱状态。

| 主代理的当前权限 | `caller_mode` | 子代理在获准工作区内的默认能力 |
|---|---|---|
| 只读或无法确认 | `readonly` | 读取文件 |
| 仅能在工作区内写入 | `write` | 读取和编辑文件 |
| 无沙箱且完全访问 | `full` | 按服务端配置读写文件并运行命令 |

用户明确要求限制权限时，用单任务或组内成员的 `mode` 收窄。指定 `write_subdir` 后不会自动授予命令权限。未传 `caller_mode` 且未显式授权时，新任务默认只读，续接任务沿用上次权限。旧客户端可以直接传入等效的 `mode`。

**命令以桥接服务账户的系统权限运行。** 工作树或快照能将编辑内容与原目录分开，无法把进程限制在副本内。只向可信代理和可信工作区开放命令执行权限。

## 任务组与自动验收

### 派发并跟踪任务组

下面的 `bridge_dispatch_group` 示例假设主代理有完全访问权限，项目为已获准的 Python 工作区。请替换项目路径和测试命令。只有 `build` 能执行命令，只读的 `audit` 可以同时审查现有测试。两者都通过后，`review` 再读取它们发布的记录。

```json
{
  "workspace": "/path/to/project",
  "caller_mode": "full",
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
    {"key": "audit", "mode": "readonly", "prompt": "审查现有测试，用 shared_publish 把覆盖缺口发布到 cache/gaps。"},
    {"key": "review", "mode": "readonly", "depends_on": ["build", "audit"], "prompt": "用 shared_read 读取 cache/api 和 cache/gaps，审查接口的边界情况。"}
  ]
}
```

- 每组 1–64 个成员，共用一个提供方，各有独立会话。每个成员都需要 `prompt` 和组内唯一的 `key`。`depends_on` 引用同组成员的键，未知键或循环依赖会拒绝整组。前置任务失败、取消、策略检查未通过或配置的验收未通过时，后续依赖任务会被取消。依赖只控制启动顺序，隔离副本之间不会自动同步文件。
- `maxConcurrentTasks` 默认每个提供方 6 个名额，`providers.<name>.maxConcurrentTasks` 可单独覆盖。组内 `max_parallel` 默认 64，两项范围均为 1–64。单任务与任务组共用名额。超出并发上限或写入范围重叠时，任务在 SQLite 排队。文件工具可用互不重叠的 `write_subdir`，允许执行命令的任务按整个工作区计算写入范围。
- 保存 `group_id`，用 `bridge_group_status` 查看 `tasks`、`queue_state` 和 `queue_reason`。`bridge_wait_any` / `bridge_wait_all` 接受 `group_id` 或 `task_ids`，默认等待 30 秒，最长 60 秒。下一轮可用 `exclude_task_ids` 排除已处理的任务。超时后检查 `pending_task_ids`。用 `bridge_result` 取单个成员原文，`bridge_group_cancel` 只取消未结束的成员。若已获名额但通知失败，该任务仍占用名额，检查订阅和领取状态。投递结束且仍未领取时可用 `bridge_redeliver` 重投，也可取消任务。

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

云端处理流程见[云端代理指令](./docs/cloud-agent-prompt.md)。请在写入或启动新命令前处理并确认 `steer`，交卷前处理并确认全部待办。

控制操作重试时沿用相同的 `idempotency_key` 和请求内容。旧客户端缺少 `ack_control_id` 时，先读取指令和附件，再用 `update_task_progress` 发送 `note`，格式为 `ACK 8 已理解`，其中 8 换为本次已处理的 `ack_through`。若还缺少 `get_task_control`，可用原 `claim_id` 或已获 `submit_token` 重读 `get_local_task`。两者都不能传时请刷新云端工具列表。

查询进度时，把 `bridge_progress` 返回的 `next_id` 作为下次的 `after_id`，单次最长等待 30 秒。工作区暂停期间仍可查看和停止后台作业。

## 多提供方配置

每个提供方使用独立路径、密钥、订阅和任务范围。名称须匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`。在 [config.example.json](./config.example.json) 中，`provider_a` 默认启用，`provider_b` 默认关闭。

1. 启用新提供方时，填写其 `allowedWebhookHosts` 和 `egressKey`，也可以用 `egressCidrs` 覆盖对应出口列表。保留一个已启用的 `defaultProvider`。派发时用 `provider` 切换。
2. 运行 `npm run setup-auth` 生成缺少的密钥，给新提供方添加独立的隧道路径。提供方或出口网段有变化时，重新生成、部署 WAF 规则并重启服务。
3. 轮换密钥时执行 `npm run rotate-secret -- --provider provider_a`，核对同步后的隧道路由，重启桥接和隧道，更新云端连接地址并重新订阅。

## 工具速查

| 操作 | 本地控制工具 |
|---|---|
| 派发、续接、取消 | `bridge_dispatch`、`bridge_followup`、`bridge_cancel` |
| 查订阅、查看任务、重投 | `bridge_subscriptions`、`bridge_list_tasks`、`bridge_status`、`bridge_redeliver` |
| 指导、补充材料、跟踪进度 | `bridge_steer`、`bridge_message`、`bridge_progress`、`bridge_pause`、`bridge_resume` |
| 管理任务组及等待结果 | `bridge_dispatch_group`、`bridge_group_status`、`bridge_group_cancel`、`bridge_wait_any`、`bridge_wait_all` |
| 组内协作 | `bridge_shared_publish`、`bridge_shared_read`、`bridge_shared_list`、`bridge_send_message` |
| 查看结果及审计 | `bridge_result`、`bridge_acceptance_attempts`、`bridge_audit_log` |
| 审阅、合并、清理副本 | `bridge_workspace_diff`、`bridge_workspace_merge`、`bridge_workspace_cleanup` |

云端代理用 `get_local_task` 领取任务，运行中用 `get_task_control` 读取指令、用 `update_task_progress` 上报进度，最后用 `submit_task_result` 交卷。文件和命令工具按本次授权使用。参见[完整工具列表](./README.md#mcp-tool-reference)。

## 任务领取和维护

- 同一个任务只由一个工作者领取。首次调用 `get_local_task` 时应携带新生成的私有随机 `claim_id`（16–128 位字母、数字、下划线或连字符）。网络重试沿用它，成功后可改用本任务的 `submit_token` 重读。重复通知交给原工作者。旧客户端首次可只传任务 ID，丢失响应且没有重试标识时须由本地端取消后重新派发。
- 已获名额但尚未领取的任务，在投递尝试结束后默认可领取 1800 秒。通过 `claim_deadline` 查看截止时间。仅在未领取时用 `bridge_redeliver` 重新投递并续期。暂停时不回收，恢复时重新计时，检查间隔最多 30 秒。过期取消任务并释放名额，已领取和正在执行的任务不受影响。`unclaimedTaskTimeoutSeconds` 可设 1–604800 秒，设 0 关闭。
- 文本编辑要求 UTF-8，任务创建的文件被其他操作改写后拒绝删除。旧历史没有文件版本凭据，不能据此删除。路径附件在派发后变更时，请确认新版再重新派发。长行用搜索结果的 `byteOffset` 配合 `start_byte` 定位，后续沿用 `nextStartLine` 与 `nextStartByte`。
- `npm run history -- --days 90` 只预览数据库占用和可清理记录数。备份后显式追加 `--apply` 才会删除到期历史、旧审计事件和过期订阅。仍活跃或近期使用的关联会话、分支、任务组、未清理副本均保留。不会自动清理数据库。IP 限流表与认证失败表各自默认最多记录 8192 个地址，可调整 `security.maxTrackedIps`。

可以在派发或续接时通过 `attachments` 传递图片、PDF 和音频。默认单个媒体文件上限为 10 MiB，HTTP 请求体上限为 24 MiB。

## 安全与故障排查

请阅读 [SECURITY.md](./SECURITY.md)。本地控制端口只供可信客户端使用。若系统启用了 TUN 或 Fake-IP 代理，请将 `cloudflared` 和 `argotunnel.com` 的流量设为直连。出现 404 时，先核对主机名、提供方出口和隧道路径，排查时避免在日志里记录密钥。

## 开源协议

[MIT](./LICENSE)
