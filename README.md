# Feishu ⇄ Claude Code Bridge

> A minimal, single-file, path-fenced bridge that turns Claude Code into a private Feishu (Lark) bot.
> 把 Claude Code 接进飞书私聊的最小实现：单文件、零框架、带路径围栏与自愈。

[中文说明](#中文) · [English](#english)

---

## 中文

### 这是什么

一个常驻本机的小进程：飞书私聊发消息 → 转成 prompt 调 `claude -p` → 结果回传飞书。
支持文字、图片、富文本、PDF/Office 文件、附件回传、`/stop` 中断、定时提醒。

它**不是**功能最全的桥。它解决的是另一个问题：**一份能读完、能审计、默认不越界的桥**。

### 为什么不是又一个功能齐全的桥

社区已有成熟项目（如 `zarazhangrui/feishu-claude-code-bridge`、`PI-33/feishu-claude-bridge`），
它们有流式卡片、权限审批 UI、群聊会话。本项目的取舍相反：

| 维度 | 本项目 | 功能型项目 |
|---|---|---|
| 代码量 | 单文件约 670 行，无框架 | 数千行，多模块 |
| 依赖 | 仅 `@larksuiteoapi/node-sdk` | 同类 |
| 流式输出 | 无（整段返回） | 有 |
| 卡片/审批按钮 | 无 | 有 |
| 路径围栏 | 工具白名单限制在单一目录 | 多数按工作目录，不限制读写范围 |
| 自愈 | 启动守卫 + 看门狗脚本 | 视项目而定 |

选择它的理由只有一个：**安全边界看得见**。若你要流式交互与审批卡片，请用上面两个项目。

### 安全模型（三层）

1. **路径围栏**：`--allowedTools` 只授予 `Read/Write/Edit/Glob/Grep` 且全部限定在 `SANDBOX_DIR` 内；
   **不授予 Bash**——Claude Code 的 Bash 只能按命令前缀约束，无法按路径限制，放开即等于放弃围栏。
2. **密钥出库**：`.env` 只放非敏感配置；`FEISHU_APP_SECRET` / `ROUTER_API_KEY` 放系统环境变量，
   由启动器注入，代码与仓库中永不出现。
3. **自愈**：`boot.js` 启动前做语法检查，坏了自动用 `bridge.js.good` 还原；
   `watchdog.vbs` 每 5 分钟检查进程，掉了就拉起。

### 快速开始

前置：Node.js 18+、已安装并可用的 Claude Code CLI（终端执行 `claude` 有响应）。

1. 在[飞书开放平台](https://open.feishu.cn/)创建企业自建应用：
   - 开通权限：`im:message`、`im:message:send_as_bot`、`im:resource`
   - 事件订阅：选择「使用长连接接收事件」，订阅 `im.message.receive_v1`
2. 复制配置：
   ```bash
   cp .env.example .env
   npm install
   ```
3. 填写 `.env`（至少 `FEISHU_APP_ID`、`ALLOWED_OPEN_ID`），密钥写入环境变量：
   ```bash
   # Windows (PowerShell)
   setx FEISHU_APP_SECRET "your_app_secret"
   setx ROUTER_API_KEY "sk-..."
   ```
4. 启动：
   ```bash
   node src/boot.js
   ```
   首次给机器人发一条私聊消息，即可工作。

> `ALLOWED_OPEN_ID` 必填：桥只响应这一个 open_id 的私聊，防止机器人被他人调用。

### 指令

| 指令 | 作用 |
|---|---|
| `/new` | 清空上下文，开新会话 |
| `/stop` | 中止正在执行的任务 |
| `/status` | 查看模型、沙盒路径、会话 ID |
| `/model <别名或模型名>` | 切换模型（切换即重置会话） |
| `/effort <low\|medium\|high\|max>` | 切换思考深度 |
| `/remind 18:30 喝水` | 一次性提醒 |
| `/remind daily 08:00 吃药` | 每日提醒 |
| `/reminders` / `/unremind 1` | 查看 / 删除提醒 |
| `/restart` | 重启桥接进程 |

### 附件回传

模型在回复末尾写 `[SEND_FILE:相对路径]`，桥会校验路径必须落在 `SANDBOX_DIR` 内，
再以图片或文件形式发回飞书。路径越界直接拒绝。

### 已知限制

- 无流式输出：长任务需等待整段返回（默认超时 600 秒）。
- 仅私聊：不处理群聊与 @ 消息。
- 无审批卡片：权限模式为 `acceptEdits`，靠白名单而非逐次确认。
- Windows 优先：`boot.js` / `watchdog.vbs` 为 Windows 方案；Linux/macOS 可用 `systemd` / `launchd` 替代。
- 模型需兼容 Anthropic Messages API；`ROUTER_URL` 指向你的网关或官方端点。

### 目录结构

```
feishu-claude-bridge/
├─ src/bridge.js        # 全部逻辑
├─ src/boot.js          # 启动守卫
├─ src/extract_doc.py   # PDF/Office 文本提取（可选）
├─ scripts/start_bridge.vbs
├─ scripts/watchdog.vbs
├─ docs/CLAUDE.md.example
└─ .env.example
```

### 合规与边界

- 本项目只负责「把消息转给 Claude Code，再把结果送回飞书」，**不提供任何绕过计费、限额或地区限制的能力**；
  使用第三方网关时，请自行确认其条款与 Anthropic 的使用政策。
- `--allowedTools` 是 agent 运行时的能力约束，不是操作系统级沙箱；详见 [SECURITY.md](SECURITY.md)。
- 单用户设计：请勿直接开群聊或对外开放，除非你自行加上按会话的发送者白名单。

### License

MIT

---

## English

A minimal Feishu/Lark bridge for Claude Code: one file, no framework, path-fenced tools, boot guard and watchdog.

**Design trade-off**: it deliberately omits streaming, interactive cards and group chats.
If you need those, use `zarazhangrui/feishu-claude-code-bridge` or `PI-33/feishu-claude-bridge`.
This project optimizes for one thing: **an auditable security boundary**.

- `--allowedTools` limited to `Read/Write/Edit/Glob/Grep` inside `SANDBOX_DIR`; **no Bash** (Bash cannot be path-fenced).
- Secrets live in environment variables, never in the repo.
- `boot.js` restores a known-good copy on syntax errors; `watchdog.vbs` restarts the process if it dies.

Quick start: create a Feishu app with long-connection events on `im.message.receive_v1`,
copy `.env.example` to `.env`, `npm install`, then `node src/boot.js`.

MIT licensed.
