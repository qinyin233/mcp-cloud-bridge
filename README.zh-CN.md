# mcp-cloud-bridge

[English](./README.md) | **简体中文**

[![CI](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/qinyin233/mcp-cloud-bridge/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5%20(Node%2024%20LTS)-brightgreen)](#运行要求)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](#核心特性)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

一个**零第三方依赖的双端口本地 MCP 桥接服务**，通过 **MCP Events（`2026-07-28`）** 将本地 AI 编程智能体（Claude Code、Codex CLI、Cursor、VS Code、Windsurf、Cline 等）连接到**云端 AI 智能体**——让云端智能体成为安全可控、事件驱动的本地子代理，支持受控工作区读写与命令执行、两层会话续接和双向多模态传输。

---

## 为什么需要 `mcp-cloud-bridge`？

常规远程 MCP 只能被动等你在云端聊天框里手动提问；`mcp-cloud-bridge` 补齐了**本地控制面**与**签名 Webhook 主动唤醒面**，让本地主 Agent 可以像调用原生子代理一样，按最小权限把复杂任务派发给一家或多家云端智能体，在受控的本地项目目录里读代码、改文件、建虚拟环境跑测试，并把结果原样回传。

```mermaid
flowchart LR
    Local["本地 AI 智能体\n(Claude Code / Codex / Cursor / VS Code 等)"]
    subgraph LocalHost["本机回环边界 (仅绑定 127.0.0.1)"]
        P1["端口 18765 (/local/mcp)\n按客户端独立 Bearer 鉴权\n严禁暴露或穿透"]
        Core["mcp-cloud-bridge\nSQLite 状态 · 工作区沙箱 · 审计"]
        P2["端口 18766 (/<provider>/<secret>/mcp)\n出口 IP 白名单 + 厂商独立密钥"]
        CF["cloudflared / 反向代理"]
    end
    WAF["Cloudflare WAF\n按厂商出口 CIDR 边缘拦截"]
    Cloud["云端 AI 智能体\n(OpenAI / Claude / Grok / 自定义 MCP)"]

    Local <-->|"本机回环 HTTP + Bearer"| P1
    P1 <--> Core
    Core <--> P2
    P2 <--> CF
    CF <-->|"出站 HTTPS 隧道"| WAF
    WAF <-->|"MCP 工具 + 签名 Webhook"| Cloud
```

---

## 核心特性

- **零第三方依赖**：纯 Node.js（`>= 22.5.0`，内置 `node:sqlite`、原生 `fetch`、`node:crypto`）。
- **厂商中立、多提供方隔离**：通过 `providers.<name>` 自由配置任意云端提供方（`openai`、`claude`、`grok` 或自定义名称），每家拥有独立路由、独立 256 位密钥、独立出口 IP 段、独立 Webhook 白名单与独立 SQLite 任务/订阅归属。
- **最小权限分级预设**：每次派发由本地主模型按任务意图选择 `mode: "readonly"`（默认只读）、`"write"`（受控读写，可用 `write_subdir` 隔离目录）或 `"full"`（读写 + 本机命令执行）。
- **两层会话续接（`bridge_followup`）**：
  - **第一层**：按记录的云端工作句柄（`subagent_name`）优先续用原会话，并下发全新的 `task_id` 与 `submit_token`（永不覆盖历史结果）；
  - **第二层**：原会话过期时自动回退至无旧令牌的 SQLite 检查点接手。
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

## 运行要求

- **Node.js `>= 22.5.0`**（推荐 Node.js 24 LTS）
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

```bash
cp config.example.json config.json
# 编辑 config.json：填写你的 publicBaseUrl、security.expectedPublicHost 和允许挂载的 allowedWorkspaceRoots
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

在云端平台将 `https://<你的域名>/<provider>/<secret>/mcp` 添加为远程 MCP 连接器，然后把 [docs/cloud-agent-prompt.md](./docs/cloud-agent-prompt.md) 中的长期绑定提示词发给云端智能体完成订阅即可。

也可以将仓库自带的通用 Agent Skill 模板 [skills/cloud-subagent-bridge/SKILL.md](./skills/cloud-subagent-bridge/SKILL.md) 装入本地编程智能体，让它自动遵循最小权限分级与两层续接规范。

---

## 安全边界说明

完整威胁模型与纵深防护清单见 [SECURITY.md](./SECURITY.md)。日常使用请牢记：

1. **只暴露 `18766`**，绝不将 `18765` 暴露出本机回环；
2. **`mode: "full"`（`allow_exec: true`）仅用于你信任的工作区**；审阅陌生第三方仓库请始终保持默认的 `mode: "readonly"`；
3. 如本机使用 TUN/Fake-IP 代理工具，请把隧道流量（`cloudflared` / `argotunnel.com`）设为直连；出站 Webhook DNS 校验兼容 `198.18.0.0/15` Fake-IP 段，同时严格拦截回环、内网、云元数据与 CGNAT 地址。

---

## 开源协议

[MIT](./LICENSE)
