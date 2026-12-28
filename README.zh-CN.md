# Dot Bridge MCP

[English](./README.md) | **简体中文** · [下载 v1.6.1](https://github.com/qinyin233/mcp-cloud-bridge/releases/tag/v1.6.1) · [快速开始](#快速开始) · [首个任务](#5-绑定-dot-并派发首个任务) · [静默等待](#静默等待) · [选择模型](#指定模型和推理强度) · [代理操作指南](#代理操作指南) · [主代理技能](./skills/dot-subagents/SKILL.md) · [云端订阅提示](./docs/cloud-agent-prompt.md) · [安全说明](./SECURITY.md)

通过本机 Codex 或其他 MCP 客户端，把任务交给 **ChatGPT Dot** 的原生子代理执行。你可以为每个任务指定模型和推理强度，限定工作区权限，再查看进度和验收结果。你还可以并行派发多个任务，或让同一个子代理继续下一轮。

| 代理 | 接入地址 | 职责 |
|---|---|---|
| 本地主代理 | `http://127.0.0.1:18765/agy/mcp`，使用独立的 Bearer 令牌 | 用 `dot_subscriptions` 检查订阅，`dot_dispatch` 创建任务，`dot_result` 取结果。 |
| 云端 Dot | `https://bridge.example.com/dot/<bridgeSecret>/mcp`，隧道转到 `18766` | 接收事件，调用 `get_local_task` 领取任务，按授权执行，最后调用 `submit_task_result`。 |

**从本机派发第一个任务。** 调用 `dot_dispatch` 即可获得新的 `task_id`。如果客户端要求你提供任务 ID，或只能看到 `get_local_task`、`workspace_*` 等工具，请在所有已连接的服务中搜索 `dot_dispatch`，包括带服务名前缀的工具。找不到时，先[接入本机派发端](#2-接入本机-codex)，再重新加载客户端。切勿把本地 Bearer 令牌填入公网连接器。

## 工作原理

```mermaid
flowchart LR
    Client["本地 MCP 客户端"] -->|"Bearer 认证 · 18765"| Bridge["本机桥接服务"]
    Bridge -->|"带签名的 HTTPS 事件"| Cloud["ChatGPT Dot"]
    Cloud -->|"通过 HTTPS 调用 MCP"| Edge["WAF"]
    Edge -->|"隧道"| Proxy["cloudflared"]
    Proxy -->|"提供方专属路径 · 18766"| Bridge
    Bridge <--> State["SQLite 和工作区工具"]
```

**先确认云端平台的能力。** 自动唤醒需要云端运行环境支持订阅 MCP Events（`2026-07-28`）并接收签名 HTTPS 回调。仅支持远程 MCP 工具调用的平台未必能自动唤醒。隧道由本机向外建立，远程 MCP 网址仍有公网入口。两个端口都应只监听回环地址，**绝不要转发本地控制端口 `18765`**。

## 快速开始

### 1. 下载并校验 v1.6.1

请准备 **Node.js 22.22.1 或更高版本**、npm 和 Git。Windows 还需要 PowerShell 7（`pwsh`）。桥接服务使用 Node.js 内置的 SQLite，无需编译或安装第三方 npm 依赖。

从 [v1.6.1 发布页](https://github.com/qinyin233/mcp-cloud-bridge/releases/tag/v1.6.1) **选择一个压缩包**，连同 [SHA256SUMS.txt](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.6.1/SHA256SUMS.txt) 保存到只有自己可访问的目录。两个包都包含[主代理技能](./skills/dot-subagents/SKILL.md)和[后台等待脚本](./scripts/wait-task.mjs)，支持[静默等待](#静默等待)。

| 系统 | 下载 | 计算 SHA-256 |
|---|---|---|
| Windows | [dot-bridge-mcp-1.6.1.zip](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.6.1/dot-bridge-mcp-1.6.1.zip) | `Get-FileHash -Algorithm SHA256 ./dot-bridge-mcp-1.6.1.zip` |
| macOS | [dot-bridge-mcp-1.6.1.tar.gz](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.6.1/dot-bridge-mcp-1.6.1.tar.gz) | `shasum -a 256 dot-bridge-mcp-1.6.1.tar.gz` |
| Linux | [dot-bridge-mcp-1.6.1.tar.gz](https://github.com/qinyin233/mcp-cloud-bridge/releases/download/v1.6.1/dot-bridge-mcp-1.6.1.tar.gz) | `sha256sum dot-bridge-mcp-1.6.1.tar.gz` |

将输出与 `SHA256SUMS.txt` 中对应文件名的校验值逐位比对，字母大小写可忽略。校验清单仅覆盖表中的两个发布包。GitHub 自动生成的 **Source code** 压缩包另行打包。确认校验值一致后，在下载目录中运行对应系统的解压命令。

```powershell
# Windows
Expand-Archive -LiteralPath ./dot-bridge-mcp-1.6.1.zip -DestinationPath .
```

```sh
# macOS / Linux
tar -xzf dot-bridge-mcp-1.6.1.tar.gz
```

**也可以使用 Git。** 选择这种方式时，跳过上面的下载和解压步骤，直接克隆发布标签。

```sh
git clone --branch v1.6.1 --depth 1 https://github.com/qinyin233/mcp-cloud-bridge.git dot-bridge-mcp-1.6.1
```

**验证安装。** 两种方式生成的项目目录相同。请从该目录的上一级开始执行以下命令。预期包名为 `dot-bridge-mcp`，版本为 `1.6.1`，测试通过，最后显示后台等待脚本的帮助信息。

```sh
cd dot-bridge-mcp-1.6.1
node --version
npm pkg get name version
npm test
node scripts/wait-task.mjs --help
```

后续命令都在项目目录内运行。请将项目放在子代理可写的工作区之外。已有部署请单独保留私有配置、数据库和隧道文件，避免覆盖安装。如果已安装主代理技能，请用包内的 `skills/dot-subagents/` 更新技能副本，并重新加载客户端。

云端联动还需自己管理的 Cloudflare 区域、一个专用主机名、`cloudflared` 和支持 MCP Events、签名 HTTPS 回调及原生子代理的 Dot 账户。请[选择云端支持的模型和推理强度](#指定模型和推理强度)。能够调用远程 MCP 工具不代表具备事件唤醒能力。

### 2. 接入本机 Codex

在 **Codex 所在的机器上**，使用实际运行 Codex 的配置环境进入项目目录。使用其他本地客户端时可跳到[其他本地客户端](#其他本地客户端)。

```sh
npm run setup-codex
npm run check-codex
npm start
```

`setup-codex` 在缺少 `config.json` 时从[模板](./config.example.json)初始化，生成凭据，并在 `CODEX_HOME/config.toml`（默认 `~/.codex/config.toml`）注册本机 HTTP 服务和独立认证头。已有唯一匹配的别名会复用，缺失时创建 `[mcp_servers.dot-bridge]`。脚本可能收紧整份配置文件的权限，请先私下备份。并行运行多个实例时，请为每个实例分别配置客户端环境、端口、配置文件、数据库、隧道和主机名。多个终端及服务进程的 `DOT_BRIDGE_CONFIG`、`DOT_BRIDGE_LOCAL_PORT` 等覆盖值要一致。

`check-codex` 只核对文件。保留运行 `npm start` 的终端，它仅在前台运行桥接服务。另开一个终端，在同一项目目录、相同环境下执行以下检查。

```sh
npm run check-codex -- --live
```

输出应包含 `dot-bridge-local OK`、`dot_dispatch` 和 `dot_subscriptions`。检查只在回环端口初始化连接并读取工具清单，不创建任务，也不检查云端投递。重新连接 Codex 或新开会话，搜索这两个工具。用 **Ctrl+C** 停止前台服务，再进行后续部署。

| 现象 | 排查方法 |
|---|---|
| 提示注册项有歧义、被禁用或冲突 | 核对当前配置，保留一个已启用且地址正确的本机注册项。人工核对已有认证头及工具过滤规则。若同名条目指向云端，请先改名，切勿把本地令牌发给公网。 |
| 静态配置正确，实时检查失败 | 核对进程、配置文件、端口和客户端环境，检查是否有其他进程占用端口。凭据变更后重启桥接服务。 |
| 实时检查成功，对话仍只有领取工具 | 重新加载客户端 MCP 配置，检查工具禁用或工作区限制，再新开会话。服务端检查不能刷新已有对话。 |
| 派发后 Dot 没有醒来 | 先用 `dot_subscriptions` 核对提供方与频道，再看 `dot_status`，按[事件指南](#三种事件如何配合)决定是否重投。 |

可选的 [dot-subagents 技能](./skills/dot-subagents/SKILL.md)用于指导本地主代理。需要时将该目录复制到客户端的技能目录。只安装技能不会注册 MCP 服务。

### 其他本地客户端

使用 `mcpServers` 的客户端可将下方条目合并到已有配置，先不填认证头。VS Code 使用 `servers`。不使用 Codex 时，可通过 `npm run setup-auth` 生成 `config.json`。

```json
{
  "mcpServers": {
    "dot-bridge": {
      "url": "http://127.0.0.1:18765/agy/mcp"
    }
  }
}
```

```sh
npm run setup-auth
npm run check-auth
```

[配置脚本](./scripts/setup-auth.mjs)为识别到的匹配客户端写入各自的 Bearer 认证头并收紧配置文件权限。检查输出中应有目标客户端名称，缺少注册项的客户端可能被跳过。手工接入时为该客户端分配独立的 `localTokens` 条目，在其受保护的本机 HTTP 设置里配置 `Authorization: Bearer <本地令牌>`，然后重启服务并重新连接。每个有效本地令牌均有管理权限。

### 3. 在隧道关闭时配置公网入口

在本机私下编辑 `config.json`。保留回环监听，将 `publicBaseUrl` 改为专用 HTTPS 源地址，`security.expectedPublicHost` 只填对应主机名。下文的 `bridge.example.com` 均需替换。首次测试保留 `allowedWorkspaceRoots: []`，后续只添加受信任项目的绝对路径。如需全局关闭写入和命令，**同时**把 `allowWorkspaceWrite`、`allowCommandExec` 设为 `false`。改动后重启服务。

将 `cloudflared` 安装至 `PATH`。下列命令创建本机管理的隧道。已有专用隧道可跳过创建，沿用其名称和 UUID。配置期间保持两个服务停止。

```sh
cloudflared tunnel login
cloudflared tunnel create dot-bridge
npm run waf
```

`npm run waf` **仅生成预览文件** `cloudflared/waf-rules.json`。核对 [deploy/egress.json](./deploy/egress.json) 内的出口网段，以及预览中的主机名和路径。逐条发布为 **Block** 规则，置于 Skip 规则之前并核对生效状态。规则覆盖**这一主机名的所有路径**。也可在单独的受信任终端提供 `CLOUDFLARE_ZONE_ID` 和仅对目标区域有 Zone WAF Edit 权限的 `CLOUDFLARE_API_TOKEN`，执行 `npm run waf -- --apply` 后确认回读校验通过。服务进程环境中不要保留这些凭据。

以下命令复制[隧道模板](./docs/cloudflare-tunnel.example.yml)，目标文件已存在时拒绝覆盖。

```sh
node -e "const fs=require('node:fs'); fs.copyFileSync('docs/cloudflare-tunnel.example.yml','cloudflared/config.yml',fs.constants.COPYFILE_EXCL)"
```

编辑 `cloudflared/config.yml`，填入隧道 UUID、创建隧道时生成的凭据 JSON 的绝对路径（Windows 可用正斜杠）、专用主机名。把 `REPLACE_WITH_BRIDGE_SECRET` 换成 `config.json` 中生成的 `bridgeSecret`。保留路径两端的正则锚点、`http://127.0.0.1:18766` 和最后的 404 规则。配置文件与完整 URL 都含凭据，请限制为服务账户可读。切勿转发端口 `18765` 或把整站请求转给 Node。

先校验文件，确认成功后再将下方示例主机名替换为自己的专用主机名并添加 DNS 路由。如果原有 DNS 已指向此隧道，跳过第二条命令。

```sh
cloudflared tunnel --config cloudflared/config.yml ingress validate
cloudflared tunnel route dns dot-bridge bridge.example.com
```

### 4. 启动和检查服务

按系统依次执行启动和状态检查命令。默认隧道名为 `dot-bridge`，可用 `-TunnelName` 或 `TUNNEL_NAME` 修改。缺少 `cloudflared/config.yml` 时可单独运行本机桥接，Dot 无法通过这条隧道访问。

| 操作 | Windows PowerShell | Linux 或 macOS |
|---|---|---|
| 启动 | `pwsh -File ./deploy/windows/start-local.ps1 -TunnelName dot-bridge` | `TUNNEL_NAME=dot-bridge sh deploy/unix/start-local.sh` |
| 状态 | `pwsh -File ./deploy/windows/status-local.ps1` | `sh deploy/unix/status-local.sh` |
| 停止 | `pwsh -File ./deploy/windows/stop-local.ps1` | `sh deploy/unix/stop-local.sh` |

**Windows 进程号复用。** 如果 Windows 将保存的 PID 分配给了启动时间更晚、可执行文件名也不同的进程，脚本会忽略过期记录，保留该进程。若状态仍显示 `UNVERIFIED`，请核对记录中的启动时间、程序路径和项目入口后再重试。请勿按名称批量终止 `node.exe` 或 `cloudflared.exe`。

核对两个进程，使用 Codex 时再执行 `npm run check-codex -- --live`。本机检查通过不能证明云端已连通。来自未授权出口的公网请求可能按设计返回 404。

### 5. 绑定 Dot 并派发首个任务

1. 在云端 Dot 添加名为 `dot-bridge` 的远程 MCP 连接器。将 `https://bridge.example.com/dot/<bridgeSecret>/mcp` 换为自己的主机名和路径密钥，去掉尖括号。完整地址仅填入连接器的私密设置，本地 Bearer 认证头留在本机。
2. 刷新 Dot 工具列表，把[完整长期订阅提示](./docs/cloud-agent-prompt.md)中的整段指令交给**云端 Dot**。分别订阅 `local_task.created`、`local_task.control`、`local_task.cancelled`，均省略频道过滤。确认领取工具支持 `claim_id` 和 `submit_token`。
3. 在**本机对话**调用 `dot_subscriptions`，参数为 `{"provider":"dot"}`。查看 `coverage.events`，每个事件应有一条有效匹配。先处理缺项或重复项。以只读调用方为例，用下列参数调用 `dot_dispatch`，无需挂载工作区。

```json
{
  "provider": "dot",
  "caller_mode": "readonly",
  "mode": "readonly",
  "prompt": "Reply with exactly DOT_OK."
}
```

保存返回的任务 ID，按照[静默等待](#静默等待)选择可用的方式。任务结束后调用一次 `dot_result`。检查 `status: completed`、`policy_ok: true`、实际模型、推理强度、`submitted_by` 和 `raw_result` 中的原文 `DOT_OK`。未配置验收条件时 `verification_ok: null` 属正常情况。这次测试覆盖创建和交卷，控制事件与运行中取消还需用独立的临时任务验证。

## 静默等待

只派发一次，保存任务或组 ID，检查调度和投递状态。`dot_dispatch` 和 `dot_followup` 的 `wait_seconds` 可省略或设为 `0`。按顺序选择本机客户端能用的第一种方式。三个云端事件负责唤醒和控制 Dot。主代理通过下列方式接收完成通知。

1. **MCP Tasks 通知。** 支持 [MCP Tasks（2026-07-28）](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks) 的客户端先检查 `server/discover`，在每次相关请求中声明 `params._meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"] = {}`。该字段由客户端在协议层设置，不放进工具参数。`dot_dispatch`、`dot_followup` 或 `dot_dispatch_group` 返回 `resultType: "task"` 时，`taskId` 就是对应的任务或组 ID。在 `subscriptions/listen` 中传 `params.notifications.taskIds`，核对服务端确认的 ID，通过事件流接收 `notifications/tasks`。断连后用同一本机身份调用 `tasks/get`，重新订阅未完成的任务。关闭事件流只停止监听，`tasks/cancel` 会取消实际任务。

   订阅确认和保活消息不会触发验收。正常运行时，每个任务或组只发一次结束通知，投递受阻时可能额外发送 `working` 提醒。整组要等所有成员结束。重连后按任务或组 ID 去重。即使协议状态为 `completed`，仍要检查 `result.isError` 和各任务的实际结果。
2. **后台命令。** 若本地允许执行命令，且客户端能把后台进程的退出消息交给主代理，请在受信任的桥接安装目录下选一条命令作为后台作业运行。勿在委派给子代理的工作区执行脚本。用实际返回的 ID 替换示例值。一个进程可等待最多 64 个任务。若设置了 `DOT_BRIDGE_CONFIG`，请与服务保持一致。要指定凭据，可传 `--client codex` 或其他已配置的客户端名称。不要在命令行中传入令牌。

   ```sh
   node scripts/wait-task.mjs task_example
   node scripts/wait-task.mjs task_first task_second
   node scripts/wait-task.mjs --group group_example
   ```

   脚本每次等待最长 45 秒，自动续等，退出时输出一行 JSON。退出码 `0` 表示任务完成、策略匹配且未报告验收失败。`verification_ok: null` 表示未做验收。`1` 可能是投递受阻（`blocked`），也可能是任务结束（`finished`）但存在失败、取消或检查未通过。`2` 表示脚本错误，详情见标准错误流。`3` 表示等待超时。`--timeout` 以秒为单位，默认 21600 秒。脚本超时不会取消任务。
3. **普通 MCP。** 调用 `dot_wait_all`，参数为 `{"task_ids":["task_example"],"wait_seconds":45}`，等整组时用 `group_id` 替代 `task_ids`。遇到 `timed_out` 时先检查 `blocked_task_ids`。若有阻塞，先核对投递情况，否则对尚未结束的任务续等。能用程序自动续等时优先交给程序，这种方式仍可能显示多次工具调用。

正常运行时保持静默，用户询问或出现阻塞、停滞、失败时再介入。每个结束的任务只处理一次。任务组可用 `dot_group_status` 查成员，按成员 ID 各调一次 `dot_result`，核对实际状态、执行约定、验收结果和产物。仅收到通知不能证明验收通过。等待异常时先用 `dot_status` 或 `dot_group_status` 核对任务，再按原 ID 续等，避免重复派发。

**验证自动通知。** 使用前两种方式时，选一个持续超过一分钟的任务，确认主代理无需用户追加消息或模型反复查询就能收到完成通知。客户端必须能把通知或进程退出消息交给主代理。只有宿主能恢复已结束的对话，缺少该能力时请保留当前回合直到验收。

## 指定模型和推理强度

例如，用户要求“用 6.2 Sol max”时，主代理应将两个字段直接传给 `dot_dispatch`。仅在提示词中写模型名不会改变执行约定。下例假设主代理拥有完整权限，派发一个不挂载工作区的只读任务。

```json
{
  "caller_mode": "full",
  "mode": "readonly",
  "model": "gpt-6.2-sol",
  "reasoning_effort": "max",
  "prompt": "计算 79 × 83 + 17。"
}
```

| 调用 | 每个字段如何取值 |
|---|---|
| `dot_dispatch` | 显式参数优先。省略时使用配置中的默认值，Dot 初始配置为 `gpt-6.2-astra` 和 `max`。 |
| `dot_dispatch_group` | 顶层设置整组默认值。每个成员可单独覆盖 `model`、`reasoning_effort` 或同时覆盖两项。 |
| `dot_followup` | 省略的字段继承父任务设置。需要换代理时用 `continuation_mode="fresh"`。若要求 `require_reuse` 而原代理无法满足新设置，应报告失败。 |

派发后核对 `required_model` 和 `required_effort`。云端须遵循 `execution_contract.required_model` 和 `execution_contract.required_reasoning_effort`，无法满足时应明确报错。交卷后用 `dot_result` 核对 `actual_model`、`actual_effort`。任务显示 `completed` 时也可能出现 `policy_ok=false`，此时应先查看 `policy_warning`。字段匹配能确认云端报告与要求一致，无法独立证明平台底层运行的模型。

## 代理操作指南

本地主代理负责派发、干预和验收。云端代理负责领取、执行和交卷。先确认任务是否仍在运行，再决定要不要派发新任务。每次派发或续接都要按主代理当前权限设置顶层 `caller_mode`。

**用户要求派发任务时**，先在全部已连接的工具中搜索 `dot_dispatch`，包括带服务名前缀的工具。调用后才会生成 `task_id`，无需用户提供。若只看到 `get_local_task`、`workspace_*` 和 `submit_task_result` 等云端工具，请先[接入本地客户端](#2-接入本机-codex)。不要向公网开放派发权限，也不要擅自改为直接提交、推送或发布。

| 当前情况 | 本地主代理的动作 | 云端代理的动作 |
|---|---|---|
| 新任务或一组有依赖的任务 | 单个用 `dot_dispatch`，多个用 `dot_dispatch_group`，保存任务和组 ID | 只启动已获调度且领取成功的任务。不同会话可并行 |
| 当前轮要改目标或补材料 | 改要求用 `dot_steer`，追加文字或附件用 `dot_message` | 原代理读取并确认指令，沿用本轮 ID 和令牌 |
| 临时停工或恢复 | `dot_pause` 可选 `stop_running: true`，再用 `dot_resume` | 暂停时保存进度并轮询。恢复后检查哪些命令需要重新启动 |
| 成员有成果或需要提醒同伴 | 共享成果用 `dot_shared_publish`，定向提醒用 `dot_send_message` | 发布记录不会唤醒同伴。定向消息只尝试唤醒已领取或运行中的成员，排队成员在领取时读消息 |
| 等待或验收 | 先[静默等待](#静默等待)，再按任务 ID 各调一次 `dot_result` 验收 | 仍有命令时等候或停止。收到 `repair: true` 时由原代理在本轮修复、重测并重新提交 |
| 上一轮已结束，需要继续 | 用 `dot_followup` 指定父任务或会话 | 按 `continuation` 复用或新建代理。即使复用，也换成本轮的新 ID、令牌和权限 |
| 确定终止 | 单个用 `dot_cancel`，整组用 `dot_group_cancel` | 只中断仍绑定到被取消任务的工作者。不能仅凭代理名称中断 |

### 三种事件如何配合

云端先用 `events/list` 查看事件，再按提供方逐个调用 `events/subscribe`，三种事件使用相同的 `channel` 过滤条件。省略频道表示接收所有频道，避免与单频道订阅重叠。按每条订阅返回的 `refreshBefore` 提前续订。

派发前用 `dot_subscriptions` 检查目标 `provider` 和 `channel`，省略时使用默认提供方和无频道任务。查看 `coverage.events` 中每种事件的有效匹配数及 `coverage.guidance`，不要只看全局 `active_count`。若返回结果缺少 `coverage` 时，逐条核对 `subscriptions` 的 `principal`、`event_name`、`arguments.channel`、`active` 和 `refresh_before`。数量为零说明该事件无法通过当前订阅送达，多个匹配可能重复通知。

- **`local_task.created`** 唤醒新任务或新一轮。按提供方和 `task_id` 去重。首次领取前保存私有随机 `claim_id`，网络重试沿用原值。已领取的重复通知交给原代理。缺少创建订阅时，先恢复订阅，再查 `dot_status`。只有已准入、投递已结束且尚未领取的任务可以用 `dot_redeliver` 补投创建通知。
- **`local_task.control`** 提醒已有工作者读取指令。若早于创建通知到达，等领取时再读。即使没有该订阅或通知迟到，也要在阶段切换、写入前和交卷前调用 `get_task_control`。以返回的 `paused` 和有序消息为准，避免按通知到达顺序执行暂停或恢复。
- **`local_task.cancelled`** 提醒云端停止对应轮次。记住已终止的任务 ID，忽略随后到达的旧通知。等待调度时取消、依赖失败或未领取过期可能没有回调。完成通知走本机的[静默等待](#静默等待)流程，无需给云端增订第四个事件。

**领取与重试**　首次传 `task_id` 和本轮私有 `claim_id`，重试沿用原键。已领取的活跃任务也可用本轮 `submit_token` 重读。不要同时传入两种凭据。首次领取若只传任务 ID，响应丢失后就无法重试。

测试运行中，主代理先要求暂停，再补交一份附件，最后恢复。即使最先收到恢复提醒，云端也只需唤醒原工作者。调用 `get_task_control(task_id, submit_token)`，按序处理顶层 `messages` 和附件。普通工具回复中的同类字段位于 `task_control` 下。处理完一页后，把该页非空的 `ack_through` 作为 `ack_control_id` 传给下一次轮询或 `update_task_progress`，有 `more` 就继续。不要用通知中的 `control_id` 或 `latest_id` 代替实际处理进度。主代理通过 `dot_progress` 检查 `acknowledged`，仅投递成功无法证明指令已处理。

### 取消后何时能复用工作区？

`status: cancelled` 表示桥接器已在 `cancellation.revoked_at` 撤销工作者权限。此前启动的本机命令可能仍在退出。查看取消回执中的 `cancellation.stop_state`，或用 `dot_status` 复查。整组取消时，逐个检查成员。

| `stop_state` | 下一步 |
|---|---|
| `no_commands` | 取消时没有运行中的登记命令。检查任务此前已修改的文件。 |
| `stopping` | 等待并复查。等待接口可能在刚撤权时就返回。 |
| `stopped` | 登记的命令均已关闭，终止进程树的请求成功。确认时间见 `commands_stopped_at`。 |
| `unconfirmed` | 复查状态，核实本机进程后再复用目录。后续收到确认时，状态仍可更新。 |

停止超过 5 秒或缺少确认记录时会显示 `unconfirmed`。`commands_targeted` 和 `killed_processes` 都统计收到停止请求的命令数。云端代理是否已中断需要单独核实。

## 主代理如何授权

本地主代理每次调用 `dot_dispatch`、`dot_followup` 和 `dot_dispatch_group` 时，都在顶层传入反映**当前实际权限**的 `caller_mode`。桥接服务会同时检查主代理声明和服务端配置，无法独立探测主代理的沙箱状态。

| 主代理的当前权限 | `caller_mode` | 子代理在获准工作区内的默认能力 |
|---|---|---|
| 只读或无法确认 | `readonly` | 读取文件 |
| 仅能在工作区内写入 | `write` | 读取和编辑文件 |
| 无沙箱且完全访问 | `full` | 按服务端配置读写文件并运行命令 |

用户明确要求限制权限时，用单任务或组内成员的 `mode` 收窄。指定 `write_subdir` 后不会自动授予命令权限。未传 `caller_mode` 且未显式授权时，新任务默认只读，续接任务沿用上次权限。客户端不支持 `caller_mode` 时，可直接传入等效的 `mode`。

**命令以桥接服务账户的系统权限运行。** 工作树或快照能将编辑内容与原目录分开，无法把进程限制在副本内。只向可信代理和可信工作区开放命令执行权限。

## 任务组与自动验收

### 派发并跟踪任务组

下面的 `dot_dispatch_group` 示例假设主代理有完全访问权限，项目为已获准的 Python 工作区。请替换项目路径和测试命令。只有 `build` 能执行命令，只读的 `audit` 可以同时审查现有测试。两者都通过后，`review` 再读取它们发布的记录。

```json
{
  "workspace": "<absolute path to authorized project>",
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
- `maxConcurrentTasks` 默认每个提供方 6 个名额，可选提供方可通过 `providers.claude.maxConcurrentTasks` 或 `providers.grok.maxConcurrentTasks` 单独覆盖。组内 `max_parallel` 默认 64，两项范围均为 1–64。单任务与任务组共用名额。超出并发上限或写入范围重叠时，任务在 SQLite 排队。文件工具可用互不重叠的 `write_subdir`，允许执行命令的任务按整个工作区计算写入范围。
- 保存 `group_id`，用 `dot_group_status` 查看 `tasks`、`queue_state` 和 `queue_reason`。整组只需一处[静默等待](#静默等待)。使用普通 MCP 时，`dot_wait_any` / `dot_wait_all` 接受 `group_id` 或 `task_ids`，默认等待 30 秒，最长 60 秒。下一轮可用 `exclude_task_ids` 排除已处理的任务。超时后检查 `pending_task_ids`。用 `dot_result` 取单个成员原文，`dot_group_cancel` 只取消未结束的成员。若已获名额但通知失败，该任务仍占用名额，检查订阅和领取状态。投递结束且仍未领取时可用 `dot_redeliver` 重投，也可取消任务。

### 组内共享

本地工具 `dot_shared_publish`、`dot_shared_read`、`dot_shared_list` 和 `dot_send_message` 都需要 `group_id`。云端工具去掉 `dot_` 前缀，传本任务的 `task_id` 和 `submit_token`。发布时用 `key`、`content`，新建时省略 `expected_version`，更新时传当前版本。单版上限 16 KiB，可按 `version` 回读。消息传 `to`（同组成员键）和 `message`（最多 4 KiB）。相同作者的相同请求默认去重，更换 `idempotency_key` 可有意重发。同一发件人对同一成员最多发送 8 条，每名成员最多接收 16 条组内消息。排队成员领取任务时能读到消息。接收方按 `task_control` 确认，成员发来的文字仅作参考。禁止共享令牌、任务 ID 和凭据。

### 验收与返工

`dot_dispatch`、`dot_followup` 或组内成员可设置 `acceptance`。至少提供一项文件或命令。桥接检查工作区内的普通文件及本任务的命令审计。必跑命令需要执行权限，最后一次编辑后在工作区根目录逐条原样执行，按最近启动的同名命令判定。有命令时默认要求退出码为 0。显式设 `require_tests_pass: false` 仍需正常执行完毕。

先运行会生成 `required_files` 的检查，再运行依赖产物的检查。桥接在每条必跑命令启动时记录输入文件的路径、身份、大小、权限和修改时间等元数据摘要，在退出时记录声明产物的版本。提交时，两者都必须与当前工作区一致。改动源文件或产物后重跑受影响的检查。多个产物需要一起更新时，可用一条构建命令生成它们。交卷前请等所有命令结束，或显式停止不再需要的作业。即使未设置验收条件，仍有活动命令时也会收到 `waiting_for_commands`。强制续接违约会直接归档为失败。

输入扫描不跟随链接，跳过文件列表默认忽略的目录，以及 `.pytest_cache`、`.ruff_cache`、`.mypy_cache`。对这些目录中的具体文件，可按写入策略允许的范围用 `required_files` 明确指定。元数据校验无法证明外部依赖和链接目标未变。每次扫描限 10,000 个条目、64 层目录和 1 秒。扫描不完整时，检查无法通过，请缩小工作区或检查访问权限后重跑。

收到 `repair: true` 时，原代理在同一任务中修复、重跑检查并再次提交。主动重跑后台检查时更换作业幂等键。`max_repair_rounds` 默认 0，最多 10。等待运行中的命令结束不消耗返工次数。`dot_acceptance_attempts(task_id)` 可查看各次提交原文和证据。分别检查 `status`、`policy_ok` 与 `verification_ok`。返工耗尽后可能已交卷但验收失败。未指定验收条件时不报告通过。

### 审查并合并副本

`isolation` 默认 `none`。`auto` 在有提交且可用的 Git 根目录创建独立工作树，其他情况使用文件快照，也可指定 `git` 或 `snapshot`。副本在派发入队时创建，包含允许复制的未提交改动，跳过敏感文件、链接、依赖及常见构建目录。每份最多扫描 10,000 个条目，合计 128 MiB，单文件 16 MiB。副本无法限制本机命令的系统权限。

1. 任务结束后用 `dot_workspace_diff(task_id)` 对照原目录，检查 `files`、`conflicts`、截断提示及 `skipped`。一次最多审阅 500 个变更文件。
2. 只合并已授权且审阅过的改动。调用 `dot_workspace_merge`，传 `task_id`、最新 `review_id` 及可选的 `paths`。删除原文件必须明确列出路径并设置 `allow_deletions: true`。版本变化后重新审阅。合并只更新原目录，不创建 Git 提交。
3. 在原目录运行集成测试，再取最新差异，用 `dot_workspace_cleanup(task_id, review_id)` 清理副本。尚有未合并或跳过的文件时，先核查和保留所需内容，确定可以丢弃才设 `discard_changes: true`。

## 运行中指导、续接与工作区工具

| 能力 | 用法 | 限制 |
|---|---|---|
| 运行中调整任务 | 用 `dot_steer` 修正方向，`dot_message` 补充文字或媒体，`dot_progress` 查看进度及确认记录。 | `dot_pause` 暂停新的工作区操作和交卷。已启动的命令默认继续执行，设 `stop_running: true` 才会停止。`dot_resume` 不会重启已停止的命令。 |
| 续接与分支 | `dot_followup` 可选优先复用 `prefer_reuse`（默认）、强制复用 `require_reuse` 或新建代理 `fresh`。指定较早的父任务会创建独立会话和新代理。 | 强制复用要求代理上报原名并确认已复用。分支不支持强制复用。分支保留当前文件版本。检查点可携带 `handoff` 交接记录和父任务链最近五轮，媒体只保留元数据，必要时重新附加。 |
| 后台命令 | 用 `workspace_exec_start` 启动作业，重试时沿用相同参数和 `idempotency_key`。按 `job_id` 查询状态，分别读取标准输出和标准错误。 | 作业和重试记录仅在本次任务及当前桥接进程中有效。日志缓冲区有容量上限，标准输入使用管道，不支持交互式终端。 |
| 多文件审阅与编辑 | `workspace_read_files` 一次可读最多 16 段。用 `workspace_diff` 预览，再给 `workspace_apply_patch` 传入相同改动和每个文件的 `expected_sha256`。 | 符号及引用按文本匹配。诊断仅检查 JSON 语法和合并冲突标记。补丁会校验版本，写入失败时尝试回滚，进程崩溃时可能只写入部分文件。 |

云端处理流程见[云端代理指令](./docs/cloud-agent-prompt.md)。请在写入或启动新命令前处理并确认 `steer`，交卷前处理并确认全部待办。

控制操作重试时沿用相同的 `idempotency_key` 和请求内容。客户端缺少 `ack_control_id` 时，先读取指令和附件，再用 `update_task_progress` 发送 `note`，格式为 `ACK 8 已理解`，其中 8 换为本次已处理的 `ack_through`。若还缺少 `get_task_control`，可用原 `claim_id` 或已获 `submit_token` 重读 `get_local_task`。两者都不能传时请刷新云端工具列表。

查询进度时，把 `dot_progress` 返回的 `next_id` 作为下次的 `after_id`，单次最长等待 30 秒。工作区暂停期间仍可查看和停止后台作业。

## Dot 与可选提供方

Dot 使用 `bridgeSecret`，始终启用且默认选中，对应订阅身份为 `dot-path-secret`。初始化后 `providers.claude` 和 `providers.grok` 默认关闭。预留路由不代表对应产品已完成兼容验证。启用前先确认其支持 MCP Events、回调验证与原生子代理执行约定。

可选提供方使用各自生成的密钥。设置对应的 `enabled`，核对 `deploy/egress.json` 内的网段，并显式填写 `security.allowedWebhookHosts` 中对应的列表。空列表会阻止回调。增加独立的 `/<provider>/<secret>/mcp` 精确隧道路由，重新生成并发布 WAF 规则，重启服务并为该提供方订阅。派发时用 `provider` 选择。不同提供方的授权、路由和凭据均需分开。

轮换前停止两个进程，Dot 使用 `npm run rotate-secret`，另外两者使用 `npm run rotate-secret -- --provider claude` 或 `npm run rotate-secret -- --provider grok`。在本机核实隧道配置中的路径已同步后再启动。更新对应连接器地址，刷新工具并核对或续订事件，再检查覆盖并发送新的测试任务。

定期复查出口网段。`pwsh -File ./deploy/windows/refresh-egress.ps1` 更新 Dot 和 Grok 的网段，Claude 网段需单独核对。变更后重新审阅和发布 WAF 规则并重启服务。

## 工具速查

| 操作 | 本地控制工具 |
|---|---|
| 派发、续接、取消 | `dot_dispatch`、`dot_followup`、`dot_cancel` |
| 查订阅、查看任务、重投 | `dot_subscriptions`、`dot_list_tasks`、`dot_status`、`dot_redeliver` |
| 指导、补充材料、跟踪进度 | `dot_steer`、`dot_message`、`dot_progress`、`dot_pause`、`dot_resume` |
| 管理任务组及等待结果 | `dot_dispatch_group`、`dot_group_status`、`dot_group_cancel`、`dot_wait_any`、`dot_wait_all` |
| 组内协作 | `dot_shared_publish`、`dot_shared_read`、`dot_shared_list`、`dot_send_message` |
| 查看结果及审计 | `dot_result`、`dot_acceptance_attempts`、`dot_audit_log` |
| 审阅、合并、清理副本 | `dot_workspace_diff`、`dot_workspace_merge`、`dot_workspace_cleanup` |

云端代理用 `get_local_task` 领取任务，运行中用 `get_task_control` 读取指令、用 `update_task_progress` 上报进度，最后用 `submit_task_result` 交卷。文件和命令工具按本次授权使用。参见[完整工具列表](./README.md#mcp-tool-reference)。

## 任务领取和维护

- 同一个任务只由一个工作者领取。首次调用 `get_local_task` 时应携带新生成的私有随机 `claim_id`（16–128 位字母、数字、下划线或连字符）。网络重试沿用它，成功后可改用本任务的 `submit_token` 重读。重复通知交给原工作者。若首次领取仅传了任务 ID 且响应丢失，请在本机取消任务后重新派发。
- 已获名额但尚未领取的任务，在投递尝试结束后默认可领取 1800 秒。通过 `claim_deadline` 查看截止时间。仅在未领取时用 `dot_redeliver` 重新投递并续期。暂停时不回收，恢复时重新计时，检查间隔最多 30 秒。过期取消任务并释放名额，已领取和正在执行的任务不受影响。`unclaimedTaskTimeoutSeconds` 可设 1–604800 秒，设 0 关闭。
- 文本编辑要求 UTF-8。仅可删除当前任务创建且版本凭据仍匹配的文件。缺少凭据或文件被其他操作改写时，删除请求会被拒绝。路径附件在派发后变更时，请确认新版再重新派发。长行用搜索结果的 `byteOffset` 配合 `start_byte` 定位，后续沿用 `nextStartLine` 与 `nextStartByte`。
- `npm run history -- --days 90` 只预览数据库占用和可清理记录数。备份后显式追加 `--apply` 才会删除到期历史、旧审计事件和过期订阅。仍活跃或近期使用的关联会话、分支、任务组、未清理副本均保留。不会自动清理数据库。IP 限流表与认证失败表各自默认最多记录 8192 个地址，可调整 `security.maxTrackedIps`。

可以在派发或续接时通过 `attachments` 传递图片、PDF 和音频。默认单个媒体文件上限为 10 MiB，HTTP 请求体上限为 24 MiB。

## 安全与故障排查

请阅读 [SECURITY.md](./SECURITY.md)。本地控制端口只供可信客户端使用。若系统启用了 TUN 或 Fake-IP 代理，请将隧道进程和相关 DNS 查询设为直连。出现 404 时，先核对主机名、提供方出口和隧道路径，排查时避免在日志里记录密钥。

## 开源协议

[MIT](./LICENSE)
