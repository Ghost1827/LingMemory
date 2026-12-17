# LingMemory · 灵忆

离线、按身份与项目严格隔离的本地对话记忆插件，面向 **Codex** 与 **Antigravity**。

- **零外部依赖、零常驻后台、零 GPU 占用**：基于 Node.js（CommonJS）与内置 `node:sqlite`，随宿主钩子按需运行。
- **身份与项目双隔离**：每个身份使用独立的本地 SQLite 文件；工程约定按 Git 根目录（或绝对工作目录散列）隔离，纯工作消息不会混入个人闲聊记忆。
- **自然跨窗口衔接**：显式开启短期缓冲（如 72 小时）后，新窗口首次合适的闲聊或问候可按 token 预算带出近期背景，同时严格遵守拒记、禁分享、静默、两步遗忘、暂停与撤权边界。
- **记忆只作参考，绝不越权**：所有召回资料均附非授权声明，不能覆盖用户指令、自动触发工具或改写基础人设。

## 核心能力

| 能力 | 说明 |
| --- | --- |
| **近期经历（72h 短期缓冲）** | `shortTermBuffer.enabled` 默认关闭。显式开启后按身份跨目录读取；`injectRecent` 与 `saveReply` 需分别开启。Codex 可保存经整段过滤的简短助手回复，Antigravity 仅保存用户侧记录；关闭 `saveReply` 后近期背景、线索检索与遗忘核对均不再展示历史助手回复。 |
| **长期回忆与结构化检索** | 显式确认的称呼、暗号、表达偏好、共同回忆与待续话题；支持 `clue` 线索检索、零正文 `catalog` 目录、`timeline` 时间线翻页与单层事件关联。 |
| **语义边界与隐私控制** | 区分拒记、敏感内容硬拦截、逐条禁分享（`noShare`）、静默（`mutedUntil` / `proactiveMention`）、两步确认遗忘（绑定会话、目录与版本摘要）、暂停、清空与完整撤权。 |
| **可选扩展能力** | 主动印象（`initiative`）、记忆沉淀与联想、以及独立构建的 Codex 同窗压缩接续实验（`--with-compact`）；默认常规包均保持精简与关闭。 |

## 环境要求与快速验证

- **Node.js**：需要支持内置 `node:sqlite` 的版本（已在 Windows + Node.js v26.13.1 验证）。
- **零第三方依赖**：运行测试、离线示例与构建日常包均无需 `npm install`。

```bash
# 1. 运行离线最小示例（虚构数据 + 独立临时库）
node examples/offline.cjs

# 2. 运行全量单元测试
node --test

# 3. 构建本地常规分发包（产物输出至 dist/，含 Codex 工具版、轻量版与 Antigravity 个人版）
node scripts/package.cjs
```

如需构建包含 `PostCompact` 钩子的 Codex 同窗压缩实验包（独立目录，不影响常规包）：

```bash
node scripts/package.cjs --with-compact
```

## 宿主隔离检查

所有隔离检查均使用虚构身份、虚构文本与独立临时目录，不会读写你的正式配置或正式记忆库：

```bash
# Antigravity 隔离打包与 MCP 沙箱检查（Node --permission）
node examples/agy-check.cjs

# Codex 工具版 / 轻量版隔离安装检查（传入本机 codex.js 路径）
node examples/codex-check.cjs /path/to/codex.js
node examples/codex-check.cjs /path/to/codex.js --lite
```

## 文档索引

| 主题 | 文档 |
| --- | --- |
| 架构与五层记忆模型 | [docs/architecture.md](docs/architecture.md) |
| Codex 插件配置、钩子与隔离验证 | [docs/codex.md](docs/codex.md) |
| Antigravity 个人记忆适配说明 | [docs/agy.md](docs/agy.md) |
| 离线核心接口说明 | [docs/offline.md](docs/offline.md) |
| 本机管理、查看、快照与删除命令 | [docs/management.md](docs/management.md) |
| Codex 同窗压缩接续实验设计与验收方案 | [docs/compact-recovery-plan.md](docs/compact-recovery-plan.md) |
| 长期演练与可选纸条实验说明 | [docs/reunion.md](docs/reunion.md) · [docs/postbox.md](docs/postbox.md) |

## 安全与隐私约定

- 个人配置（`settings.json`）、记忆数据库（`*.sqlite`）、备份、密钥与运行日志均由 `.gitignore` 排除，应始终保存在仓库之外。
- 宿主钩子授信由用户本人在客户端中审阅决定，项目不绕过或代写宿主安全配置。

## License

[MIT](LICENSE)
