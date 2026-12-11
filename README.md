# zai-multi-pool：智谱 / Z.AI 多账号主备池与 Claude Code 状态栏

一套独立、跨平台（macOS / Linux / Windows WSL）的智谱 BigModel / Z.AI（GLM Coding Plan）多账号方案，为 Claude Code 提供：

- **实时状态栏**：在输入框下方一行显示当前模型、上下文占比（CTX）、当前活跃账号的 5H / 7D 额度与重置时间、其余备号余量或满窗原因，以及实时生成速度（TPS / TTFT）。
- **粘性主备自动切换**：当前账号 5H 和 7D 均未满时不主动切号，最大程度保住 Prompt Cache；任一窗口达 100% 自动切到下一个可用账号并弹 Toast 提醒。
- **当轮撞限额自动重试**：配合 `CLAUDE_CODE_MAX_RETRIES=3`，若当前账号请求失败（429 / 限额等且非用户中断），插件在当轮直接查额度切备号并重发；遇到额度接口延迟时先试探备号，成功则持久切换并将失败号本地冷却 2 分钟，全部失败则回退原号。
- **跨会话记忆**：活跃账号的非敏感 ID 前缀（点号前部分，绝不持久化秘钥）记录在插件存储中，新开会话首次请求前自动延续上次活跃号。
- **`/zai` 斜杠命令**：随时查看全池账号额度并手动切换。

状态栏效果示例（多号模式）：

```text
glm-5.4[1m] CTX █░░░░ 21% · #1 5H █░░░░ 17% 15:40 · 7D ███░░ 68% 10-23 · #2 0%/1% · TPS 62 TTFT 1.8s
glm-5.4[1m] CTX ██░░░ 35% · #2 5H ░░░░░ 5% 18:20 · 7D ░░░░░ 1% 10-23 · #1 5H满 15:40 · TPS 58 TTFT 1.5s
```

## 目录内容

```text
.
├── install.sh                  # 一键交互式安装脚本（macOS / Linux / WSL）
├── uninstall.sh                # 一键清理卸载脚本
├── settings.zai.template.json  # 智谱 / Z.AI 叠加配置模板（手动安装参考）
├── statusline-zai/             # Claude Code 插件源码与测试（v0.9.0）
└── README.md
```

## 环境要求

- **操作系统**：macOS、Linux 或 Windows WSL（WSL 1 / WSL 2）。
  - **Windows WSL 注意事项**：请在 WSL 的 `bash` 或 `zsh` 终端内解压并执行脚本（不要在 PowerShell / Git Bash 中直接运行）。如果文件曾被 Windows 编辑器保存为 CRLF 换行，请先执行 `sed -i 's/\r$//' install.sh uninstall.sh` 转为 LF。
- **Claude Code**：2.1.299 或更新版本（企业托管机器需 `<= 2.1.329`，详见下方「常见坑」）。
- 插件运行本身不依赖 Node.js、Python 或第三方 npm 包；安装脚本可选使用 `curl` 实时校验录入的 API Key。

## 一键安装

在安装包目录下运行：

```bash
chmod +x install.sh uninstall.sh
./install.sh
```

安装脚本会依次完成：

1. 检测运行平台（macOS / Linux / WSL）与 `claude` CLI 版本。
2. 检查是否存在企业托管配置 `managed-settings.json` 以及 `~/.claude/settings.json` 中的 `statusLine` 冲突并给出提示。
3. 选择接口区域：智谱 BigModel 中国区（`https://open.bigmodel.cn/api/anthropic`）或 Z.AI 海外区（`https://api.z.ai/api/anthropic`）。
4. 逐个录入你的 API Key（支持直接粘贴 Key 或 `名称=Key`，自动去重，直接回车结束；可选立即联网校验 5H / 7D 额度）。
5. 复制 `statusline-zai` 到 `~/.claude/mods/statusline-zai`。
6. 以 `600` 权限安全生成 `~/.claude/settings.zai.json`。
7. 注册本地插件市场并安装 `statusline-zai@statusline-zai`。
8. 可选将 `clz` 快捷别名写入 `~/.zshrc` 或 `~/.bashrc`（默认不附带 `--dangerously-skip-permissions`，按需确认）。

装完后执行 `source ~/.zshrc`（或 `~/.bashrc`，或新开终端），运行 `clz` 即可进入智谱多号会话。

## 手动安装（不用脚本）

1. 复制插件目录到 `~/.claude/mods/statusline-zai`：

   ```bash
   mkdir -p ~/.claude/mods
   cp -R ./statusline-zai ~/.claude/mods/statusline-zai
   ```

