# statusline-zai：智谱 / Z.AI 会话的 Claude Code 状态栏与多号主备切换

面向智谱 BigModel / Z.AI（GLM Coding Plan）会话的 Claude Code 状态栏插件。在输入框下方显示一行实时状态栏，支持配置多把 API Key 实现粘性主备自动切号与 `/zai` 手动切号。

单号时：

```
glm-5.4[1m] CTX █░░░░ 21% · 5H ██░░░ 50% 15:40 · 7D ░░░░░ 8% 10-23 · TPS 62 TTFT 1.8s
```

多号时（显示当前号标、当前号 5H/7D 窗、以及备号简略余量或满窗原因）：

```
glm-5.4[1m] CTX █░░░░ 21% · #1 5H █░░░░ 17% 15:40 · 7D ███░░ 68% 10-23 · #2 0%/1% · TPS 62 TTFT 1.8s
glm-5.4[1m] CTX ██░░░ 35% · #2 5H ░░░░░ 5% 18:20 · 7D ░░░░░ 1% 10-23 · #1 5H满 15:40 · TPS 58 TTFT 1.5s
```

进度条共 5 格，每格代表 20%，精确百分比显示在进度条右侧。

## 多号配置与切换机制

- 只在 `ANTHROPIC_BASE_URL` 主机为 `open.bigmodel.cn` 或 `api.z.ai` 的会话里启用。其他会话不渲染、不发请求、不注册 `/zai`。
- 在 `settings.zai.json` 的 `env` 中配置 `ZAI_AUTH_TOKENS`（逗号分隔多把 Key，支持 `名称=key` 写法；不写名称默认编号 `#1`、`#2`…）。只配 `ANTHROPIC_AUTH_TOKEN` 时自动退回单号模式。
- 额度查询接口为 `GET /api/monitor/usage/quota/limit`（`unit` 3 为 5 小时窗，6 为周窗），多号时并发查询每个账号的额度。
- **粘性主备**：当前号 5H 和 7D 均未到 100% 时不主动切换，保护 Prompt Cache 命中率；任一窗口达 100% 自动切到下一个可用号并弹出 Toast 提示。
- **跨会话记忆**：活跃号的非敏感 ID 前缀（点号前部分，绝不保存 Key 秘钥段）持久化在插件 `$.store` 中，新开会话时 `session.start` 在首次请求前即切到上次活跃号，并发起实时额度校验兜底。
- **当轮撞限额自动重试**：`turn.step` 失败（引擎按 `CLAUDE_CODE_MAX_RETRIES` 重试完仍无响应且非用户中断）时，查实时额度并切到可用备号在当轮直接重发；若额度接口存在延迟未反映满窗，会先试探备号，备号成功才持久切号并将失败号冷却 2 分钟，全部失败则回退原号。
- **配置文件变化后自动写回**：Claude Code 监听 `~/.claude/settings.json`、项目 `.claude/settings.json`、`settings.local.json` 与托管配置，其中任一文件发生变更时引擎会重新套用 settings 的 `env`，把 `ANTHROPIC_AUTH_TOKEN` 改回配置里的默认号。插件在每次发请求前、状态栏定时轮询及执行 `/zai` 时均会核对进程内真实 Key，被改回时自动写回当前活跃号。
- **引擎拒绝改写时不切换**：若 `$.env.set` 返回 `{ deny }` 或抛出异常，插件保持原活跃号不变、不污染持久化状态，并在 `/zai <号>` 输出拒绝原因。
- **`/zai` 斜杠命令**：
  - `/zai`：立刻刷新并打印全部账号的 5H/7D 额度、重置时间与状态。
  - `/zai switch`（或 `/zai next`）：切到下一个可用账号并持久化。
  - `/zai 1` / `/zai 2`（或按自定义名称 / Key ID 前缀）：切到指定账号并持久化。

## 环境要求

- **Claude Code 2.1.299 或更新。**
  - 注意：若本机存在企业托管配置（macOS 的 `/Library/Application Support/ClaudeCode/managed-settings.json` 或 Linux/WSL 的 `/etc/claude-code/managed-settings.json`），Claude Code **2.1.330 及以上版本**会自动启用内置守卫 `cc-plugin-sec-default@builtin`，拦截用户插件调用 `$.env.set('ANTHROPIC_AUTH_TOKEN')`。遇到该情况请通过 `claude install 2.1.329` 固定在最新无拦截版本，并配置 `DISABLE_AUTOUPDATER=1`。无企业托管配置的机器不受影响。
- **无额外运行时依赖。** 不依赖 Node、Python 或任何第三方包，仅使用 Claude Code 内置插件接口。
- **`~/.claude/settings.json` 中不要配置顶层 `statusLine`。** 配置了的话，Claude Code 会隐藏插件绘制的状态栏。

## 安装

本地目录插件市场安装：

```bash
claude plugin marketplace add ~/.claude/mods/statusline-zai
claude plugin install statusline-zai@statusline-zai
```

安装完成后，在 Claude Code 内执行 `/reload-plugins`，或重新启动会话即可生效。

## 状态栏图例

| 显示 | 含义 |
| --- | --- |
| `#1` / `#2` | 多号模式下的当前活跃号标与备号标（可自定义名称） |
| `5H` / `7D` | 套餐 5 小时窗 / 周窗已用百分比与重置时间（24 小时内显示 `HH:MM`，更远显示 `MM-DD`） |
| `#2 0%/1%` | 备号当前的 `5H%/7D%` 用量 |
| `5H满` / `7D满` / `5H/7D满` / `冷却` | 具体哪个窗口已达 100%（或运行时失败后的 2 分钟本地冷却），后跟恢复时间 |
| `额度 无可用 恢复 HH:MM` | 单号模式下有窗口用到 100% 时的提示 |
| `--` | 暂无数据 |
| `TPS` / `TTFT` | 生成速度（tokens/s）与首字延迟（秒） |

单个账号额度查询失败时，最多沿用 15 分钟内上一次成功的读数，不影响其他账号刷新。

## 校验、测试与卸载

```bash
claude plugin validate ~/.claude/mods/statusline-zai
claude plugin test ~/.claude/mods/statusline-zai
claude plugin uninstall statusline-zai@statusline-zai
claude plugin marketplace remove statusline-zai
```