2. 以模板生成 `~/.claude/settings.zai.json` 并填入自己的 Key（建议把权限设为 `600`）：

   ```bash
   cp ./settings.zai.template.json ~/.claude/settings.zai.json
   chmod 600 ~/.claude/settings.zai.json
   ```

   编辑 `~/.claude/settings.zai.json`：
   - `ANTHROPIC_BASE_URL`：中国区填 `https://open.bigmodel.cn/api/anthropic`，海外区填 `https://api.z.ai/api/anthropic`。
   - `ANTHROPIC_AUTH_TOKEN`：填第 1 把纯 Key（不要带 `名称=` 前缀）。
   - `ZAI_AUTH_TOKENS`：用英文逗号分隔全部 Key，例如 `"KEY_1,KEY_2"` 或 `"主号=KEY_1,备号=KEY_2"`。

3. 安装插件：

   ```bash
   claude plugin marketplace add ~/.claude/mods/statusline-zai
   claude plugin install statusline-zai@statusline-zai
   ```

4. 启动会话（可将下方命令加入 `~/.zshrc` 或 `~/.bashrc` 作为 `clz` 别名）：

   ```bash
   claude --settings "$HOME/.claude/settings.zai.json"
   ```

## 日常使用命令

启动智谱多号会话（不影响平时直接运行 `claude` 使用默认配置）：

```bash
clz
```

在 `clz` 会话内使用 `/zai` 命令：

| 命令 | 作用 |
| --- | --- |
| `/zai` | 立刻刷新并列出所有账号的 5H / 7D 额度、重置时间与可用状态 |
| `/zai switch`（或 `/zai next`） | 切换到下一个可用账号并持久化 |
| `/zai 1` / `/zai 2` | 按序号切换到指定账号并持久化 |
| `/zai <名称或前缀>` | 按自定义名称（如 `主号`）或 Key ID 前缀切换 |

状态栏满窗标识说明：`5H满`（5 小时窗达 100%）、`7D满`（周窗达 100%）、`5H/7D满`（双窗均满）、`冷却`（请求失败后 2 分钟本地冷却），后跟预计恢复时间。

## 后续增删或更换 Key

随时直接编辑 `~/.claude/settings.zai.json`（或重新运行 `./install.sh`）：

- 修改 `env.ZAI_AUTH_TOKENS`（英文逗号分隔，支持 `名称=key`）。
- 确保 `env.ANTHROPIC_AUTH_TOKEN` 是一把有效的纯 Key（作为会话启动初始值，不可带 `名称=` 前缀）。
- 保存后重新启动 `clz` 会话即可生效。

## 常见坑与排查

### 1. 状态栏没有显示

检查 `~/.claude/settings.json` 中是否配置了顶层 `"statusLine"` 字段。只要 `settings.json` 里设置了 `statusLine`，Claude Code 就会隐藏插件绘制的状态栏。移除该字段后重开 `clz` 即可。

同时确认当前会话是通过 `clz`（即 `--settings ~/.claude/settings.zai.json`）启动的：`statusline-zai` 仅在 `ANTHROPIC_BASE_URL` 指向 `open.bigmodel.cn` 或 `api.z.ai` 时激活，普通会话下完全静默。

### 2. 企业托管机器切号被拦截（`cc-plugin-sec-default`）

如果本机存在企业托管配置：

- macOS：`/Library/Application Support/ClaudeCode/managed-settings.json`
- Linux / WSL：`/etc/claude-code/managed-settings.json`

Claude Code **2.1.330 及以上版本**会在托管环境下自动启用内置守卫 `cc-plugin-sec-default@builtin`，拦截用户插件调用 `$.env.set('ANTHROPIC_AUTH_TOKEN')`，导致状态栏能看余量但无法自动/手动切号。

**解决方法**：

1. 安装实测最新无拦截版本 `2.1.329`：

   ```bash
   claude install 2.1.329
   ```

2. 关闭自动更新，防止后台升回受限版本：在 `~/.claude/settings.json` 的 `"env"` 中加入 `"DISABLE_AUTOUPDATER": "1"`，或在 `~/.zshrc` / `~/.bashrc` 中加入 `export DISABLE_AUTOUPDATER=1`。

无企业托管配置的个人 Mac、Linux 服务器或 WSL 环境不受此限制。

## 卸载

```bash
./uninstall.sh
```

脚本会卸载 `statusline-zai@statusline-zai` 插件与本地市场、删除 `~/.claude/settings.zai.json` 与 `~/.claude/mods/statusline-zai`，并清除 Shell 配置文件中的 `# >>> zai-multi-pool >>>` 别名区块。支持 `./uninstall.sh --yes` 跳过确认提示。
